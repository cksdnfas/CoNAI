import { type GraphWorkflowNode } from '../../types/moduleGraph'
import { getIncomingPortArtifact } from './artifacts'
import { normalizeApiKeyValueMap } from './system-api-operations'
import { compareWorkflowValues } from './system-logic-operations'
import { buildRuntimeArtifact, completeSystemNode } from './system-module-artifacts'
import { normalizeOptionalNumber, type ExecutionContext, type ParsedModuleDefinition } from './shared'

const VALUES_PREFIX = 'values.'
const TEMPLATE_PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g
const BINARY_MATH: Readonly<Record<string, (a: number, b: number) => number>> = {
  '+': (a, b) => a + b,
  '-': (a, b) => a - b,
  '*': (a, b) => a * b,
  '/': (a, b) => a / b,
  '%': (a, b) => a % b,
  min: Math.min,
  max: Math.max,
  pow: Math.pow,
}
const UNARY_MATH: Readonly<Record<string, (a: number) => number>> = { round: Math.round, floor: Math.floor, ceil: Math.ceil, abs: Math.abs }
const SWITCH_CASE_PORTS = ['case_1', 'case_2', 'case_3', 'case_4', 'case_5']
const COALESCE_PORTS = ['value_1', 'value_2', 'value_3', 'value_4']

function toText(value: unknown) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/** The node's typed value rows, then the links into `values.<name>`, which win over a row of the same name. */
function collectNamedValues(resolvedInputs: Record<string, any>, normalizeTypedValue?: (value: unknown) => unknown) {
  const values = new Map(Object.entries(normalizeApiKeyValueMap(resolvedInputs.values, normalizeTypedValue)))
  for (const [key, value] of Object.entries(resolvedInputs)) {
    const name = key.startsWith(VALUES_PREFIX) ? key.slice(VALUES_PREFIX.length).trim() : ''
    if (name) values.set(name, value)
  }
  return values
}

/** Fill each {{name}} of the template with that value; an unknown name leaves nothing. */
export function executeTextTemplateNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const values = collectNamedValues(resolvedInputs, (value) => value)
  // One pass: a value that itself holds {{name}} goes out as written.
  const text = toText(resolvedInputs.template).replace(TEMPLATE_PLACEHOLDER, (_match, name: string) => toText(values.get(name)))
  completeSystemNode(context, node, {
    text: buildRuntimeArtifact('text', text, { kind: 'system-data-operation', operationKey: 'system.text_template' }),
  })
}

/** Gather the named values into one JSON object; a dotted name (a.b) nests. */
export function executeJsonBuildNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const json: Record<string, unknown> = {}
  for (const [name, value] of collectNamedValues(resolvedInputs)) {
    const path = name.split('.').some((segment) => !segment) ? [name] : name.split('.')
    if (path.includes('__proto__')) continue
    let target = json
    for (const segment of path.slice(0, -1)) {
      const next = Object.prototype.hasOwnProperty.call(target, segment) ? target[segment] : undefined
      target = (target[segment] = next && typeof next === 'object' && !Array.isArray(next) ? next : {}) as Record<string, unknown>
    }
    target[path[path.length - 1]] = value
  }
  completeSystemNode(context, node, {
    json: buildRuntimeArtifact('json', json, { kind: 'system-data-operation', operationKey: 'system.json_build' }),
  })
}

/** Apply one operator to A (and B); a blank input is no value, never 0. */
export function executeMathNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const operator = typeof resolvedInputs.operator === 'string' ? resolvedInputs.operator : '+'
  const binary = Object.prototype.hasOwnProperty.call(BINARY_MATH, operator) ? BINARY_MATH[operator] : null
  const unary = Object.prototype.hasOwnProperty.call(UNARY_MATH, operator) ? UNARY_MATH[operator] : null
  if (!binary && !unary) throw new Error(`수학 노드에 없는 연산이야: ${operator}`)

  const a = normalizeOptionalNumber(resolvedInputs.a)
  if (a === null) throw new Error('수학 노드의 A가 숫자가 아니야')
  const b = normalizeOptionalNumber(resolvedInputs.b)
  if (binary && b === null) throw new Error('수학 노드의 B가 숫자가 아니야')
  if ((operator === '/' || operator === '%') && b === 0) throw new Error('0으로 나눌 수 없어')

  const result = binary ? binary(a, b as number) : (unary as (a: number) => number)(a)
  if (!Number.isFinite(result)) throw new Error(`수학 결과가 숫자가 아니야: ${result}`)
  completeSystemNode(context, node, {
    number: buildRuntimeArtifact('number', result, { kind: 'system-data-operation', operationKey: 'system.math', operator }),
  })
}

/** Send the value out of the first case it equals, or out of default; every other output is a branch not taken. */
export function executeLogicSwitchNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const selectedPort = SWITCH_CASE_PORTS.find((port) => {
    const caseValue = resolvedInputs[port]
    return caseValue !== undefined && caseValue !== null && caseValue !== '' && compareWorkflowValues(resolvedInputs.value, caseValue, 'equals')
  }) ?? 'default'

  for (const port of [...SWITCH_CASE_PORTS, 'default']) {
    if (port !== selectedPort) context.disabledOutputPorts?.add(`${node.id}:${port}`)
  }

  completeSystemNode(context, node, {
    // The taken case carries the incoming artifact itself, so a file keeps its path and library identity.
    [selectedPort]: getIncomingPortArtifact(context, node.id, 'value') ?? buildRuntimeArtifact('any', resolvedInputs.value, {
      kind: 'system-logic-operation',
      operationKey: 'system.logic_switch',
      selectedBranch: selectedPort,
    }),
  })
}

/** Pass on the first input that holds a value (a dead IF branch leaves its input empty). */
export function executeCoalesceNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  // Empty is what a required input calls missing: no value, null or ''.
  const port = COALESCE_PORTS.find((key) => resolvedInputs[key] !== undefined && resolvedInputs[key] !== null && resolvedInputs[key] !== '')
  completeSystemNode(context, node, {
    // The value goes on as it arrived, so a file keeps its path and library identity.
    value: (port ? getIncomingPortArtifact(context, node.id, port) : null) ?? buildRuntimeArtifact('any', port ? resolvedInputs[port] : null, {
      kind: 'system-logic-operation',
      operationKey: 'system.coalesce',
      selectedInput: port ?? null,
    }),
  })
}
