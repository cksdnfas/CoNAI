import { randomInt } from 'crypto';

/** Seed inputs CoNAI rolls per run; other seed-like inputs (`seed_override`, `seed_value`) mean something else. */
export const COMFY_SEED_INPUT_NAMES: ReadonlySet<string> = new Set(['seed', 'noise_seed']);

/** `_meta` key listing seed inputs the ComfyUI editor had on "fixed"; those keep their number. */
export const COMFY_FIXED_SEEDS_META_KEY = 'conai_fixed_seeds';

/** The rule below in words, for tool descriptions and chat page guidance. */
export const COMFY_SEED_RULE = 'ComfyUI seeds (`seed`/`noise_seed`) roll a new random number every run, unless a marked field gives a value ≥ 0 for that run or the node lists it in `_meta.conai_fixed_seeds` (ComfyUI "fixed"). Empty or -1 = new seed each run.';

/** int32-safe: some nodes cap seeds at 2^31-1 and numpy-backed ones reject 2^32 and above. */
const RANDOM_SEED_LIMIT = 2 ** 31;

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export interface ComfySeedRollOptions {
  /** Marked seed fields (isComfySeedField), whatever their input is called: rolled when empty or negative. */
  seedFields?: ReadonlyArray<{ jsonPath: string; max?: number }>;
  /** Marked fields with another explicit role ('custom', ...): never rolled, even on a `seed` input. */
  excludedJsonPaths?: ReadonlySet<string>;
}

/**
 * ComfyUI rolls seeds in its own editor ("control after generate"), so a submitted prompt keeps whatever number it
 * carries and an unchanged prompt comes back from cache. Roll every literal seed per run, except ones a marked field
 * set or the ComfyUI editor had on "fixed". Negative seeds (rgthree's -1) always roll. Marked seed fields on other
 * inputs roll by the same rule within their marked max; marked fields with another role never roll.
 */
export function randomizeComfyWorkflowSeeds(workflow: Record<string, any>, pinnedJsonPaths: ReadonlySet<string>, options: ComfySeedRollOptions = {}) {
  const marked = new Map((options.seedFields ?? []).map((field) => [field.jsonPath, field.max]));
  const skip = (jsonPath: string) => marked.has(jsonPath) || options.excludedJsonPaths?.has(jsonPath) === true;
  const isFixed = (node: Record<string, any>, name: string) => {
    const fixedSeeds = node._meta?.[COMFY_FIXED_SEEDS_META_KEY];
    return Array.isArray(fixedSeeds) && fixedSeeds.includes(name);
  };
  for (const [nodeId, node] of Object.entries(workflow)) {
    if (!isRecord(node) || !isRecord(node.inputs)) continue;
    for (const name of COMFY_SEED_INPUT_NAMES) {
      const value = node.inputs[name];
      if (typeof value !== 'number' || !Number.isFinite(value) || skip(`${nodeId}.inputs.${name}`)) continue;
      const pinned = pinnedJsonPaths.has(`${nodeId}.inputs.${name}`) || isFixed(node, name);
      if (value >= 0 && pinned) continue;
      node.inputs[name] = randomInt(0, RANDOM_SEED_LIMIT);
    }
  }
  for (const [jsonPath, max] of marked) {
    if (options.excludedJsonPaths?.has(jsonPath)) continue;
    const location = /^([^.]+)\.inputs\.([^.]+)$/.exec(jsonPath);
    const node = location ? workflow[location[1]] : null;
    if (!location || !isRecord(node) || !isRecord(node.inputs)) continue;
    const value = node.inputs[location[2]];
    const empty = value === undefined || value === null || value === '';
    if (!empty && !(typeof value === 'number' && Number.isFinite(value))) continue;
    if (!empty && value >= 0 && (pinnedJsonPaths.has(jsonPath) || isFixed(node, location[2]))) continue;
    const limit = typeof max === 'number' && Number.isFinite(max) && max > 0 ? Math.min(RANDOM_SEED_LIMIT, Math.floor(max) + 1) : RANDOM_SEED_LIMIT;
    node.inputs[location[2]] = randomInt(0, limit);
  }
}
