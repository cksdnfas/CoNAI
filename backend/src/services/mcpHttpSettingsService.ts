import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { McpHttpApiKey, McpHttpScope, McpHttpSettings, ChatExecutionContext } from '@conai/shared';
import { runtimePaths } from '../config/runtimePaths';
import type { McpRequester } from '../mcp/context';
import { AuthPermissionGroup } from '../models/AuthPermissionGroup';
import { writeJsonFileAtomic } from '../utils/jsonFile';

const MCP_HTTP_SETTINGS_FILE_PATH = path.join(runtimePaths.basePath, 'config', 'mcp-http.json');
const MCP_API_KEY_PREFIX = 'conai_mcp_';
const MCP_KEY_ID_PREFIX = 'mcpkey_';
export const MCP_HTTP_SCOPES: readonly McpHttpScope[] = ['read', 'generate', 'organize', 'delete', 'backup', 'restore'];

type StoredMcpHttpSettings = McpHttpSettings & {
  signingSecret: string;
};

export interface McpHttpAuthentication {
  research?: import('./codex-chat/chatResearch').ChatResearchExecution;
  workspaces?: import('@conai/shared').WorkspaceBinding[];
  chatContext?: ChatExecutionContext;
  keyId: string;
  keyName: string;
  scopes: McpHttpScope[];
  requester?: McpRequester;
  /** HTTP MCP keys: the key's permission group (null: none), which decides its tools like an account's groups. */
  keyGroup?: string | null;
  source?: 'http' | 'stdio' | 'codex-chat';
  toolAllowlist?: string[] | null;
  /** Codex chat sessions: the profile's generation presets (each a generate_image tool; free-form generation withheld). */
  generationPresetIds?: number[];
  generationPresetSnapshot?: string;
}

function generateApiKey(): string {
  return `${MCP_API_KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

function generateKeyId(): string {
  return `${MCP_KEY_ID_PREFIX}${crypto.randomBytes(9).toString('base64url')}`;
}

function generateSigningSecret(): string {
  return crypto.randomBytes(48).toString('base64url');
}

function isValidApiKey(value: unknown): value is string {
  return typeof value === 'string'
    && value.startsWith(MCP_API_KEY_PREFIX)
    && value.length >= MCP_API_KEY_PREFIX.length + 43;
}

function normalizeUpdatedAt(value: unknown): string {
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }

  return new Date().toISOString();
}

/** A stored group key, or null. Keys from before groups (per-key scopes) start with none. */
function normalizeGroupKey(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** The group a key is given must exist; permissions only ever come from a permission group. */
function requireGroupKey(value: unknown): string {
  const groupKey = normalizeGroupKey(value);
  if (!groupKey || !AuthPermissionGroup.listAllGroups().some((group) => group.group_key === groupKey)) {
    throw new Error('A valid permission group is required');
  }
  return groupKey;
}

function normalizeKey(value: unknown, index: number): McpHttpApiKey | null {
  if (!value || typeof value !== 'object') {
    return null;
  }

  const record = value as Record<string, unknown>;
  if (!isValidApiKey(record.apiKey)) {
    return null;
  }

  const now = new Date().toISOString();
  return {
    id: typeof record.id === 'string' && record.id.trim() ? record.id.trim() : generateKeyId(),
    name: typeof record.name === 'string' && record.name.trim() ? record.name.trim().slice(0, 80) : `MCP 키 ${index + 1}`,
    apiKey: record.apiKey,
    groupKey: normalizeGroupKey(record.groupKey),
    createdAt: normalizeUpdatedAt(record.createdAt ?? now),
    updatedAt: normalizeUpdatedAt(record.updatedAt ?? now),
  };
}

function createDefaultKey(): McpHttpApiKey {
  const now = new Date().toISOString();
  return {
    id: generateKeyId(),
    name: '기본 키',
    apiKey: generateApiKey(),
    groupKey: null,
    createdAt: now,
    updatedAt: now,
  };
}

function createDefaultSettings(): StoredMcpHttpSettings {
  return {
    enabled: false,
    keys: [createDefaultKey()],
    signingSecret: generateSigningSecret(),
    updatedAt: new Date().toISOString(),
  };
}

function normalizeSettings(value: unknown): StoredMcpHttpSettings {
  if (!value || typeof value !== 'object') {
    return createDefaultSettings();
  }

  const record = value as Record<string, unknown>;
  const migratedLegacyKey = isValidApiKey(record.apiKey)
    ? [{
        id: generateKeyId(),
        name: '기본 키',
        apiKey: record.apiKey,
        groupKey: null,
        createdAt: normalizeUpdatedAt(record.updatedAt),
        updatedAt: normalizeUpdatedAt(record.updatedAt),
      } satisfies McpHttpApiKey]
    : [];
  const keys = (Array.isArray(record.keys) ? record.keys : migratedLegacyKey)
    .map(normalizeKey)
    .filter((key): key is McpHttpApiKey => key !== null);

  return {
    enabled: record.enabled === true && keys.length > 0,
    keys: keys.length > 0 ? keys : [createDefaultKey()],
    signingSecret: typeof record.signingSecret === 'string' && record.signingSecret.length >= 43
      ? record.signingSecret
      : generateSigningSecret(),
    updatedAt: normalizeUpdatedAt(record.updatedAt),
  };
}

function readFileStamp(): string | null {
  const stat = fs.statSync(MCP_HTTP_SETTINGS_FILE_PATH, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}` : null;
}

function publicSettings(settings: StoredMcpHttpSettings): McpHttpSettings {
  return {
    enabled: settings.enabled,
    keys: settings.keys.map((key) => ({ ...key })),
    updatedAt: settings.updatedAt,
  };
}

