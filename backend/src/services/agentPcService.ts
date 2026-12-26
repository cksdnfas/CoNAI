import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { runtimePaths } from '../config/runtimePaths';
import { writeJsonFileAtomic } from '../utils/jsonFile';
import {
  EXTERNAL_MCP_SCOPES,
  externalMcpServerViews,
  loadExternalMcpServers,
  refreshExternalMcpServer,
  saveExternalMcpServer,
  type ExternalMcpServerConfig,
  type ExternalMcpScope,
  type ExternalMcpStatus,
} from './externalMcp/externalMcpServers';
import { ChatProfileStore } from './codex-chat/chatProfiles';
import { ChatSkillStore } from './codex-chat/chatSkills';
import { ModelSlotStore } from './codex-chat/modelSlots';

/**
 * Isolated Agent PC instances an administrator attaches to CoNAI (KasmVNC display + Streamable HTTP MCP).
 * Display credentials stay on the server; API views report only whether a password is saved.
 */

export type AgentPcInstanceConfig = {
  id: string;
  name: string;
  mcpUrl: string;
  displayUrl: string;
  vncUser: string;
  vncPassword: string;
  externalMcpId: string | null;
  profileId: number | null;
};

export type AgentPcInstanceInput = {
  id: string;
  name?: string;
  mcpUrl: string;
  displayUrl: string;
  vncUser?: string;
  /** Omit or pass null to keep an existing stored password; pass "" to clear it. */
  vncPassword?: string | null;
  externalMcpId?: string | null;
  profileId?: number | null;
};

export type AgentPcInstanceView = Omit<AgentPcInstanceConfig, 'vncPassword'> & {
  hasVncPassword: boolean;
  displayPath: string;
  mcp: {
    registered: boolean;
    id: string | null;
    enabled: boolean;
    scope: ExternalMcpScope | null;
    timeoutSeconds: number | null;
    hasAuthHeader: boolean;
    status: ExternalMcpStatus | null;
  };
  profile: {
    id: number;
    name: string;
    enabled: boolean;
    agentEnabled: boolean;
    skillLinked: boolean;
  } | null;
};

export type AgentPcProbeResult = {
  id: string;
  checkedAt: string;
  mcpHealth: { ok: boolean; status: number | null; error: string | null };
  display: { ok: boolean; status: number | null; error: string | null };
  externalMcp: ExternalMcpStatus | null;
};

export type AgentPcSetupInput = {
  registerMcp?: boolean;
  mcpToken?: string | null;
  mcpScope?: ExternalMcpScope;
  mcpTimeoutSeconds?: number;
  createProfile?: boolean;
  profileName?: string;
  modelSlotId?: number | null;
  linkSkill?: boolean;
};

export type AgentPcSetupResult = {
  instance: AgentPcInstanceView;
  mcpRegistered: boolean;
  mcpToolCount: number;
  mcpError: string | null;
  profileCreated: boolean;
  profileUpdated: boolean;
  profileId: number | null;
  linkedSkillIds: number[];
};

export class AgentPcError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const INSTANCE_ID_PATTERN = /^[a-z][a-z0-9]{0,15}$/;
const MAX_INSTANCES = 12;
const PROBE_TIMEOUT_MS = 6_000;
const AGENT_PC_PLUGIN_ID = 'agent-pc';
const DEFAULT_AGENT_PC_TOOL_SUFFIXES = [
  'browser_guide',
  'browser_run',
  'browser_status',
  'browser_screenshot',
  'pc_list_files',
  'pc_read_file',
  'pc_write_file',
  'pc_exec',
  'pc_desktop',
] as const;

const AGENT_PC_BRIDGE_TOOLS = ['agent_pc_pull_file', 'agent_pc_push_file'] as const;

function defaultAgentPcToolNames(mcpId: string): string[] {
  return [
    ...DEFAULT_AGENT_PC_TOOL_SUFFIXES.map((suffix) => `x_${mcpId}_${suffix}`),
    ...AGENT_PC_BRIDGE_TOOLS,
  ];
}

