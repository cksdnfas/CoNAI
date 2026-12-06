import { validateGraphWorkflow, type GraphInputRule, type GraphValidationIssue } from '@conai/shared'
import type {
  GraphWorkflowDocument,
  GraphWorkflowExposedInput,
  ModuleDefinitionRecord,
} from '@/lib/api-module-graph'
import type { TranslationInput, TranslationParams } from '@/i18n'
import type { RuntimeWorkflowSettings } from '@/lib/api-settings'
import type { WorkflowValidationIssue } from './module-graph-types'
import { hasMeaningfulValue } from './module-graph-value-utils'
import { MISSING_MODULE_TITLE, getModuleNodeTitle, isFinalResultModule } from './module-graph-module-helpers'
import { WORKFLOW_INPUT_KEY_PATTERN, buildWorkflowExposedInputId } from './module-graph-workflow-input-ids'
import { findMissingWorkflowRunInputs } from './module-graph-workflow-inputs'

type ValidationTranslator = (input: TranslationInput, params?: TranslationParams) => string

/** Resolve system capability validation issues from current application settings. */
function resolveSystemCapabilityIssue(module: ModuleDefinitionRecord, translate: ValidationTranslator, settings?: RuntimeWorkflowSettings | null) {
  if (module.engine_type !== 'system' || !settings) {
    return null
  }

  const operationKey = typeof module.internal_fixed_values?.operation_key === 'string'
    ? module.internal_fixed_values.operation_key
    : typeof module.template_defaults?.operation_key === 'string'
      ? module.template_defaults.operation_key
      : null

  if (operationKey === 'system.extract_tags_from_image' && !settings.tagger.enabled) {
    return translate({ ko: 'WD Tagger 기능이 비활성화돼 있어.', en: 'WD Tagger is disabled.' })
  }

  if (operationKey === 'system.extract_artist_from_image' && !settings.kaloscope.enabled) {
    return translate({ ko: 'Kaloscope 기능이 비활성화돼 있어.', en: 'Kaloscope is disabled.' })
  }

  return null
}

const INPUT_RULE_COPY: Record<GraphInputRule, { title: TranslationInput; detail: TranslationInput }> = {
  'profile-or-setting': {
    title: { ko: '캐릭터는 하나만 골라줘', en: 'Pick one character source' },
    detail: { ko: '프로필(profile_id)과 캐릭터 외형 설정(character_setting_id) 중 하나만 채워줘.', en: 'Fill either profile_id or character_setting_id, not both.' },
  },
  'room-id': {
    title: { ko: '채팅방을 골라줘', en: 'Pick a chat room' },
    detail: { ko: '대상이 채팅방이면 room_id가 필요해.', en: 'A chat-room target needs room_id.' },
  },
  'profile-id': {
    title: { ko: '캐릭터를 골라줘', en: 'Pick a character' },
    detail: { ko: '캐릭터 전용 대화방을 깨우려면 profile_id가 필요해.', en: "Waking a character's own chat needs profile_id." },
  },
  choices: {
    title: { ko: '선택지가 모자라', en: 'Not enough choices' },
    detail: { ko: '선택지 모드는 선택지를 두 줄 이상 적어줘.', en: 'Choice mode needs at least two choice lines.' },
  },
  'text-or-image': {
    title: { ko: '올릴 내용이 없어', en: 'Nothing to post' },
    detail: { ko: '내용(text)이나 이미지(image) 중 하나는 넣어줘.', en: 'Add text or an image.' },
  },
  'reference-or-hash': {
    title: { ko: '불러올 이미지가 없어', en: 'No image to load' },
    detail: { ko: 'reference나 composite_hash 중 하나는 넣어줘.', en: 'Add a reference or a composite_hash.' },
  },
}

/** A node's name the way its card shows it (family name, or the label it was given). */
function graphNodeLabel(
  graph: Pick<GraphWorkflowDocument, 'nodes' | 'edges'>,
  modulesById: ReadonlyMap<number, ModuleDefinitionRecord>,
  translate: ValidationTranslator,
  nodeId: string,
) {
  const node = graph.nodes.find((candidate) => candidate.id === nodeId)
  const module = node && modulesById.get(node.module_id)
  return module ? getModuleNodeTitle(module, node?.label, translate) : translate(MISSING_MODULE_TITLE)
}

