import { isDeepStrictEqual } from 'node:util'
import { type GraphWorkflowNode } from '../../types/moduleGraph'
import { getIncomingPortArtifact } from './artifacts'
import { buildRuntimeArtifact, completeSystemNode } from './system-module-artifacts'
import {
  GraphWorkflowStoppedError,
  normalizeOptionalNumber,
  type ExecutionContext,
  type ParsedModuleDefinition,
} from './shared'

type CompareOperator = 'equals' | 'not_equals' | 'greater_than' | 'greater_than_or_equal' | 'less_than' | 'less_than_or_equal'
type TextMatchMode = 'contains' | 'not_contains' | 'starts_with' | 'ends_with' | 'regex'
type ValuePresenceMode = 'exists' | 'empty' | 'not_empty'
type BranchConditionMode = ValuePresenceMode | CompareOperator | TextMatchMode | 'type_is'
type BranchExpectedType = 'string' | 'number' | 'boolean' | 'array' | 'object' | 'null'

/** Normalize a workflow value into a boolean for logic operations. */
function normalizeBooleanValue(value: unknown, label: string) {
  if (typeof value === 'boolean') {
    return value
  }

  if (typeof value === 'number') {
    if (value === 1) return true
    if (value === 0) return false
  }

  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false
  }

  throw new Error(`${label} 입력은 불리언 값이어야 해`)
}

/** Normalize one workflow value into text without losing primitive values. */
function normalizeTextValue(value: unknown) {
  if (typeof value === 'string') {
    return value
  }

  if (value === undefined || value === null) {
    return ''
  }

  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }

  try {
    const jsonText = JSON.stringify(value)
    if (typeof jsonText === 'string') {
      return jsonText
    }
  } catch {
    // Fall back to string coercion below.
  }

  return String(value)
}

/** Decide whether a workflow value exists at all. */
function hasAnyWorkflowValue(value: unknown) {
  return value !== undefined && value !== null
}

/** Decide whether a workflow value should count as present. */
function hasWorkflowValue(value: unknown) {
  if (!hasAnyWorkflowValue(value)) {
    return false
  }

  if (typeof value === 'string') {
    return value.trim().length > 0
  }

  if (Array.isArray(value)) {
    return value.length > 0
  }

  if (typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>).length > 0
  }

  return true
}

/** Check one workflow value against a requested runtime type. */
function isWorkflowValueType(value: unknown, expectedType: BranchExpectedType) {
  if (expectedType === 'array') {
    return Array.isArray(value)
  }

  if (expectedType === 'null') {
    return value === null
  }

  if (expectedType === 'object') {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
  }

  if (expectedType === 'number') {
    return typeof value === 'number' && Number.isFinite(value)
  }

  return typeof value === expectedType
}

/** Evaluate the built-in IF branch condition. */
function evaluateBranchCondition(value: unknown, compareValue: unknown, mode: BranchConditionMode, expectedType: BranchExpectedType) {
  if (mode === 'exists') {
    return hasAnyWorkflowValue(value)
  }

  if (mode === 'empty') {
    return !hasWorkflowValue(value)
  }

  if (mode === 'not_empty') {
    return hasWorkflowValue(value)
  }

  if (mode === 'type_is') {
    return isWorkflowValueType(value, expectedType)
  }

  if (['equals', 'not_equals', 'greater_than', 'greater_than_or_equal', 'less_than', 'less_than_or_equal'].includes(mode)) {
    return compareWorkflowValues(value, compareValue, mode as CompareOperator)
  }

  return matchTextValue(normalizeTextValue(value), normalizeTextValue(compareValue), mode as TextMatchMode)
}

/** Build one boolean artifact for logic nodes. */
function completeBooleanLogicNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  operationKey: string,
  value: boolean,
) {
  const nodeArtifacts = {
    result: buildRuntimeArtifact('boolean', value, {
      kind: 'system-logic-operation',
      operationKey,
    }),
  }

  completeSystemNode(context, node, nodeArtifacts)
}