class McpHttpSettingsService {
  private settings: StoredMcpHttpSettings | null = null;
  private fileStamp: string | null = null;

  private saveSettings(settings: StoredMcpHttpSettings): McpHttpSettings {
    writeJsonFileAtomic(MCP_HTTP_SETTINGS_FILE_PATH, settings, { mode: 0o600 });

    try {
      fs.chmodSync(MCP_HTTP_SETTINGS_FILE_PATH, 0o600);
    } catch {
      // Some Windows filesystems do not expose POSIX permission bits.
    }

    this.settings = settings;
    this.fileStamp = readFileStamp();
    return publicSettings(settings);
  }

  private loadStoredSettings(): StoredMcpHttpSettings {
    // Taken before the read, so a write landing in between is picked up by the next call.
    const stamp = readFileStamp();
    if (this.settings && stamp !== null && stamp === this.fileStamp) {
      return this.settings;
    }

    if (stamp === null) {
      this.saveSettings(createDefaultSettings());
      return this.settings!;
    }

    try {
      const rawSettings = JSON.parse(fs.readFileSync(MCP_HTTP_SETTINGS_FILE_PATH, 'utf8'));
      const normalizedSettings = normalizeSettings(rawSettings);
      if (JSON.stringify(rawSettings) !== JSON.stringify(normalizedSettings)) {
        this.saveSettings(normalizedSettings);
      } else {
        this.settings = normalizedSettings;
        this.fileStamp = stamp;
      }
      return this.settings!;
    } catch (error) {
      if (this.settings) {
        // A half-saved manual edit must not replace every key with defaults: keep the last good settings.
        console.error('[MCP] Failed to reload HTTP settings; keeping the previous ones:', error);
        if (error instanceof SyntaxError) this.fileStamp = stamp;
        return this.settings;
      }
      console.error('[MCP] Failed to load HTTP settings; disabling the endpoint:', error);
      this.saveSettings(createDefaultSettings());
      return this.settings!;
    }
  }

  loadSettings(): McpHttpSettings {
    return publicSettings(this.loadStoredSettings());
  }

  updateEnabled(enabled: boolean): McpHttpSettings {
    const current = this.loadStoredSettings();
    return this.saveSettings({
      ...current,
      enabled: enabled && current.keys.length > 0,
      updatedAt: new Date().toISOString(),
    });
  }

  createApiKey(name: string, groupKey: unknown): McpHttpSettings {
    const normalizedName = name.trim().slice(0, 80);
    if (!normalizedName) {
      throw new Error('name is required');
    }
    const group = requireGroupKey(groupKey);

    const current = this.loadStoredSettings();
    const now = new Date().toISOString();
    return this.saveSettings({
      ...current,
      keys: [...current.keys, {
        id: generateKeyId(),
        name: normalizedName,
        apiKey: generateApiKey(),
        groupKey: group,
        createdAt: now,
        updatedAt: now,
      }],
      updatedAt: now,
    });
  }

  rotateApiKey(keyId?: string): McpHttpSettings {
    const current = this.loadStoredSettings();
    const targetId = keyId || current.keys[0]?.id;
    if (!targetId || !current.keys.some((key) => key.id === targetId)) {
      throw new Error('MCP key not found');
    }

    const now = new Date().toISOString();
    return this.saveSettings({
      ...current,
      keys: current.keys.map((key) => key.id === targetId ? { ...key, apiKey: generateApiKey(), updatedAt: now } : key),
      updatedAt: now,
    });
  }

  updateApiKey(keyId: string, name: string, groupKey: unknown): McpHttpSettings {
    const current = this.loadStoredSettings();
    if (!current.keys.some((key) => key.id === keyId)) {
      throw new Error('MCP key not found');
    }
    const normalizedName = name.trim().slice(0, 80);
    if (!normalizedName) throw new Error('name is required');
    const group = requireGroupKey(groupKey);
    const now = new Date().toISOString();
    return this.saveSettings({
      ...current,
      keys: current.keys.map((key) => key.id === keyId
        ? { ...key, name: normalizedName, groupKey: group, updatedAt: now }
        : key),
      updatedAt: now,
    });
  }

  revokeApiKey(keyId: string): McpHttpSettings {
    const current = this.loadStoredSettings();
    if (!current.keys.some((key) => key.id === keyId)) {
      throw new Error('MCP key not found');
    }

    const now = new Date().toISOString();
    const keys = current.keys.filter((key) => key.id !== keyId);
    return this.saveSettings({
      ...current,
      enabled: keys.length > 0 ? current.enabled : false,
      keys,
      updatedAt: now,
    });
  }

  authenticate(candidate: string | null): McpHttpAuthentication | null {
    if (!candidate) {
      return null;
    }

    const candidateDigest = crypto.createHash('sha256').update(candidate).digest();
    for (const key of this.loadStoredSettings().keys) {
      const expectedDigest = crypto.createHash('sha256').update(key.apiKey).digest();
      if (crypto.timingSafeEqual(expectedDigest, candidateDigest)) {
        // Every scope: the key's permission group decides its tools (see isContextToolAllowed).
        return { keyId: key.id, keyName: key.name, scopes: [...MCP_HTTP_SCOPES], keyGroup: key.groupKey };
      }
    }
    return null;
  }

  isAuthorized(candidate: string | null): boolean {
    return this.authenticate(candidate) !== null;
  }

  getSigningSecret(): string {
    return this.loadStoredSettings().signingSecret;
  }
}

export const mcpHttpSettingsService = new McpHttpSettingsService();
