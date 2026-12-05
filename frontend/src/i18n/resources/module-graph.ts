import { createTranslationCatalog, type ScopedLocaleResources } from './types'

export const moduleGraphResources = {
  ko: {
  "module-graph.module.graph.page.you.have.unsaved.changes.continuing.may.discard": "저장하지 않은 변경사항이 있어. 이 작업을 진행하면 현재 편집 내용이 사라질 수 있어. 계속할까?",
  "module-graph.module.graph.page.workflow.settings": "워크플로 설정",
  "module-graph.module.graph.page.folder.settings": "폴더 설정",
  "module-graph.module.graph.page.create.folder": "폴더 생성",
},
  en: {
  "module-graph.module.graph.page.you.have.unsaved.changes.continuing.may.discard": "You have unsaved changes. Continuing may discard your current edits. Continue?",
  "module-graph.module.graph.page.workflow.settings": "Workflow Settings",
  "module-graph.module.graph.page.folder.settings": "Folder Settings",
  "module-graph.module.graph.page.create.folder": "Create Folder",
},
} as const satisfies ScopedLocaleResources

export const moduleGraphCatalog = createTranslationCatalog(moduleGraphResources)
