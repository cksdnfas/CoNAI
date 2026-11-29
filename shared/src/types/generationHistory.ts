/** Services that can create generation-history rows and queue jobs (backend and frontend both read this one). */
export const SERVICE_TYPES = ['comfyui', 'novelai', 'codex', 'image_api'] as const;
export type ServiceType = typeof SERVICE_TYPES[number];

/** Persisted generation-history lifecycle states. */
export type GenerationStatus = 'pending' | 'processing' | 'completed' | 'failed';
