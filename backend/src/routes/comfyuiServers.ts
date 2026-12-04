import axios from 'axios';
import { pipeline } from 'stream/promises';
import { requireAdmin } from '../middleware/authMiddleware';
import { serverForViewer } from './comfyuiServerView';
import { Router, Request, Response } from 'express';
import { routeParam } from './routeParam';
import { ComfyUIServerModel, WorkflowServerModel } from '../models/ComfyUIServer';
import { createComfyUIService } from '../services/comfyuiService';
import { ParallelGenerationService } from '../services/comfyui/parallelGenerationService';
import { buildUnprobedModalRuntimeStatus } from '../services/comfyui/runtimeStatus';
import { getComfyUIServerRuntimeStatuses } from '../services/comfyui/runtimeStatusService';
import { ComfyUIServerResponse, ComfyUIServerCreateData, ComfyUIServerUpdateData, type ComfyUIBackendType } from '../types/comfyuiServer';
import { asyncHandler } from '../middleware/asyncHandler';
import { parsePositiveIntegerQuery, sendRouteBadRequest } from './routeValidation';
import { GENERATION_QUEUE_ROUTING_TAG_PATTERN, normalizeGenerationQueueRoutingTag } from '../services/generationQueueRouting';
import { resolveMcpComfyServer } from '../services/comfyui/comfyWorkflowInputs';
import { fetchMiniMaxH3RefModLibrary, MiniMaxH3RefModLibraryError } from '../services/comfyui/refmodLibrary';

const router = Router();
const INVALID_SERVER_ID_ERROR = 'Invalid server ID';

/** Parse the server route id once and keep the legacy 400 response body on invalid input. */
function getServerIdOrSendBadRequest(req: Request, res: Response): number | null {
  const id = Number.parseInt(routeParam(req.params.id), 10);
  if (Number.isNaN(id)) {
    sendRouteBadRequest(res, INVALID_SERVER_ID_ERROR);
    return null;
  }

  return id;
}

/** Send the legacy not-found response for missing ComfyUI servers. */
function sendServerNotFound(res: Response) {
  return res.status(404).json({
    success: false,
    error: 'Server not found'
  } as ComfyUIServerResponse);
}

function parseBackendTypeInput(value: unknown): ComfyUIBackendType {
  if (value === undefined || value === null || value === '') {
    return 'comfyui';
  }

  if (value === 'comfyui' || value === 'modal') {
    return value;
  }

  throw new Error('backend_type must be either comfyui or modal');
}

function sendModalRepresentativeBadRequest(res: Response) {
  return res.status(400).json({
    success: false,
    error: 'Modal servers cannot be representative servers'
  } as ComfyUIServerResponse);
}

function parseCapacityInput(value: unknown, backendType: ComfyUIBackendType) {
  if (value === undefined || value === null || value === '') {
    return backendType === 'modal' ? 10 : 1;
  }

  const capacity = Number(value);
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100) {
    throw new Error('capacity must be an integer between 1 and 100');
  }

  return capacity;
}

function parseRoutingTagsInput(value: unknown) {
  if (value === undefined) {
    return { provided: false, tags: [] as string[] };
  }

  if (value === null) {
    return { provided: true, tags: [] as string[] };
  }

  if (!Array.isArray(value)) {
    throw new Error('routing_tags must be an array of strings');
  }

  const tags = Array.from(new Set(value.map((entry) => {
    if (typeof entry !== 'string') {
      throw new Error('routing_tags must contain only strings');
    }

    const normalized = normalizeGenerationQueueRoutingTag(entry);
    if (!GENERATION_QUEUE_ROUTING_TAG_PATTERN.test(normalized)) {
      throw new Error(`Invalid routing tag: ${entry}`);
    }

    return normalized;
  }).filter((entry) => entry.length > 0)));

  return { provided: true, tags };
}

/**
 * 모든 서버 조회
 * GET /api/comfyui-servers
 */
router.get('/', asyncHandler(async (req: Request, res: Response) => {
  try {
    const activeOnly = req.query.active === 'true';
    const servers = await ComfyUIServerModel.findAll(activeOnly);

    const response: ComfyUIServerResponse = {
      success: true,
      data: servers.map((server) => serverForViewer(req, server))
    };

    return res.json(response);
  } catch (error) {
    console.error('Error getting servers:', error);
    const response: ComfyUIServerResponse = {
      success: false,
      error: 'Failed to get servers'
    };
    return res.status(500).json(response);
  }
}));

/**
 * 모든 활성 서버 연결 테스트
 * GET /api/comfyui-servers/test-all-connections
 * NOTE: Must be defined before /:id route
 */
