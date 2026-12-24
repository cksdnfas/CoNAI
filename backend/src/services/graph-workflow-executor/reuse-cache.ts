import fs from 'fs'
import path from 'path'
import { runtimePaths } from '../../config/runtimePaths'
import type { RuntimeArtifact } from './shared'

type NodeArtifacts = Record<string, RuntimeArtifact>

/** What a workflow's completed runs left behind, kept so a selected-node run can skip its unchanged upstream nodes. */
type ReuseEntry = {
  graphVersion: number
  inputSignature: string
  artifactsByNode: Map<string, NodeArtifacts>
  /** Runs whose temp folders hold the files these artifacts point at. */
  executionIds: number[]
}

const KEPT_WORKFLOWS = 5
const BINARY_TYPES = new Set(['image', 'mask', 'video', 'audio', 'file'])
/** Insertion order is recency: the first key is the workflow that ran longest ago. */
const entries = new Map<number, ReuseEntry>()
const activeRunCounts = new Map<number, number>()
/** Temp folders no later run may reuse; removed once the workflow has no run that could still be reading them. */
const retiredExecutionIds = new Map<number, number[]>()

const tempRoot = () => path.join(runtimePaths.tempDir, 'graph-executions')

/** The folder one run writes its binary node outputs into. */
export function getGraphExecutionTempDir(executionId: number) {
  return path.join(tempRoot(), String(executionId))
}

/** Nothing in memory points at these folders after a restart. */
export function clearGraphExecutionTempFiles() {
  fs.rmSync(tempRoot(), { recursive: true, force: true })
}

function retire(workflowId: number, executionIds: number[]) {
  if (executionIds.length === 0) return
  retiredExecutionIds.set(workflowId, [...(retiredExecutionIds.get(workflowId) ?? []), ...executionIds])
}

function removeRetiredFolders(workflowId: number) {
  if ((activeRunCounts.get(workflowId) ?? 0) > 0) return
  for (const executionId of retiredExecutionIds.get(workflowId) ?? []) {
    fs.promises.rm(getGraphExecutionTempDir(executionId), { recursive: true, force: true }).catch(() => {})
  }
  retiredExecutionIds.delete(workflowId)
}

/** Retire the folders none of the entry's artifacts point into any more (a newer run replaced every file in them). */
function retireUnreferencedFolders(workflowId: number, entry: ReuseEntry) {
  const filePaths = [...entry.artifactsByNode.values()]
    .flatMap((artifacts) => Object.values(artifacts))
    .flatMap((artifact) => artifact.storagePath ? [path.resolve(artifact.storagePath)] : [])
  const kept: number[] = []
  const dropped: number[] = []
  for (const executionId of entry.executionIds) {
    const folder = path.resolve(getGraphExecutionTempDir(executionId)) + path.sep
    ;(filePaths.some((filePath) => filePath.startsWith(folder)) ? kept : dropped).push(executionId)
  }
  entry.executionIds = kept
  retire(workflowId, dropped)
}

function cacheArtifacts(artifacts: NodeArtifacts): NodeArtifacts {
  const cached = { ...artifacts }
  for (const [port, artifact] of Object.entries(artifacts)) {
    if (artifact.storagePath && BINARY_TYPES.has(artifact.type)) {
      cached[port] = { ...artifact, value: null }
    }
  }
  return cached
}

/** The outputs earlier runs left for these nodes, when they ran this graph version with these inputs. */
export function findReusableGraphNodeOutputs(workflowId: number, graphVersion: number, inputSignature: string, nodeIds: string[]) {
  const reusable = new Map<string, NodeArtifacts>()
  const entry = entries.get(workflowId)
  if (!entry || entry.graphVersion !== graphVersion || entry.inputSignature !== inputSignature) return reusable

  for (const nodeId of nodeIds) {
    const artifacts = Object.entries(entry.artifactsByNode.get(nodeId) ?? {})
    // A node that left nothing (a final-result node, an inactive branch) runs again, and so does one whose file is gone.
    if (artifacts.length === 0 || artifacts.some(([, artifact]) => artifact.storagePath && !fs.existsSync(artifact.storagePath))) continue
    // IF and coalesce need a present value even when they pass the file through without reading it.
    reusable.set(nodeId, Object.fromEntries(artifacts.map(([port, artifact]) => [
      port, artifact.value === null && artifact.storagePath && BINARY_TYPES.has(artifact.type)
        ? { ...artifact, value: { fileName: path.basename(artifact.storagePath) } }
        : artifact,
    ])))
  }
  return reusable
}

/** Pair with endGraphRun: folders a run may be reading are not removed while it is counted here. */
export function beginGraphRun(workflowId: number) {
  activeRunCounts.set(workflowId, (activeRunCounts.get(workflowId) ?? 0) + 1)
}

/** Keep a completed run's outputs for reuse (`outputs`), or drop the temp folder of a run that did not complete (null). */
export function endGraphRun(run: {
  workflowId: number
  executionId: number
  graphVersion: number
  inputSignature: string
  outputs: Map<string, NodeArtifacts> | null
}) {
  const { workflowId, executionId } = run
  if (!run.outputs) {
    retire(workflowId, [executionId])
  } else {
    const previous = entries.get(workflowId)
    entries.delete(workflowId)
    const matching = previous && previous.graphVersion === run.graphVersion && previous.inputSignature === run.inputSignature
    if (previous && !matching) retire(workflowId, previous.executionIds)
    const entry: ReuseEntry = matching ? previous : {
      graphVersion: run.graphVersion,
      inputSignature: run.inputSignature,
      artifactsByNode: new Map(),
      executionIds: [],
    }
    for (const [nodeId, artifacts] of run.outputs) entry.artifactsByNode.set(nodeId, cacheArtifacts(artifacts))
    entry.executionIds.push(executionId)
    if (matching) retireUnreferencedFolders(workflowId, entry)
    entries.set(workflowId, entry)

    while (entries.size > KEPT_WORKFLOWS) {
      const [oldestWorkflowId, oldest] = entries.entries().next().value as [number, ReuseEntry]
      entries.delete(oldestWorkflowId)
      retire(oldestWorkflowId, oldest.executionIds)
      removeRetiredFolders(oldestWorkflowId)
    }
  }

  const remaining = (activeRunCounts.get(workflowId) ?? 1) - 1
  if (remaining > 0) activeRunCounts.set(workflowId, remaining)
  else activeRunCounts.delete(workflowId)
  removeRetiredFolders(workflowId)
}