/** Execute a boolean AND operation. */
export function executeLogicAndNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const left = normalizeBooleanValue(resolvedInputs.left, 'AND A')
  const right = normalizeBooleanValue(resolvedInputs.right, 'AND B')
  completeBooleanLogicNode(context, node, moduleDefinition, 'system.logic_and', left && right)
}

/** Execute a boolean OR operation. */
export function executeLogicOrNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const left = normalizeBooleanValue(resolvedInputs.left, 'OR A')
  const right = normalizeBooleanValue(resolvedInputs.right, 'OR B')
  completeBooleanLogicNode(context, node, moduleDefinition, 'system.logic_or', left || right)
}

/** Execute a boolean NOT operation. */
export function executeLogicNotNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const value = normalizeBooleanValue(resolvedInputs.value, 'NOT 값')
  completeBooleanLogicNode(context, node, moduleDefinition, 'system.logic_not', !value)
}

/** Compare two workflow values with the configured operator. */
export function compareWorkflowValues(leftValue: unknown, rightValue: unknown, operator: CompareOperator) {
  const leftNumber = normalizeOptionalNumber(leftValue)
  const rightNumber = normalizeOptionalNumber(rightValue)

  if (operator === 'equals' || operator === 'not_equals') {
    // Numeric text from the UI equals the number; objects match whatever their key order.
    const equal = leftNumber !== null && rightNumber !== null ? leftNumber === rightNumber : isDeepStrictEqual(leftValue, rightValue)
    return operator === 'equals' ? equal : !equal
  }

  // Two numbers order as numbers, two non-numeric texts as text (ISO dates, names); anything else (empty, boolean, mixed) never matches.
  const bothText = typeof leftValue === 'string' && typeof rightValue === 'string' && leftNumber === null && rightNumber === null
    && leftValue.trim() !== '' && rightValue.trim() !== ''
  if ((leftNumber === null || rightNumber === null) && !bothText) {
    return false
  }
  const order = leftNumber !== null && rightNumber !== null
    ? leftNumber - rightNumber
    : (leftValue as string) < (rightValue as string) ? -1 : (leftValue as string) > (rightValue as string) ? 1 : 0

  if (operator === 'greater_than') {
    return order > 0
  }

  if (operator === 'greater_than_or_equal') {
    return order >= 0
  }

  if (operator === 'less_than') {
    return order < 0
  }

  return order <= 0
}

/** Execute a generic comparison operation. */
export function executeLogicCompareNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const operator = typeof resolvedInputs.operator === 'string' ? resolvedInputs.operator : 'equals'
  const normalizedOperator: CompareOperator = [
    'equals',
    'not_equals',
    'greater_than',
    'greater_than_or_equal',
    'less_than',
    'less_than_or_equal',
  ].includes(operator) ? operator as CompareOperator : 'equals'

  completeBooleanLogicNode(
    context,
    node,
    moduleDefinition,
    'system.logic_compare',
    compareWorkflowValues(resolvedInputs.left, resolvedInputs.right, normalizedOperator),
  )
}

/** Match text using simple string modes or a regular expression. */
function matchTextValue(text: string, query: string, mode: TextMatchMode) {
  if (mode === 'not_contains') {
    return !text.includes(query)
  }

  if (mode === 'starts_with') {
    return text.startsWith(query)
  }

  if (mode === 'ends_with') {
    return text.endsWith(query)
  }

  if (mode === 'regex') {
    try {
      return new RegExp(query).test(text)
    } catch (error) {
      const message = error instanceof Error ? error.message : '알 수 없는 정규식 오류'
      throw new Error(`텍스트 매치 노드 정규식 설정이 올바르지 않아: ${message}`)
    }
  }

  return text.includes(query)
}

/** Execute a text matching operation. */
export function executeLogicTextMatchNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const mode = typeof resolvedInputs.mode === 'string' ? resolvedInputs.mode : 'contains'
  const normalizedMode: TextMatchMode = ['contains', 'not_contains', 'starts_with', 'ends_with', 'regex'].includes(mode)
    ? mode as TextMatchMode
    : 'contains'

  completeBooleanLogicNode(
    context,
    node,
    moduleDefinition,
    'system.logic_text_match',
    matchTextValue(normalizeTextValue(resolvedInputs.text), normalizeTextValue(resolvedInputs.query), normalizedMode),
  )
}