router.get('/test-all-connections', asyncHandler(async (req: Request, res: Response) => {
  try {
    const servers = await ComfyUIServerModel.findActiveServers();

    if (servers.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'No active servers found'
      } as ComfyUIServerResponse);
    }

    const serverList = servers.map(s => ({ id: s.id, name: s.name, endpoint: s.endpoint, backend_type: s.backend_type, capacity: s.capacity }));
    const results = await ParallelGenerationService.testMultipleConnections(serverList);

    const response: ComfyUIServerResponse = {
      success: true,
      data: {
        total_servers: servers.length,
        results
      }
    };

    return res.json(response);
  } catch (error) {
    console.error('Error testing all connections:', error);
    const response: ComfyUIServerResponse = {
      success: false,
      error: 'Failed to test connections'
    };
    return res.status(500).json(response);
  }
}));

/**
 * 서버 런타임 상태 조회
 * GET /api/comfyui-servers/status
 * NOTE: Must be defined before /:id route
 */
router.get('/status', asyncHandler(async (req: Request, res: Response) => {
  try {
    const activeOnly = req.query.active !== 'false';
    const servers = activeOnly
      ? await ComfyUIServerModel.findActiveServers()
      : await ComfyUIServerModel.findAll(false);

    const statuses = await getComfyUIServerRuntimeStatuses(servers);
    return res.json({
      success: true,
      data: statuses.map((status) => serverForViewer(req, status)),
    } as ComfyUIServerResponse);
  } catch (error) {
    console.error('Error getting runtime statuses:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to get runtime statuses'
    } as ComfyUIServerResponse);
  }
}));

router.get('/refmods', asyncHandler(async (req: Request, res: Response) => {
  const workflowId = parsePositiveIntegerQuery(req.query.workflowId === '' ? undefined : req.query.workflowId, 0, { error: 'workflowId must be a positive integer' });
  const serverId = parsePositiveIntegerQuery(req.query.serverId === '' ? undefined : req.query.serverId, 0, { error: 'serverId must be a positive integer' });
  if (!workflowId.ok) return sendRouteBadRequest(res, workflowId.error);
  if (!serverId.ok) return sendRouteBadRequest(res, serverId.error);

  let server;
  try {
    server = resolveMcpComfyServer(workflowId.value || undefined, serverId.value || undefined);
  } catch (error) {
    return res.status(404).json({ success: false, error: (error as Error).message });
  }
  try {
    const entries = await fetchMiniMaxH3RefModLibrary(server);
    return res.json({ success: true, data: { server_id: server.id, server_name: server.name, entries } });
  } catch (error) {
    return res.status(error instanceof MiniMaxH3RefModLibraryError ? error.statusCode : 502)
      .json({ success: false, error: (error as Error).message });
  }
}));

/**
 * A picture in a ComfyUI server's input folder, for previews of the file names a workflow saved (SnapRef pictures).
 * GET /api/comfyui-servers/input-image?name=&workflowId=&serverId=
 */
router.get('/input-image', asyncHandler(async (req: Request, res: Response) => {
  const workflowId = parsePositiveIntegerQuery(req.query.workflowId === '' ? undefined : req.query.workflowId, 0, { error: 'workflowId must be a positive integer' });
  const serverId = parsePositiveIntegerQuery(req.query.serverId === '' ? undefined : req.query.serverId, 0, { error: 'serverId must be a positive integer' });
  if (!workflowId.ok) return sendRouteBadRequest(res, workflowId.error);
  if (!serverId.ok) return sendRouteBadRequest(res, serverId.error);
  // ComfyUI keeps subfolders in the name and may annotate the folder ("a.png [input]"); only the input folder is served.
  const name = (typeof req.query.name === 'string' ? req.query.name : '').trim().replace(/ \[input\]$/, '').replace(/\\/g, '/');
  if (!name || name.length > 500 || name.startsWith('/') || name.split('/').includes('..')) return sendRouteBadRequest(res, 'name must be an input file name');

  let server;
  try {
    server = resolveMcpComfyServer(workflowId.value || undefined, serverId.value || undefined);
  } catch (error) {
    return res.status(404).json({ success: false, error: (error as Error).message });
  }
  // Modal backends expose no ComfyUI REST routes.
  if (server.backend_type === 'modal') return res.status(404).json({ success: false, error: 'Input pictures are not available on a Modal server' });
  const slash = name.lastIndexOf('/');
  try {
    const upstream = await axios.get('/view', {
      baseURL: server.endpoint, timeout: 15_000, responseType: 'stream',
      params: { filename: name.slice(slash + 1), subfolder: slash < 0 ? '' : name.slice(0, slash), type: 'input' },
    });
    const contentType = String(upstream.headers['content-type'] ?? '');
    // SVG can carry script and this is served from the app's origin.
    if (!contentType.startsWith('image/') || contentType.includes('svg')) {
      upstream.data.destroy();
      return res.status(415).json({ success: false, error: 'Not a picture' });
    }
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    await pipeline(upstream.data, res);
    return res;
  } catch (error) {
    if (res.headersSent) return res.destroy();
    return res.status(axios.isAxiosError(error) && error.response ? 404 : 502).json({ success: false, error: 'Input picture not found on the ComfyUI server' });
  }
}));