/** Word one shared graph issue (the same list the server refuses a run with) for the editor. */
function describeGraphIssue(
  issue: GraphValidationIssue,
  graph: Pick<GraphWorkflowDocument, 'nodes' | 'edges'>,
  modulesById: ReadonlyMap<number, ModuleDefinitionRecord>,
  translate: ValidationTranslator,
): WorkflowValidationIssue {
  const workflowLabel = translate({ ko: '워크플로', en: 'Workflow' })
  const unknownLabel = translate(MISSING_MODULE_TITLE)
  const labelOf = (nodeId: string) => graphNodeLabel(graph, modulesById, translate, nodeId)

  switch (issue.code) {
    case 'missing-module':
      return {
        id: `missing-module:${issue.nodeId}`,
        nodeId: issue.nodeId,
        nodeLabel: unknownLabel,
        severity: 'error',
        activationState: 'definition-missing',
        title: translate({ ko: '모듈 정의를 찾지 못했어', en: 'Could not find the module definition' }),
        detail: translate({ ko: '이 노드가 참조하는 모듈이 현재 목록에 없어. 저장된 워크플로와 모듈 카탈로그를 확인해봐.', en: 'The module referenced by this node is missing from the current list. Check the saved workflow and module catalog.' }),
      }
    case 'missing-node':
      return {
        id: `missing-node:${issue.edgeId}`,
        nodeLabel: workflowLabel,
        severity: 'error',
        title: translate({ ko: '없는 노드에 이어진 연결이 있어', en: 'A link points to a missing node' }),
        detail: translate({ ko: '지워진 노드를 가리키는 연결이야. 워크플로를 다시 저장해서 정리해줘.', en: 'This link points to a deleted node. Save the workflow again to drop it.' }),
      }
    case 'missing-port':
      return {
        id: `missing-port:${issue.edgeId}`,
        nodeId: issue.nodeId,
        portKey: issue.portKey,
        nodeLabel: labelOf(issue.nodeId),
        severity: 'error',
        title: translate({ ko: '없는 포트에 이어진 연결이 있어', en: 'A link uses a missing port' }),
        detail: translate({ ko: '{key} 포트가 지금 노드 설정에 없어. 이 연결을 지우거나 다시 이어줘.', en: 'The {key} port is not in the current node settings. Remove or redo this link.' }, { key: issue.portKey }),
      }
    case 'port-type-mismatch':
      return {
        id: `port-type-mismatch:${issue.edgeId}`,
        nodeId: issue.nodeId,
        portKey: issue.portKey,
        nodeLabel: labelOf(issue.nodeId),
        severity: 'error',
        title: translate({ ko: '포트 타입이 안 맞아', en: 'Port types do not match' }),
        detail: translate({ ko: '{source} 출력은 {key} ({target}) 입력에 이을 수 없어.', en: 'A {source} output cannot feed the {key} ({target}) input.' }, { source: issue.sourceType, target: issue.targetType, key: issue.portKey }),
      }
    case 'single-input-taken':
      return {
        id: `single-input-taken:${issue.edgeId}`,
        nodeId: issue.nodeId,
        portKey: issue.portKey,
        nodeLabel: labelOf(issue.nodeId),
        severity: 'error',
        title: translate({ ko: '입력 하나에 연결이 여럿이야', en: 'One input has several links' }),
        detail: translate({ ko: '{key} 입력은 연결을 하나만 받아. 한 IF나 Switch의 갈래끼리만 같이 이을 수 있어.', en: 'The {key} input takes one link; only the branches of one IF or Switch may share it.' }, { key: issue.portKey }),
      }
    case 'cycle':
      return {
        id: 'cycle',
        nodeLabel: workflowLabel,
        severity: 'error',
        title: translate({ ko: '연결이 한 바퀴 돌아', en: 'The links form a cycle' }),
        detail: translate({ ko: '실행 순서를 정할 수 없어. 고리를 이루는 연결 하나를 끊어줘.', en: 'No run order exists. Remove one link of the cycle.' }),
      }
    case 'input-rule':
      return {
        id: `input-rule:${issue.nodeId}:${issue.portKey}`,
        nodeId: issue.nodeId,
        portKey: issue.portKey,
        nodeLabel: labelOf(issue.nodeId),
        severity: 'error',
        activationState: 'missing-required-input',
        title: translate(INPUT_RULE_COPY[issue.rule].title),
        detail: translate(INPUT_RULE_COPY[issue.rule].detail),
      }
  }
}

