import { requireAdmin } from '../middleware/authMiddleware';
import { spawn } from 'child_process';
import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../middleware/asyncHandler';
import { ModuleDefinitionModel } from '../models/ModuleDefinition';
import type { GraphWorkflowNode } from '../types/moduleGraph';
import { CustomNodeRegistryService } from '../services/customNodeRegistryService';
import { runCustomJsModuleOnce } from '../services/graph-workflow-executor/execute-custom-js';
import { parseModuleDefinition } from '../services/graph-workflow-executor/shared';
import { resolveNodeInputs } from '../services/graph-workflow-executor/artifacts';
import { validateRequiredInputs } from '../services/graph-workflow-executor/validate';
import { materializeLibraryImageInputs } from '../services/workflowInputImages';

const router = Router();

/**
 * Open one local folder path in the host operating system file explorer. Rejects when the opener cannot start (a
 * Linux or Docker host without xdg-open): a child's unhandled 'error' event would end the whole server process.
 */
function openFolderInHostExplorer(folderPath: string): Promise<void> {
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  return new Promise((resolve, reject) => {
    const child = spawn(command, [folderPath], { detached: true, stdio: 'ignore' });
    child.once('error', (error) => reject(new Error(`This server cannot open a folder window (${command}): ${error.message}`)));
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/** Run one npm install inside a custom node folder and capture the command output. */
async function runCustomNodeNpmInstall(folderPath: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    // npm.cmd needs a shell on Windows (Node 20.12+ refuses to spawn .cmd directly); the arguments are fixed.
    const child = spawn(npmCommand, ['install'], {
      cwd: folderPath,
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

/** List local custom node folders and their current manifest load status. */
router.get('/', asyncHandler(async (_req: Request, res: Response) => {
  const result = await CustomNodeRegistryService.scanCustomNodesFromFileSystem();
  res.json({
    success: true,
    data: result,
  });
}));

/** Rescan `user/custom_nodes` and sync valid file-backed nodes into module_definitions. */
router.post('/rescan', requireAdmin, asyncHandler(async (_req: Request, res: Response) => {
  const result = await CustomNodeRegistryService.syncCustomNodesFromFileSystem();
  res.json({
    success: true,
    data: result,
  });
}));

/** Scaffold one starter custom node folder under `user/custom_nodes`. */
router.post('/scaffold', requireAdmin, asyncHandler(async (req: Request, res: Response) => {
  const { folderName, key, name, description, category, color, template } = req.body ?? {};

  if (!folderName || !key || !name) {
    return res.status(400).json({
      success: false,
      error: 'folderName, key, and name are required',
    });
  }

  const result = await CustomNodeRegistryService.scaffoldCustomNode({
    folderName,
    key,
    name,
    description,
    category,
    color,
    template,
  });

  return res.status(201).json({
    success: true,
    data: result,
  });
}));

/** Return source paths and manifest details for one valid local custom node package. */
router.get('/:key/source', requireAdmin, asyncHandler(async (req: Request, res: Response) => {
  const key = String(req.params.key ?? '').trim();
  if (!key) {
    return res.status(400).json({
      success: false,
      error: 'Custom node key is required',
    });
  }

  const customNodeRecord = await CustomNodeRegistryService.findCustomNodeRecordByKey(key);
  if (!customNodeRecord) {
    return res.status(404).json({
      success: false,
      error: `Custom node source not found: ${key}`,
    });
  }

  return res.json({
    success: true,
    data: {
      key,
      folderName: customNodeRecord.folderName,
      folderPath: customNodeRecord.folderPath,
      manifestPath: customNodeRecord.manifestPath,
      entryPath: customNodeRecord.entryPath,
      packageJsonPath: customNodeRecord.packageJsonPath,
      readmePath: customNodeRecord.readmePath,
      sourceHash: customNodeRecord.sourceHash,
      manifest: customNodeRecord.manifest,
    },
  });
}));

/** Run npm install inside one valid custom node folder when the package.json file exists. */
router.post('/:key/install', requireAdmin, asyncHandler(async (req: Request, res: Response) => {
  const key = String(req.params.key ?? '').trim();
  if (!key) {
    return res.status(400).json({
      success: false,
      error: 'Custom node key is required',
    });
  }

  const customNodeRecord = await CustomNodeRegistryService.findCustomNodeRecordByKey(key);
  if (!customNodeRecord) {
    return res.status(404).json({
      success: false,
      error: `Custom node package not found: ${key}`,
    });
  }

  if (!customNodeRecord.packageJsonPath) {
    return res.status(400).json({
      success: false,
      error: `No package.json found for custom node: ${key}`,
    });
  }

  const installResult = await runCustomNodeNpmInstall(customNodeRecord.folderPath);
  const success = installResult.code === 0;

  return res.status(success ? 200 : 500).json({
    success,
    data: success ? {
      key,
      folderPath: customNodeRecord.folderPath,
      packageJsonPath: customNodeRecord.packageJsonPath,
      stdout: installResult.stdout,
      stderr: installResult.stderr,
    } : undefined,
    error: success ? undefined : `npm install failed for custom node: ${key}`,
    details: success ? undefined : {
      key,
      folderPath: customNodeRecord.folderPath,
      packageJsonPath: customNodeRecord.packageJsonPath,
      stdout: installResult.stdout,
      stderr: installResult.stderr,
    },
  });
}));

/** Open one valid local custom node folder in the host OS file explorer. */
router.post('/:key/open-folder', requireAdmin, asyncHandler(async (req: Request, res: Response) => {
  const key = String(req.params.key ?? '').trim();
  if (!key) {
    return res.status(400).json({
      success: false,
      error: 'Custom node key is required',
    });
  }

  const customNodeRecord = await CustomNodeRegistryService.findCustomNodeRecordByKey(key);
  if (!customNodeRecord) {
    return res.status(404).json({
      success: false,
      error: `Custom node folder not found: ${key}`,
    });
  }

  await openFolderInHostExplorer(customNodeRecord.folderPath);
  return res.json({
    success: true,
    data: {
      key,
      folderPath: customNodeRecord.folderPath,
    },
  });
}));

/** Run one file-backed custom node directly with ad-hoc inputs for local development feedback. */
router.post('/:key/test', requireAdmin, asyncHandler(async (req: Request, res: Response) => {
  const key = String(req.params.key ?? '').trim();
  if (!key) {
    return res.status(400).json({
      success: false,
      error: 'Custom node key is required',
    });
  }

  const scan = await CustomNodeRegistryService.syncCustomNodesFromFileSystem();
  const source = scan.nodes.find(node => node.manifest.key === key);
  const moduleRecord = ModuleDefinitionModel.findByExternalKey(key);
  if (!source || scan.errors.some(error => error.folderPath === source.folderPath)
      || !moduleRecord?.is_active || moduleRecord.authoring_source !== 'custom_node_fs') {
    return res.status(404).json({
      success: false,
      error: `Custom node not found: ${key}`,
    });
  }

  if (moduleRecord.engine_type !== 'custom_js') {
    return res.status(400).json({
      success: false,
      error: `Custom node test is only supported for custom_js modules: ${key}`,
    });
  }

  const parsedModule = parseModuleDefinition(moduleRecord);
  const rawInputs = req.body && typeof req.body === 'object' && !Array.isArray(req.body) && req.body.inputs && typeof req.body.inputs === 'object' && !Array.isArray(req.body.inputs)
    ? req.body.inputs as Record<string, unknown>
    : {};

  // Same input handling as a graph run: defaults, library image refs, required check.
  const testNode = { id: '__custom-node-test__', module_id: parsedModule.id, input_values: rawInputs } as GraphWorkflowNode;
  const resolvedInputs = await materializeLibraryImageInputs(
    parsedModule.engine_type,
    parsedModule.exposed_inputs,
    resolveNodeInputs(testNode, parsedModule, {}),
  );
  validateRequiredInputs(testNode, parsedModule, resolvedInputs);

  const { executionResult, entry, folderPath } = await runCustomJsModuleOnce({
    moduleDefinition: parsedModule,
    resolvedInputs,
    node: {
      id: '__custom-node-test__',
      moduleId: parsedModule.id,
      moduleName: parsedModule.name,
    },
    workflow: {
      id: 0,
      name: 'Custom Node Test',
      executionId: 0,
    },
  });

  return res.json({
    success: true,
    data: {
      key,
      name: parsedModule.name,
      entry,
      folderPath,
      outputs: executionResult.outputs,
      metadata: executionResult.metadata ?? null,
      logs: executionResult.logs,
    },
  });
}));

export const customNodeRoutes = router;
export default router;
