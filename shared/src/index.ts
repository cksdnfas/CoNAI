/**
 * ComfyUI Image Manager - Shared Package
 * Shared types, utilities, and constants for backend and frontend
 */

// Export all types
export * from './types/index';

// Export all utilities
export * from './utils/index';

// Export all constants
export * from './constants/index';

export { PERMISSION_CATALOG, PERMISSION_KEYS, ADMIN_PAGE_PERMISSION, ATTACH_PERMISSION, LIBRARY_PERMISSION, IMAGE_DETAIL_PAGE_PERMISSION, METADATA_EDITOR_PAGE_PERMISSION, CONTENT_PERMISSIONS, resolvePermissionKeys, hasContentRight, scopeRequirement, type PermissionKey, type PermissionSection, type ContentRight } from './constants/permissions';

// Version info
export const VERSION = '26.11.22';

export * from './utils/minimaxDirectorResolution';
export * from './utils/minimaxDirectorPrompt';
export * from './types/minimaxRefMod';
export * from './types/refmodEntry';
// Named on its own as well (see TOPIC_EVALUATION_LIMITS).
export { REFMOD_ENTRY_FILE_REF_KIND, REFMOD_ENTRY_LIMITS } from './types/refmodEntry';
export * from './types/snapRefSimple';
export * from './types/fileStore';
export * from './types/workspace';
export * from './types/posts';
export * from './types/contentEvaluation';
// Named on its own as well: under tsx, an ESM file importing this CommonJS index does not see the name through `export *`.
export { TOPIC_EVALUATION_LIMITS } from './types/contentEvaluation';
export * from './types/chatAssets'
export * from './types/characterLibrary'
export * from './types/artStyle'
// Named on its own as well (see TOPIC_EVALUATION_LIMITS).
export { ART_STYLE_LIMITS } from './types/artStyle'
export * from './types/chatProfileFolders'
export * from './utils/folderHierarchy'
export * from './utils/graphPublish'
export * from './utils/graphNodeMeta'
export * from './utils/graphValidation'
export * from './utils/chatPortrait'
export * from './constants/pageSettings'
export * from './constants/chatLimits'
export * from './types/agentCli'
export * from './utils/spriteSampling'
export * from './types/plugin'
export * from './types/pluginAuthoring'
export * from './types/loreTranslation'
export * from './utils/pluginNativeApi'
export * from './constants/generationLayout';
export * from './utils/wallpaperSchedule';
export * from './constants/naiPromptPresets';
export * from './constants/naiModels';
export * from './constants/imageApi';
export * from './utils/naiEnhance';
export * from './types/workflowFieldRole';
// Named on its own as well (see TOPIC_EVALUATION_LIMITS).
export {
  WORKFLOW_FIELD_ROLES, WORKFLOW_FIELD_ROLE_TYPES, UNIQUE_WORKFLOW_FIELD_ROLES, AUDIO_ORDER_FIELD_TYPES,
  isWorkflowFieldRole, workflowFieldRolesForType, isAudioOrderFieldType, normalizeLegacyWorkflowFieldRole,
  normalizeLegacyWorkflowFieldRoles, validateWorkflowFieldRoles, isComfySeedField,
} from './types/workflowFieldRole';