/** Execute a value presence check. */
export function executeLogicValuePresenceNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const mode = typeof resolvedInputs.mode === 'string' ? resolvedInputs.mode : 'exists'
  const normalizedMode: ValuePresenceMode = ['exists', 'empty', 'not_empty'].includes(mode) ? mode as ValuePresenceMode : 'exists'
  const result = normalizedMode === 'exists'
    ? hasAnyWorkflowValue(resolvedInputs.value)
    : normalizedMode === 'empty' ? !hasWorkflowValue(resolvedInputs.value) : hasWorkflowValue(resolvedInputs.value)

  completeBooleanLogicNode(context, node, moduleDefinition, 'system.logic_value_presence', result)
}

/** Select one of two upstream values based on a boolean condition. */
export function executeLogicConditionSelectNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const condition = normalizeBooleanValue(resolvedInputs.condition, '조건 선택 조건')
  const selectedPort = condition ? 'true_value' : 'false_value'
  const nodeArtifacts = {
    // The selected artifact goes on as it is, so a file keeps its path and library identity.
    value: getIncomingPortArtifact(context, node.id, selectedPort) ?? buildRuntimeArtifact('any', resolvedInputs[selectedPort], {
      kind: 'system-logic-operation',
      operationKey: 'system.logic_condition_select',
      selectedBranch: condition ? 'true' : 'false',
    }),
  }

  completeSystemNode(context, node, nodeArtifacts)
}

/** Branch workflow data by testing one input value and forwarding that same value through the selected path. */
export function executeLogicIfBranchNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const mode = typeof resolvedInputs.mode === 'string' ? resolvedInputs.mode : 'not_empty'
  const normalizedMode: BranchConditionMode = [
    'exists',
    'empty',
    'not_empty',
    'equals',
    'not_equals',
    'greater_than',
    'greater_than_or_equal',
    'less_than',
    'less_than_or_equal',
    'contains',
    'not_contains',
    'starts_with',
    'ends_with',
    'regex',
    'type_is',
  ].includes(mode) ? mode as BranchConditionMode : 'not_empty'
  const expectedType = typeof resolvedInputs.expected_type === 'string' ? resolvedInputs.expected_type : 'string'
  const normalizedExpectedType: BranchExpectedType = ['string', 'number', 'boolean', 'array', 'object', 'null'].includes(expectedType)
    ? expectedType as BranchExpectedType
    : 'string'
  const result = evaluateBranchCondition(
    resolvedInputs.value,
    resolvedInputs.compare_value,
    normalizedMode,
    normalizedExpectedType,
  )
  const selectedPort = result ? 'true_value' : 'false_value'
  const inactivePort = result ? 'false_value' : 'true_value'

  context.disabledOutputPorts?.add(`${node.id}:${inactivePort}`)

  const nodeArtifacts = {
    // The taken path carries the incoming artifact itself, so a file keeps its path and library identity.
    [selectedPort]: getIncomingPortArtifact(context, node.id, 'value') ?? buildRuntimeArtifact('any', resolvedInputs.value, {
      kind: 'system-logic-operation',
      operationKey: 'system.logic_if_branch',
      selectedBranch: result ? 'true' : 'false',
      mode: normalizedMode,
    }),
    result: buildRuntimeArtifact('boolean', result, {
      kind: 'system-logic-operation',
      operationKey: 'system.logic_if_branch',
      selectedBranch: result ? 'true' : 'false',
      mode: normalizedMode,
    }),
  }

  completeSystemNode(context, node, nodeArtifacts)
}

/** Stop workflow execution when any trigger value reaches this node. */
export function executeWorkflowStopNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const reason = normalizeTextValue(resolvedInputs.reason).trim()

  throw new GraphWorkflowStoppedError(reason || undefined)
}