const configFilePath = () => path.join(runtimePaths.basePath, 'config', 'agent-pc.json');

let cachedPath: string | null = null;
let cachedInstances: AgentPcInstanceConfig[] | null = null;

function clip(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function normalizeHttpUrl(value: unknown, label: string): string {
  const raw = clip(value, 2000);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AgentPcError(`${label} 주소를 http(s) 형식으로 적어줘.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AgentPcError(`${label} 주소는 http 또는 https만 쓸 수 있어.`);
  }
  if (parsed.username || parsed.password) {
    throw new AgentPcError(`${label} 주소에 인증 정보를 직접 넣지 말고 전용 칸에 적어줘.`);
  }
  return parsed.search || parsed.hash ? parsed.href : parsed.href.replace(/\/+$/, '');
}

function normalizeStoredInstance(value: unknown): AgentPcInstanceConfig | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const id = clip(input.id, 16);
  if (!INSTANCE_ID_PATTERN.test(id)) return null;
  try {
    const mcpUrl = normalizeHttpUrl(input.mcpUrl, 'MCP');
    const displayUrl = normalizeHttpUrl(input.displayUrl, '화면');
    const externalMcpIdRaw = clip(input.externalMcpId, 16);
    const externalMcpId = INSTANCE_ID_PATTERN.test(externalMcpIdRaw) ? externalMcpIdRaw : null;
    const profileId = Number.isInteger(input.profileId) && Number(input.profileId) > 0 ? Number(input.profileId) : null;
    return {
      id,
      name: clip(input.name, 60) || id,
      mcpUrl,
      displayUrl,
      vncUser: clip(input.vncUser, 64) || 'admin',
      vncPassword: typeof input.vncPassword === 'string' ? input.vncPassword.slice(0, 500) : '',
      externalMcpId,
      profileId,
    };
  } catch {
    return null;
  }
}

export function loadAgentPcInstances(): AgentPcInstanceConfig[] {
  const filePath = configFilePath();
  if (cachedInstances && cachedPath === filePath) return cachedInstances;
  try {
    const stored = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { instances?: unknown[] };
    const list = (Array.isArray(stored.instances) ? stored.instances : [])
      .map(normalizeStoredInstance)
      .filter((item): item is AgentPcInstanceConfig => item !== null);
    cachedInstances = list
      .filter((item, index) => list.findIndex((other) => other.id === item.id) === index)
      .slice(0, MAX_INSTANCES);
  } catch {
    cachedInstances = [];
  }
  cachedPath = filePath;
  return cachedInstances;
}

function saveInstances(instances: AgentPcInstanceConfig[]): void {
  const filePath = configFilePath();
  writeJsonFileAtomic(filePath, { instances });
  cachedPath = filePath;
  cachedInstances = instances;
}

export function getAgentPcInstance(id: string): AgentPcInstanceConfig | null {
  if (!INSTANCE_ID_PATTERN.test(id)) return null;
  return loadAgentPcInstances().find((item) => item.id === id) ?? null;
}

function bundledAgentPcSkillIds(): number[] {
  try {
    return ChatSkillStore.list()
      .filter((skill) => skill.pluginId === AGENT_PC_PLUGIN_ID)
      .map((skill) => skill.id);
  } catch {
    return [];
  }
}

function matchesAgentPcMcp(instance: AgentPcInstanceConfig, server: Pick<ExternalMcpServerConfig, 'id' | 'url' | 'transport'>): boolean {
  if (server.id !== (instance.externalMcpId ?? instance.id) || server.transport !== 'http') return false;
  try {
    return normalizeHttpUrl(server.url, 'MCP') === instance.mcpUrl;
  } catch {
    return false;
  }
}

export function agentPcMcpServer(instance: AgentPcInstanceConfig, replacingToken = false) {
  const server = loadExternalMcpServers().find((entry) => entry.id === (instance.externalMcpId ?? instance.id));
  if (server && !matchesAgentPcMcp(instance, server)) {
    if (server.transport !== 'http') {
      throw new AgentPcError('다른 외부 MCP 서버가 이 ID를 쓰고 있어. 다른 PC ID를 입력해줘.', 409);
    }
    if (!replacingToken) {
      throw new AgentPcError('MCP 주소가 바뀌었어. 외부 MCP 서버 등록·갱신을 켜고 새 주소의 토큰을 입력해줘.', 409);
    }
  }
  return server;
}

function toView(instance: AgentPcInstanceConfig): AgentPcInstanceView {
  const mcpView = externalMcpServerViews().find((server) => matchesAgentPcMcp(instance, server));
  const profile = instance.profileId !== null ? ChatProfileStore.find(instance.profileId) : null;
  const skillIds = bundledAgentPcSkillIds();

  return {
    id: instance.id,
    name: instance.name,
    mcpUrl: instance.mcpUrl,
    displayUrl: instance.displayUrl,
    vncUser: instance.vncUser,
    externalMcpId: mcpView ? mcpView.id : instance.externalMcpId,
    profileId: profile ? profile.id : null,
    hasVncPassword: instance.vncPassword.length > 0,
    displayPath: `/api/agent-pc/instances/${instance.id}/display/`,
    mcp: mcpView
      ? {
          registered: true,
          id: mcpView.id,
          enabled: mcpView.enabled,
          scope: mcpView.scope,
          timeoutSeconds: mcpView.timeoutSeconds,
          hasAuthHeader: mcpView.headerNames.some((name) => name.toLowerCase() === 'authorization'),
          status: mcpView.status,
        }
      : {
          registered: false,
          id: null,
          enabled: false,
          scope: null,
          timeoutSeconds: null,
          hasAuthHeader: false,
          status: null,
        },
    profile: profile
      ? {
          id: profile.id,
          name: profile.name,
          enabled: profile.isEnabled,
          agentEnabled: profile.agentEnabled,
          skillLinked: skillIds.length > 0 && skillIds.some((id) => profile.skillIds.includes(id)),
        }
      : null,
  };
}

export function agentPcInstanceViews(): AgentPcInstanceView[] {
  return loadAgentPcInstances().map(toView);
}

export function agentPcInstanceView(id: string): AgentPcInstanceView | null {
  const instance = getAgentPcInstance(id);
  return instance ? toView(instance) : null;
}

export function saveAgentPcInstance(input: AgentPcInstanceInput, previousId?: string): AgentPcInstanceView {
  const instances = loadAgentPcInstances();
  const previous = previousId ? instances.find((item) => item.id === previousId) : undefined;
  if (previousId && !previous) throw new AgentPcError('에이전트 PC를 찾을 수 없어.', 404);
  const id = clip(input?.id ?? previousId, 16);
  if (!INSTANCE_ID_PATTERN.test(id)) {
    throw new AgentPcError('ID는 영문 소문자로 시작하는 소문자·숫자 16자 이내로 적어줘.');
  }
  const existingById = instances.find((item) => item.id === id);
  if (existingById && existingById !== previous) {
    throw new AgentPcError('같은 ID의 에이전트 PC가 이미 있어.', 409);
  }
  if (!previous && instances.length >= MAX_INSTANCES) {
    throw new AgentPcError(`에이전트 PC는 ${MAX_INSTANCES}대까지 등록할 수 있어.`);
  }

  const mcpUrl = normalizeHttpUrl(input.mcpUrl, 'MCP');
  const displayUrl = normalizeHttpUrl(input.displayUrl, '화면');
  const vncUser = clip(input.vncUser, 64) || previous?.vncUser || 'admin';
  if (previous?.vncPassword && input.vncPassword == null && previous.displayUrl !== displayUrl) {
    throw new AgentPcError('화면 주소가 바뀌었어. 새 주소의 화면 비밀번호를 입력해줘.');
  }
  const vncPassword =
    input.vncPassword === undefined || input.vncPassword === null
      ? (previous?.vncPassword ?? '')
      : typeof input.vncPassword === 'string'
        ? input.vncPassword.slice(0, 500)
        : '';

  const externalMcpIdRaw = clip(input.externalMcpId, 16);
  const externalMcpId =
    input.externalMcpId === null
      ? null
      : INSTANCE_ID_PATTERN.test(externalMcpIdRaw)
        ? externalMcpIdRaw
        : (previous?.externalMcpId ?? id);

  const profileId =
    input.profileId === null
      ? null
      : Number.isInteger(input.profileId) && Number(input.profileId) > 0
        ? Number(input.profileId)
        : (previous?.profileId ?? null);

  const saved: AgentPcInstanceConfig = {
    id,
    name: clip(input.name, 60) || previous?.name || id,
    mcpUrl,
    displayUrl,
    vncUser,
    vncPassword,
    externalMcpId,
    profileId,
  };

  const mcpId = externalMcpId ?? id;
  if (!previous || (previous.externalMcpId ?? previous.id) !== mcpId) {
    const server = loadExternalMcpServers().find((entry) => entry.id === mcpId);
    if (server && !matchesAgentPcMcp(saved, server)) {
      throw new AgentPcError('다른 외부 MCP 서버가 이 ID를 쓰고 있어. 다른 PC ID를 입력해줘.', 409);
    }
  }

  const next = previous
    ? instances.map((item) => (item === previous ? saved : item))
    : [...instances, saved];
  saveInstances(next);
  return toView(saved);
}

export function deleteAgentPcInstance(id: string): void {
  const instances = loadAgentPcInstances();
  if (!instances.some((item) => item.id === id)) {
    throw new AgentPcError('에이전트 PC를 찾을 수 없어.', 404);
  }
  saveInstances(instances.filter((item) => item.id !== id));
}

export function agentPcBasicAuthHeader(instance: AgentPcInstanceConfig): string | null {
  if (!instance.vncPassword) return null;
  const user = instance.vncUser || 'admin';
  return `Basic ${Buffer.from(`${user}:${instance.vncPassword}`, 'utf8').toString('base64')}`;
}

function mcpHealthUrlOf(mcpUrl: string): string {
  const url = new URL(mcpUrl);
  url.pathname = url.pathname.replace(/\/mcp\/?$/, '/health') || '/health';
  if (!url.pathname.endsWith('/health')) {
    url.pathname = '/health';
  }
  url.search = '';
  return url.toString();
}

/** Why the Agent PC could not be reached, as one sentence with the next step. */
export function describeAgentPcNetworkError(error: unknown): string {
  const err = error as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string } } | null;
  const code = err?.cause?.code ?? err?.code ?? '';
  const message = err?.message ?? String(error);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return '주소를 찾지 못했어. CoNAI와 에이전트 PC가 같은 Docker 네트워크(별칭 agent-pc)에 있는지 확인해줘.';
  }
  if (err?.name === 'TimeoutError' || /timeout|timed out|aborted/i.test(message)) {
    return '응답이 없어. CoNAI와 에이전트 PC가 같은 Docker 네트워크(별칭 agent-pc)에 있는지 확인해줘.';
  }
  if (code === 'ECONNREFUSED') {
    return '연결이 거부됐어. 에이전트 PC 컨테이너가 실행 중인지와 포트를 확인해줘.';
  }
  return '에이전트 PC에 연결하지 못했어. 컨테이너가 실행 중인지 확인해줘.';
}

/** Why the Agent PC refused a request (`detail`: its own message or body), as one sentence. */
export function describeAgentPcRefusal(status: number, detail = ''): string {
  if (status === 401) return 'MCP 토큰이 맞지 않아. 연결 설정에서 확인해줘.';
  if (/EACCES|EPERM|permission denied/i.test(detail)) return '에이전트 PC에서 이 파일을 다룰 권한이 없어.';
  if (/ENOSPC|no space/i.test(detail)) return '에이전트 PC의 저장 공간이 부족해.';
  if (status === 413) return '파일이 너무 커서 옮길 수 없어.';
  // A page instead of JSON: something else answers at this address.
  if (/^\s*</.test(detail)) return '이 주소는 에이전트 PC가 아니야. 연결 설정의 MCP 주소를 확인해줘.';
  // A missing file is named ("File not found: …"); this is a container without the file API.
  if (status === 404 && detail.trim() === 'Not found') return '이 에이전트 PC 컨테이너는 이전 버전이라 파일을 다룰 수 없어. 컨테이너를 업데이트해줘.';
  // The same for one that can only list and transfer: it knows neither the new requests nor deleting a folder.
  if (status === 405 || /Cannot delete directory through/.test(detail)) return '이 에이전트 PC 컨테이너는 이전 버전이라 이 작업을 할 수 없어. 컨테이너를 업데이트해줘.';
  if (status === 409) return /^A folder/.test(detail) ? '같은 이름의 폴더가 이미 있어.' : '같은 이름의 파일이 이미 있어.';
  if (/into itself/.test(detail)) return '폴더를 자기 안으로 옮길 수 없어.';
  if (status === 404 || /ENOENT|no such file/i.test(detail)) return '그 파일이나 폴더가 없어. 이미 지워졌을 수 있어.';
  return `에이전트 PC가 요청을 처리하지 못했어 (HTTP ${status}).`;
}

export async function probeAgentPcInstance(id: string): Promise<AgentPcProbeResult> {
  const instance = getAgentPcInstance(id);
  if (!instance) throw new AgentPcError('에이전트 PC를 찾을 수 없어.', 404);

  const checkMcpHealth = async () => {
    const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
    try {
      const { status, data } = await axios.get<{ service?: string; status?: string }>(mcpHealthUrlOf(instance.mcpUrl), {
        signal,
        proxy: false,
        maxRedirects: 0,
        maxContentLength: 4096,
        validateStatus: () => true,
      });
      const ok = status === 200 && data?.service === 'conai-agent-pc' && data.status === 'ok';
      return {
        ok,
        status,
        error: ok ? null : `이 주소는 에이전트 PC가 아니야 (HTTP ${status}). 연결 설정의 MCP 주소를 확인해줘.`,
      };
    } catch (error) {
      return {
        ok: false,
        status: null,
        error: describeAgentPcNetworkError(signal.reason ?? error),
      };
    }
  };

  const checkDisplay = async () => {
    try {
      const auth = agentPcBasicAuthHeader(instance);
      const response = await fetch(`${instance.displayUrl}/`, {
        method: 'GET',
        redirect: 'manual',
        headers: auth ? { Authorization: auth } : undefined,
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      await response.body?.cancel();
      if (response.status === 401) {
        return {
          ok: false,
          status: 401,
          error: '화면 아이디 또는 비밀번호가 맞지 않아.',
        };
      }
      return {
        ok: response.status >= 200 && response.status < 400,
        status: response.status,
        error: response.status >= 200 && response.status < 400 ? null : `화면 주소가 응답하지 않아 (HTTP ${response.status}).`,
      };
    } catch (error) {
      return {
        ok: false,
        status: null,
        error: describeAgentPcNetworkError(error),
      };
    }
  };

  const [mcpHealth, display] = await Promise.all([checkMcpHealth(), checkDisplay()]);
  const mcpId = instance.externalMcpId ?? instance.id;
  const statusOf = () => externalMcpServerViews().find((server) => matchesAgentPcMcp(instance, server))?.status ?? null;
  let externalMcp = statusOf();
  // The PC answers again after it was down: read its tools now, since chats only reconnect a server whose list is known.
  if (mcpHealth.ok && externalMcp?.state === 'error') {
    await refreshExternalMcpServer(mcpId);
    externalMcp = statusOf();
  }

  return {
    id: instance.id,
    checkedAt: new Date().toISOString(),
    mcpHealth,
    display,
    externalMcp,
  };
}

function buildAgentPcSystemPrompt(instanceName: string, mcpId: string): string {
  return [
    `You are a dedicated assistant for the isolated Docker Agent PC ("${instanceName}"). Reply concisely in the user's language.`,
    `Do not call any tools (including skills, catalog lookup, or external tools) for greetings, small talk, or general questions about your capabilities — answer directly.`,
    `Use the x_${mcpId}_browser_* and x_${mcpId}_pc_* tools only when the user asks for an actual web search, page navigation, screenshot, or /data/workspace file/command task.`,
    `To deliver an image, screenshot, or downloaded file to the user (instead of only giving an external URL), save it in /data/workspace and call agent_pc_pull_file (set import_to_library: true when the user wants an image shown inline in chat; include a \`\`\`card block with \`files: <file_id>\` for downloadable files).`,
    `To send a CoNAI chat attachment, shared file, or library image into the Agent PC for upload or processing, call agent_pc_push_file first.`,
    `If the required x_${mcpId}_* tools are unavailable or fail to connect, do not hunt through unrelated tools; report the connection issue directly.`,
    `Always close temporary browser spaces with task.finish({ keep: [] }) when done (unless the user asked to keep a tab open), and report only verified findings and outputs.`,
  ].join('\n');
}

/**
 * One-click idempotent setup: registers/refreshes the linked External MCP server and optionally
 * creates/updates a dedicated chat profile wired to its tools and the bundled Agent PC skill.
 */
export async function applyAgentPcSetup(
  id: string,
  input: AgentPcSetupInput = {},
): Promise<AgentPcSetupResult> {
  const instance = getAgentPcInstance(id);
  if (!instance) throw new AgentPcError('에이전트 PC를 찾을 수 없어.', 404);

  const registerMcp = input.registerMcp !== false;
  const createProfile = input.createProfile !== false;
  const linkSkill = input.linkSkill !== false;
  const mcpId = instance.externalMcpId ?? instance.id;
  const mcpScope: ExternalMcpScope = EXTERNAL_MCP_SCOPES.includes(input.mcpScope as ExternalMcpScope)
    ? (input.mcpScope as ExternalMcpScope)
    : 'configure';
  const timeoutRaw = Number(input.mcpTimeoutSeconds);
  const mcpTimeoutSeconds =
    Number.isInteger(timeoutRaw) && timeoutRaw >= 5 && timeoutRaw <= 600 ? timeoutRaw : 180;

  const rawToken = typeof input.mcpToken === 'string' ? input.mcpToken.trim() : '';
  const existingServer = agentPcMcpServer(instance, registerMcp && Boolean(rawToken));

  if (registerMcp) {
    const headers: Array<{ name: string; value?: string }> =
      existingServer && matchesAgentPcMcp(instance, existingServer)
        ? Object.keys(existingServer.headers)
            .filter((name) => !rawToken || name.toLowerCase() !== 'authorization')
            .map((name) => ({ name }))
        : [];
    if (rawToken) {
      headers.push({
        name: 'Authorization',
        value: rawToken.startsWith('Bearer ') ? rawToken : `Bearer ${rawToken}`,
      });
    }

    saveExternalMcpServer(
      {
        id: mcpId,
        name: instance.name,
        enabled: true,
        transport: 'http',
        url: instance.mcpUrl,
        headers,
        command: null,
        args: [],
        env: [],
        scope: mcpScope,
        timeoutSeconds: mcpTimeoutSeconds,
        disabledTools: existingServer?.disabledTools ?? [],
      },
      existingServer?.id,
    );
    await refreshExternalMcpServer(mcpId);
    if (getAgentPcInstance(id) !== instance) {
      throw new AgentPcError('연결 중에 PC 정보가 바뀌었어. 다시 열어 확인해줘.', 409);
    }
  }

  const view = externalMcpServerViews().find((server) => matchesAgentPcMcp(instance, server));
  const mcpRegistered = Boolean(view);
  const mcpToolCount = view?.status.tools.length ?? 0;
  const mcpError = registerMcp && view?.status.state !== 'ready' ? (view?.status.error ?? '연결 상태를 확인하지 못했어.') : null;
  const discoveredTools = view?.status.tools.filter((tool) => tool.enabled).map((tool) => tool.name) ?? [];

  let profileCreated = false;
  let profileUpdated = false;
  let profileId = instance.profileId;
  const linkedSkillIds = linkSkill ? bundledAgentPcSkillIds() : [];

  if (createProfile) {
    const existingProfile = profileId !== null ? ChatProfileStore.find(profileId) : null;
    const requestedScopes: Array<'read' | 'organize' | 'configure'> =
      mcpScope === 'read'
        ? ['read']
        : mcpScope === 'organize'
          ? ['read', 'organize']
          : ['read', 'configure'];
    // Never leave toolAllowlist null: null would expose every other CoNAI / external MCP tool (e.g. OpenViking).
    const scopedAgentTools =
      discoveredTools.length > 0
        ? [...new Set([...discoveredTools, ...AGENT_PC_BRIDGE_TOOLS])]
        : defaultAgentPcToolNames(mcpId);
    const recommendedPrompt = buildAgentPcSystemPrompt(instance.name, mcpId);

    if (existingProfile) {
      const nextScopes = [...new Set([...existingProfile.mcpScopes, ...requestedScopes])];
      const nextSkillIds = [...new Set([...existingProfile.skillIds, ...linkedSkillIds])];
      // If an earlier setup left toolAllowlist null, tighten it to this PC's own tools; otherwise merge.
      const nextTools = existingProfile.toolAllowlist
        ? [...new Set([...existingProfile.toolAllowlist, ...scopedAgentTools])]
        : scopedAgentTools;
      const shouldRefreshDefaultPrompt =
        existingProfile.systemPrompt.startsWith('너는 격리된 Docker 에이전트 PC(') ||
        existingProfile.systemPrompt.startsWith('You are a dedicated assistant for the isolated Docker Agent PC (');
      ChatProfileStore.update(existingProfile.id, {
        mcpEnabled: true,
        mcpScopes: nextScopes,
        toolAllowlist: nextTools,
        visionEnabled: true,
        agentEnabled: true,
        agentDescription: `Performs EGO browser search, web navigation, screenshots, and /data/workspace file or command tasks on isolated Docker Agent PC "${instance.name}".`,
        skillIds: nextSkillIds,
        ...(shouldRefreshDefaultPrompt ? { systemPrompt: recommendedPrompt } : {}),
        ...(input.modelSlotId !== undefined ? { modelSlotId: input.modelSlotId } : {}),
      });
      profileId = existingProfile.id;
      profileUpdated = true;
    } else {
      const defaultChatSlot =
        input.modelSlotId !== undefined
          ? input.modelSlotId
          : ModelSlotStore.routeId('chat');
      const profileName = clip(input.profileName, 60) || `${instance.name} (EGO)`;
      const created = ChatProfileStore.create({
        name: profileName,
        tagline: '격리 Docker PC에서 EGO 브라우저와 워크스페이스 작업을 수행하는 에이전트',
        engine: 'llm',
        llmRuntime: 'direct',
        modelSlotId: defaultChatSlot,
        systemPrompt: recommendedPrompt,
        mcpEnabled: true,
        mcpScopes: requestedScopes,
        toolAllowlist: scopedAgentTools,
        visionEnabled: true,
        agentEnabled: true,
        agentDescription: `Performs EGO browser search, web navigation, screenshots, and /data/workspace file or command tasks on isolated Docker Agent PC "${instance.name}".`,
        skillIds: linkedSkillIds,
      });
      profileId = created.id;
      profileCreated = true;
    }
  }

  const updatedView = saveAgentPcInstance(
    {
      id: instance.id,
      name: instance.name,
      mcpUrl: instance.mcpUrl,
      displayUrl: instance.displayUrl,
      vncUser: instance.vncUser,
      externalMcpId: mcpId,
      profileId,
    },
    instance.id,
  );

  return {
    instance: updatedView,
    mcpRegistered,
    mcpToolCount,
    mcpError,
    profileCreated,
    profileUpdated,
    profileId,
    linkedSkillIds,
  };
}
