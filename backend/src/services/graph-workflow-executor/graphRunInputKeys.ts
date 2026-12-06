import type { GraphWorkflowExposedInput } from '../../types/moduleGraph'

/**
 * How run values name a workflow's exposed inputs. An input's key is its `id`: older workflows use
 * `node_id:port_key`, and a maker may fix a custom key instead. A custom key has no ':', so it never collides with a
 * `node_id:port_key`, which stays accepted as an alias of the input it names. Kept free of service imports: the executor's
 * shared helpers use it too. Re-exported by graphRunRules.
 */

/** A run value the runner may not put in (403), or one that names its input wrongly (400). */
export class GraphRunInputError extends Error {
  constructor(message: string, readonly status = 403) {
    super(message)
    this.name = 'GraphRunInputError'
  }
}

const CUSTOM_INPUT_KEY = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

export function legacyGraphInputKey(input: Pick<GraphWorkflowExposedInput, 'node_id' | 'port_key'>) {
  return `${input.node_id}:${input.port_key}`
}

/** Whether saved input keys (a chat preset's) name this input, by its key or its `node_id:port_key`. */
export function graphInputKeyIn(keys: readonly string[], input: GraphWorkflowExposedInput) {
  return keys.includes(input.id) || keys.includes(legacyGraphInputKey(input))
}

/**
 * Supplied run values keyed by input id; a value given by `node_id:port_key` moves to its input's key, and naming one
 * input both ways is refused. Unknown keys are kept for the caller's own checks. Apply before any check reads the values.
 */
export function normalizeGraphRunInputValues<T extends Record<string, unknown> | null | undefined>(exposedInputs: GraphWorkflowExposedInput[], supplied: T): T {
  if (!supplied) return supplied
  const ids = new Set(exposedInputs.map((input) => input.id))
  const byLegacyKey = new Map(exposedInputs.map((input) => [legacyGraphInputKey(input), input]))
  const normalized: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(supplied)) {
    const input = ids.has(key) ? undefined : byLegacyKey.get(key)
    if (!input) {
      normalized[key] = value
      continue
    }
    if (Object.prototype.hasOwnProperty.call(supplied, input.id)) {
      throw new GraphRunInputError(`같은 입력에 값을 두 번 넣었어: ${input.id}와 ${key}. 하나만 보내줘.`, 400)
    }
    normalized[input.id] = value
  }
  return normalized as T
}

/** Refuse saving exposed inputs whose keys repeat, collide with another input's `node_id:port_key`, or are malformed. */
export function validateGraphExposedInputIds(exposedInputs: GraphWorkflowExposedInput[]) {
  const ids = new Set<string>()
  const byLegacyKey = new Map<string, GraphWorkflowExposedInput>()
  for (const input of exposedInputs) {
    const legacyKey = legacyGraphInputKey(input)
    if (byLegacyKey.has(legacyKey)) throw new GraphRunInputError(`같은 포트를 실행 입력으로 두 번 내보냈어: ${legacyKey}`, 400)
    byLegacyKey.set(legacyKey, input)
  }
  for (const input of exposedInputs) {
    if (typeof input.id !== 'string' || !input.id) throw new GraphRunInputError('실행 입력 키가 비어 있어.', 400)
    if (ids.has(input.id)) throw new GraphRunInputError(`실행 입력 키가 겹쳐: ${input.id}`, 400)
    ids.add(input.id)
    const owner = byLegacyKey.get(input.id)
    if (owner && owner !== input) throw new GraphRunInputError(`실행 입력 키 ${input.id}가 다른 입력의 노드:포트와 겹쳐.`, 400)
    if (input.id !== legacyGraphInputKey(input) && !CUSTOM_INPUT_KEY.test(input.id)) {
      throw new GraphRunInputError(`실행 입력 키 ${input.id}는 쓸 수 없어. 영문·숫자로 시작하고 영문·숫자·. _ -만 128자까지 돼(: 불가).`, 400)
    }
  }
}
