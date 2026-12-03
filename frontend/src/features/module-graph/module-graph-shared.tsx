// Barrel for module-graph helpers. Implementations live in the concern-specific modules below;
// keep importing from here so call sites stay stable.
export { normalizeOptionalString, parsePositiveIntegerish } from '@/lib/primitive-normalizers'
export {
  getModuleBaseDisplayName,
  getModuleColor,
  getModuleNodeDisplayLabel,
  getModuleNodeDisplayLabelFromData,
  getModuleOperationKey,
  getPortTypeColor,
  hasCustomModuleNodeLabel,
  isFinalResultModule,
  normalizeModulePortDescription,
} from './module-graph-module-helpers'
export type {
  ModuleGraphClipboardEdge,
  ModuleGraphClipboardNode,
  ModuleGraphClipboardPayload,
  ModuleGraphEdge,
  ModuleGraphExecutionStatus,
  ModuleGraphNode,
  ModuleGraphNodeData,
} from './module-graph-types'
export {
  ADVANCED_OUTPUT_PORTS_ENABLED_KEY,
  getVisibleModuleOutputPorts,
  hasAdvancedModuleOutputPorts,
  isAdvancedOutputPortsEnabled,
} from './module-graph-output-ports'
export {
  buildHandleId,
  buildModuleEdgePresentation,
  findNodePort,
  getModulePortCompatibility,
  parseHandleId,
} from './module-graph-ports'
export {
  buildModuleGraphClipboardPayload,
  cloneModuleGraphValue,
  createModuleGraphEdgeId,
  createModuleGraphNodeId,
  parseModuleGraphClipboardPayload,
  serializeModuleGraphClipboardPayload,
} from './module-graph-clipboard'
export {
  formatDateTime,
  getGraphExecutionStatusLabel,
  getGraphWorkflowScheduleStatusLabel,
  getGraphWorkflowStopReasonLabel,
} from './module-graph-status-labels'
export {
  buildAutoLayoutedNodes,
  buildFlowFromGraphRecord,
  buildGraphEditorSnapshot,
  buildGraphPayload,
} from './module-graph-flow'