/**
 * 단일 서버 런타임 상태 조회
 * GET /api/comfyui-servers/:id/status
 * NOTE: Must be defined before /:id route
 */
router.get('/:id/status', asyncHandler(async (req: Request, res: Response) => {
  const id = getServerIdOrSendBadRequest(req, res);
  if (id === null) {
    return;
  }

  try {
    const server = await ComfyUIServerModel.findById(id);
    if (!server) {
      return sendServerNotFound(res);
    }

    const shouldProbeModal = req.query.probe === 'true';
    const status = server.backend_type === 'modal' && !shouldProbeModal
      ? buildUnprobedModalRuntimeStatus(server)
      : await createComfyUIService(server.endpoint, server).getRuntimeStatus(server);
    return res.json({
      success: true,
      data: status,
    } as ComfyUIServerResponse);
  } catch (error) {
    console.error('Error getting runtime status:', error);
    return res.status(500).json({
      success: false,
      error: 'Failed to get runtime status'
    } as ComfyUIServerResponse);
  }
}));

/**
 * 서버 연결 테스트
 * GET /api/comfyui-servers/:id/test-connection
 * NOTE: Must be defined before /:id route
 */
router.get('/:id/test-connection', asyncHandler(async (req: Request, res: Response) => {
  const id = getServerIdOrSendBadRequest(req, res);
  if (id === null) {
    return;
  }

  try {
    const server = await ComfyUIServerModel.findById(id);
    if (!server) {
      return sendServerNotFound(res);
    }

    const results = await ParallelGenerationService.testMultipleConnections([
      { id: server.id, name: server.name, endpoint: server.endpoint, backend_type: server.backend_type, capacity: server.capacity }
    ]);

    const response: ComfyUIServerResponse = {
      success: true,
      data: results[0]
    };

    return res.json(response);
  } catch (error) {
    console.error('Error testing connection:', error);
    const response: ComfyUIServerResponse = {
      success: false,
      error: 'Failed to test connection'
    };
    return res.status(500).json(response);
  }
}));

/**
 * 서버를 사용하는 워크플로우 목록 조회
 * GET /api/comfyui-servers/:id/workflows
 * NOTE: Must be defined before /:id route
 */
router.get('/:id/workflows', asyncHandler(async (req: Request, res: Response) => {
  const id = getServerIdOrSendBadRequest(req, res);
  if (id === null) {
    return;
  }

  try {
    const workflows = await WorkflowServerModel.findWorkflowsByServer(id);

    const response: ComfyUIServerResponse = {
      success: true,
      data: workflows
    };

    return res.json(response);
  } catch (error) {
    console.error('Error getting server workflows:', error);
    const response: ComfyUIServerResponse = {
      success: false,
      error: 'Failed to get server workflows'
    };
    return res.status(500).json(response);
  }
}));

/**
 * 특정 서버 조회
 * GET /api/comfyui-servers/:id
 * NOTE: Must be defined after specific routes
 */
router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
  const id = getServerIdOrSendBadRequest(req, res);
  if (id === null) {
    return;
  }

  try {
    const server = await ComfyUIServerModel.findById(id);

    if (!server) {
      return sendServerNotFound(res);
    }

    // 서버 통계 조회
    const stats = await ComfyUIServerModel.getStatsByServer(id);

    const response: ComfyUIServerResponse = {
      success: true,
      data: {
        ...server,
        stats
      }
    };

    return res.json(response);
  } catch (error) {
    console.error('Error getting server:', error);
    const response: ComfyUIServerResponse = {
      success: false,
      error: 'Failed to get server'
    };
    return res.status(500).json(response);
  }
}));

/**
 * 새 서버 생성
 * POST /api/comfyui-servers
 */