/** Run-input keys the server refuses to save (graphRunInputKeys): a key another input also uses, another input's `node:port`, or a malformed fixed key. */
function describeInputKeyIssues(
  exposedInputs: GraphWorkflowExposedInput[],
  labelOf: (nodeId: string) => string,
  translate: ValidationTranslator,
): WorkflowValidationIssue[] {
  const defaultIds = new Map(exposedInputs.map((input) => [buildWorkflowExposedInputId(input.node_id, input.port_key), input]))
  const uses = new Map<string, number>()
  for (const input of exposedInputs) uses.set(input.id, (uses.get(input.id) ?? 0) + 1)
  return exposedInputs.flatMap((input) => {
    const owner = defaultIds.get(input.id)
    const problem = owner && owner !== input
      ? translate({ ko: '{key}는 다른 입력의 노드:포트 키와 겹쳐.', en: '{key} is another input\'s node:port key.' }, { key: input.id })
      : uses.get(input.id)! > 1
        ? translate({ ko: '{key}를 다른 입력도 쓰고 있어. 키는 입력마다 달라야 해.', en: 'Another input also uses {key}. Each input needs its own key.' }, { key: input.id })
        : !owner && !WORKFLOW_INPUT_KEY_PATTERN.test(input.id)
          ? translate({ ko: '{key}는 쓸 수 없어. 영문·숫자로 시작하고 영문·숫자·. _ -만 128자까지 돼(: 불가).', en: '{key} is not allowed: start with a letter or digit, then letters, digits, . _ - up to 128 characters (no :).' }, { key: input.id })
          : null
    return problem ? [{
      id: `input-key:${input.node_id}:${input.port_key}`,
      nodeId: input.node_id,
      portKey: input.port_key,
      nodeLabel: labelOf(input.node_id),
      severity: 'error' as const,
      title: translate({ ko: '실행 입력 키를 고쳐줘', en: 'Fix the run input key' }),
      detail: problem,
    }] : []
  })
}