router.post('/', requireAdmin, asyncHandler(async (req: Request, res: Response) => {
  const { name, endpoint, description, is_active, is_default } = req.body;

  if (!name || !endpoint) {
    return res.status(400).json({
      success: false,
      error: 'Name and endpoint are required'
    } as ComfyUIServerResponse);
  }

  try {
    // 이름 중복 확인
    const exists = await ComfyUIServerModel.existsByName(name);
    if (exists) {
      return res.status(409).json({
        success: false,
        error: 'Server name already exists'
      } as ComfyUIServerResponse);
    }

    const parsedRoutingTags = parseRoutingTagsInput(req.body?.routing_tags);
    const backendType = parseBackendTypeInput(req.body?.backend_type);
    const requestedDefault = is_default === true;
    if (backendType === 'modal' && requestedDefault) {
      return sendModalRepresentativeBadRequest(res);
    }

    const serverData: ComfyUIServerCreateData = {
      name,
      endpoint,
      backend_type: backendType,
      capacity: parseCapacityInput(req.body?.capacity, backendType),
      description,
      routing_tags_json: parsedRoutingTags.provided ? JSON.stringify(parsedRoutingTags.tags) : null,
      is_active,
      is_default: requestedDefault
    };

    const serverId = await ComfyUIServerModel.create(serverData);

    const response: ComfyUIServerResponse = {
      success: true,
      data: {
        id: serverId,
        message: 'Server created successfully'
      }
    };

    return res.status(201).json(response);
  } catch (error) {
    if (error instanceof Error && (error.message.includes('routing_tags') || error.message.includes('routing tag') || error.message.includes('backend_type') || error.message.includes('capacity'))) {
      return res.status(400).json({
        success: false,
        error: error.message
      } as ComfyUIServerResponse);
    }

    console.error('Error creating server:', error);
    const response: ComfyUIServerResponse = {
      success: false,
      error: 'Failed to create server'
    };
    return res.status(500).json(response);
  }
}));

/**
 * 서버 업데이트
 * PUT /api/comfyui-servers/:id
 */
router.put('/:id', requireAdmin, asyncHandler(async (req: Request, res: Response) => {
  const id = getServerIdOrSendBadRequest(req, res);
  if (id === null) {
    return;
  }

  const { name, endpoint, description, is_active, is_default } = req.body;

  try {
    const existingServer = ComfyUIServerModel.findById(id);
    if (!existingServer) {
      return sendServerNotFound(res);
    }

    // 이름 중복 확인 (변경하는 경우)
    if (name) {
      const exists = await ComfyUIServerModel.existsByName(name, id);
      if (exists) {
        return res.status(409).json({
          success: false,
          error: 'Server name already exists'
        } as ComfyUIServerResponse);
      }
    }

    const parsedRoutingTags = parseRoutingTagsInput(req.body?.routing_tags);
    const backendType = req.body?.backend_type === undefined ? undefined : parseBackendTypeInput(req.body?.backend_type);
    const nextBackendType = backendType ?? existingServer.backend_type;
    const requestedDefault = is_default === true;
    if (nextBackendType === 'modal' && requestedDefault) {
      return sendModalRepresentativeBadRequest(res);
    }

    const capacity = req.body?.capacity !== undefined
      ? parseCapacityInput(req.body?.capacity, nextBackendType)
      : backendType !== undefined
        ? parseCapacityInput(undefined, backendType)
        : undefined;
    const serverData: ComfyUIServerUpdateData = {
      name,
      endpoint,
      backend_type: backendType,
      capacity,
      description,
      routing_tags_json: parsedRoutingTags.provided ? JSON.stringify(parsedRoutingTags.tags) : undefined,
      is_active,
      is_default: is_default === undefined ? undefined : is_default === true
    };

    const updated = await ComfyUIServerModel.update(id, serverData);

    if (!updated) {
      return sendServerNotFound(res);
    }

    const response: ComfyUIServerResponse = {
      success: true,
      data: {
        message: 'Server updated successfully'
      }
    };

    return res.json(response);
  } catch (error) {
    if (error instanceof Error && (error.message.includes('routing_tags') || error.message.includes('routing tag') || error.message.includes('backend_type') || error.message.includes('capacity'))) {
      return res.status(400).json({
        success: false,
        error: error.message
      } as ComfyUIServerResponse);
    }

    console.error('Error updating server:', error);
    const response: ComfyUIServerResponse = {
      success: false,
      error: 'Failed to update server'
    };
    return res.status(500).json(response);
  }
}));

/**
 * 서버 삭제
 * DELETE /api/comfyui-servers/:id
 */
router.delete('/:id', requireAdmin, asyncHandler(async (req: Request, res: Response) => {
  const id = getServerIdOrSendBadRequest(req, res);
  if (id === null) {
    return;
  }

  try {
    const deleted = await ComfyUIServerModel.delete(id);

    if (!deleted) {
      return sendServerNotFound(res);
    }

    const response: ComfyUIServerResponse = {
      success: true,
      data: {
        message: 'Server deleted successfully'
      }
    };

    return res.json(response);
  } catch (error) {
    console.error('Error deleting server:', error);
    const response: ComfyUIServerResponse = {
      success: false,
      error: 'Failed to delete server'
    };
    return res.status(500).json(response);
  }
}));

export { router as comfyuiServerRoutes };