/** Build validation issues for one workflow graph: what the server refuses a run for, then the editor's own input checks. */
export function buildWorkflowValidationIssues(params: {
  graph: Pick<GraphWorkflowDocument, 'nodes' | 'edges'>
  modulesById: ReadonlyMap<number, ModuleDefinitionRecord>
  exposedInputs: GraphWorkflowExposedInput[]
  runtimeInputValues?: Record<string, unknown>
  settings?: RuntimeWorkflowSettings | null
  translate: ValidationTranslator
}) {
  const { graph, modulesById, exposedInputs, runtimeInputValues = {}, settings, translate } = params
  const issues = validateGraphWorkflow(graph, modulesById).map((issue) => describeGraphIssue(issue, graph, modulesById, translate))
  issues.push(...describeInputKeyIssues(exposedInputs, (nodeId) => graphNodeLabel(graph, modulesById, translate, nodeId), translate))
  const connectedInputMap = new Map<string, Set<string>>()
  const exposedInputMap = new Map(exposedInputs.map((inputDefinition) => [buildWorkflowExposedInputId(inputDefinition.node_id, inputDefinition.port_key), inputDefinition]))

  for (const edge of graph.edges) {
    const current = connectedInputMap.get(edge.target_node_id) ?? new Set<string>()
    current.add(edge.target_port_key)
    connectedInputMap.set(edge.target_node_id, current)
  }

  for (const node of graph.nodes) {
    const module = modulesById.get(node.module_id)
    if (node.disabled === true || !module) {
      continue
    }

    const nodeLabel = getModuleNodeTitle(module, node.label, translate)
    const capabilityIssue = resolveSystemCapabilityIssue(module, translate, settings)
    if (capabilityIssue) {
      issues.push({
        id: `capability:${node.id}`,
        nodeId: node.id,
        nodeLabel,
        severity: 'error',
        activationState: 'system-capability-disabled',
        title: translate({ ko: '시스템 기능이 비활성화돼 있어', en: 'A system capability is disabled' }),
        detail: capabilityIssue,
      })
    }

    const connectedInputKeys = connectedInputMap.get(node.id) ?? new Set<string>()

    if (isFinalResultModule(module) && !connectedInputKeys.has('value')) {
      issues.push({
        id: `final-result-unconnected:${node.id}`,
        nodeId: node.id,
        portKey: 'value',
        nodeLabel,
        severity: 'error',
        activationState: 'missing-required-input',
        title: translate({ ko: '최종 결과 노드 입력이 비어 있어', en: 'The final-result node input is empty' }),
        detail: translate({ ko: '최종 결과 노드는 값 입력에 최종 결과로 확정할 업스트림 출력을 연결해야 해.', en: 'A final-result node needs an upstream output connected to its value input.' }),
      })
    }
    for (const port of module.exposed_inputs ?? []) {
      if (!port.required) {
        continue
      }

      const exposedInput = exposedInputMap.get(buildWorkflowExposedInputId(node.id, port.key))
      const runtimeValue = exposedInput ? runtimeInputValues[exposedInput.id] : undefined
      const hasConnectedValue = connectedInputKeys.has(port.key)
        || hasMeaningfulValue(node.input_values?.[port.key])
        || hasMeaningfulValue(port.default_value)
        || hasMeaningfulValue(exposedInput?.default_value)
      const hasRuntimeValue = hasMeaningfulValue(runtimeValue)

      if (hasConnectedValue || hasRuntimeValue) {
        continue
      }

      issues.push({
        id: `missing-input:${node.id}:${port.key}`,
        nodeId: node.id,
        portKey: port.key,
        nodeLabel,
        severity: exposedInput ? 'warning' : 'error',
        activationState: exposedInput ? 'runtime-input-waiting' : 'missing-required-input',
        title: `${exposedInput ? translate({ ko: '실행 입력 대기', en: 'Runtime input waiting' }) : translate({ ko: '필수 입력 누락', en: 'Required input missing' })} · ${port.label}`,
        detail: exposedInput
          ? translate({ ko: '{label} ({key}) 입력은 노드 카드에서도 실행 입력 대기 상태로 표시돼. 저장은 가능하지만 실행 전 값 확인이 필요해.', en: 'The {label} ({key}) input is also shown as runtime-input waiting on the node card. Saving is allowed, but you should confirm the value before execution.' }, { label: port.label, key: port.key })
          : translate({ ko: '{label} ({key}) 입력이 연결되지 않았고 값도 비어 있어. 이 상태로는 실행 경로가 고립돼.', en: 'The {label} ({key}) input is not connected and has no value. In this state, the execution path is isolated.' }, { label: port.label, key: port.key }),
      })
    }
  }

  return issues
}

/** Issues about one node's inputs; they stop a selected-node run only when that node is on its way. */
const NODE_INPUT_STATES = new Set<WorkflowValidationIssue['activationState']>(['missing-required-input', 'runtime-input-waiting', 'system-capability-disabled'])

/**
 * What stops a run before it is sent: a graph error anywhere (the server checks the whole graph), or a node input error
 * or empty required run input upstream of `targetNodeId` (a selected-node run; none: the whole graph).
 */
export function findWorkflowRunBlocker(params: {
  issues: WorkflowValidationIssue[]
  inputs: GraphWorkflowExposedInput[]
  runInputValues: Record<string, unknown>
  edges: Array<{ source: string; target: string }>
  targetNodeId?: string
}) {
  const { issues, inputs, runInputValues, edges, targetNodeId } = params
  const runNodeIds = new Set(targetNodeId ? [targetNodeId] : [])
  for (const nodeId of runNodeIds) {
    for (const edge of edges) {
      if (edge.target === nodeId) runNodeIds.add(edge.source)
    }
  }
  const onRun = (nodeId?: string) => !targetNodeId || !nodeId || runNodeIds.has(nodeId)

  const issue = issues.find((entry) => entry.severity === 'error' && (!NODE_INPUT_STATES.has(entry.activationState) || onRun(entry.nodeId)))
  if (issue) return { issue }
  const [input] = findMissingWorkflowRunInputs(inputs.filter((entry) => onRun(entry.node_id)), runInputValues)
  return input ? { input } : null
}
