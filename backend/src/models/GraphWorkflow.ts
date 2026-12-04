import { isDeepStrictEqual } from 'node:util'
import { getUserSettingsDb } from '../database/userSettingsDb'
import {
  GraphWorkflowRecord,
  GraphWorkflowCreateData,
  GraphWorkflowNameRecord,
  GraphWorkflowPublicPage,
  GraphWorkflowSummaryRecord,
  GraphWorkflowUpdateData,
  GraphWorkflowVersionSummaryRecord,
} from '../types/moduleGraph'
import { buildUpdateQuery, filterDefined, sqlLiteral } from '../utils/dynamicUpdate'
import { parseJsonOr } from '../utils/json'

const MAX_VERSION_SNAPSHOTS_PER_WORKFLOW = 50

/**
 * Summary projection columns for saved workflow lists (WF-1).
 *
 * `graph_json` 은 절대 선택하지 않는다. 노드/엣지 개수는 SQLite JSON1 이 C 레벨에서 세므로
 * 요청 경로에서 멀티 MB JSON.parse 가 발생하지 않는다. 손상된 행이 라우트를 500 으로 떨어뜨리지
 * 않도록 `json_valid` 로 감싼다.
 */
const GRAPH_WORKFLOW_SUMMARY_COLUMNS = `
      id,
      name,
      description,
      folder_id,
      version,
      is_active,
      created_date,
      updated_date,
      CASE WHEN json_valid(graph_json) THEN COALESCE(json_array_length(graph_json, '$.nodes'), 0) ELSE 0 END AS node_count,
      CASE WHEN json_valid(graph_json) THEN COALESCE(json_array_length(graph_json, '$.edges'), 0) ELSE 0 END AS edge_count`

/** Version snapshot summary columns computed in SQL instead of double `JSON.parse` per row (WF-5). */
const GRAPH_WORKFLOW_VERSION_SUMMARY_COLUMNS = `
      id,
      workflow_id,
      version,
      changelog,
      created_date,
      CASE WHEN json_valid(graph_json) THEN COALESCE(json_array_length(graph_json, '$.nodes'), 0) ELSE 0 END AS node_count,
      CASE WHEN json_valid(graph_json) THEN COALESCE(json_array_length(graph_json, '$.edges'), 0) ELSE 0 END AS edge_count,
      CASE WHEN json_valid(graph_json) THEN COALESCE(json_array_length(graph_json, '$.metadata.exposed_inputs'), 0) ELSE 0 END AS exposed_input_count`

/**
 * Module ids that mark an explicit final-result node.
 * 프론트 `isFinalResultModule` (engine_type='system' + operation_key='system.final_result') 과 같은 의미다.
 */
const FINAL_RESULT_MODULE_ID_SUBQUERY = `
      SELECT id FROM module_definitions
      WHERE engine_type = 'system'
        AND (
          (json_valid(internal_fixed_values) AND json_extract(internal_fixed_values, '$.operation_key') = 'system.final_result')
          OR (
            (internal_fixed_values IS NULL OR NOT json_valid(internal_fixed_values) OR json_extract(internal_fixed_values, '$.operation_key') IS NULL)
            AND json_valid(template_defaults)
            AND json_extract(template_defaults, '$.operation_key') = 'system.final_result'
          )
        )`

type GraphWorkflowVersionSummaryRow = {
  id: number
  workflow_id: number
  version: number
  changelog: string | null
  created_date: string
  node_count: number
  edge_count: number
  exposed_input_count: number
}

// 그래프에서 파생된 캐시(예: 예약 실행 레인)가 저장 편집을 놓치지 않도록 쓰기마다 올리는 리비전 값.
let graphWorkflowRevision = 0

/** Revision counter that changes whenever a stored graph workflow row is written. */
export function getGraphWorkflowRevision() {
  return graphWorkflowRevision
}

/** The stored columns of a public page; an unpublished workflow keeps none of them. */
function publicPageColumns(page: GraphWorkflowPublicPage) {
  return {
    is_public_page: page.is_public_page ? 1 : 0,
    public_slug: page.is_public_page ? page.public_slug : null,
    public_queue_max_count: page.is_public_page ? page.public_queue_max_count : null,
    public_queue_role_limits: page.is_public_page && page.public_queue_role_limits ? JSON.stringify(page.public_queue_role_limits) : null,
  }
}

function stringifyGraph(value: unknown) {
  return JSON.stringify(value ?? { nodes: [], edges: [] })
}

/**
 * Turn one SQL-computed snapshot row into the response summary.
 * 카운트는 이미 SQL 이 계산했으므로 여기서는 이전 스냅샷과의 델타만 뺀다(WF-5).
 */
function summarizeVersionRow(
  row: GraphWorkflowVersionSummaryRow,
  previousRow?: GraphWorkflowVersionSummaryRow,
): GraphWorkflowVersionSummaryRecord {
  const nodeCount = row.node_count
  const edgeCount = row.edge_count
  const exposedInputCount = row.exposed_input_count
  const previousNodeCount = previousRow?.node_count ?? 0
  const previousEdgeCount = previousRow?.edge_count ?? 0
  const previousExposedInputCount = previousRow?.exposed_input_count ?? 0
  const previousRecord = previousRow

  return {
    id: row.id,
    workflow_id: row.workflow_id,
    version: row.version,
    changelog: row.changelog,
    created_date: row.created_date,
    node_count: nodeCount,
    edge_count: edgeCount,
    exposed_input_count: exposedInputCount,
    previous_version: previousRecord?.version ?? null,
    node_delta: previousRecord ? nodeCount - previousNodeCount : 0,
    edge_delta: previousRecord ? edgeCount - previousEdgeCount : 0,
    exposed_input_delta: previousRecord ? exposedInputCount - previousExposedInputCount : 0,
  }
}

export class GraphWorkflowModel {
  /** List workflows that belong to any folder within the provided folder id set. */
  static findByFolderIds(folderIds: number[], activeOnly = false): GraphWorkflowRecord[] {
    if (folderIds.length === 0) {
      return []
    }

    const db = getUserSettingsDb()
    const placeholders = folderIds.map(() => '?').join(', ')
    const params: Array<number> = [...folderIds]
    let query = `SELECT * FROM graph_workflows WHERE folder_id IN (${placeholders})`
    if (activeOnly) {
      query += ' AND is_active = 1'
    }
    query += ' ORDER BY updated_date DESC, id DESC'

    return db.prepare(query).all(...params) as GraphWorkflowRecord[]
  }

  static create(workflowData: GraphWorkflowCreateData): number {
    const db = getUserSettingsDb()
    const graphJson = stringifyGraph(workflowData.graph)
    const version = workflowData.version ?? 1
    const workflowId = db.transaction(() => {
      const page = publicPageColumns(workflowData.public_page ?? { is_public_page: false, public_slug: null, public_queue_max_count: null, public_queue_role_limits: null })
      const info = db.prepare(`INSERT INTO graph_workflows (name, description, graph_json, folder_id, version, is_active, saved_by_account_id,
          is_public_page, public_slug, public_queue_max_count, public_queue_role_limits)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(workflowData.name, workflowData.description || null, graphJson,
        workflowData.folder_id ?? null, version, workflowData.is_active === undefined || workflowData.is_active ? 1 : 0, workflowData.saved_by_account_id ?? null,
        page.is_public_page, page.public_slug, page.public_queue_max_count, page.public_queue_role_limits)
      const id = Number(info.lastInsertRowid)
      this.storeVersionSnapshot(id, version, graphJson, 'Initial version')
      return id
    })()
    graphWorkflowRevision += 1
    return workflowId
  }

  static findById(id: number): GraphWorkflowRecord | null {
    const db = getUserSettingsDb()
    const row = db.prepare('SELECT * FROM graph_workflows WHERE id = ?').get(id) as GraphWorkflowRecord | undefined
    return row || null
  }

  static findPublicBySlug(publicSlug: string): GraphWorkflowRecord | null {
    return getUserSettingsDb().prepare('SELECT * FROM graph_workflows WHERE public_slug = ? AND is_public_page = 1 AND is_active = 1').get(publicSlug) as GraphWorkflowRecord | undefined ?? null
  }

  static findAllPublic(): GraphWorkflowRecord[] {
    return getUserSettingsDb().prepare('SELECT * FROM graph_workflows WHERE is_public_page = 1 AND is_active = 1 ORDER BY name COLLATE NOCASE ASC').all() as GraphWorkflowRecord[]
  }

  static existsByPublicSlug(publicSlug: string, excludeId?: number): boolean {
    return getUserSettingsDb().prepare('SELECT 1 FROM graph_workflows WHERE public_slug = ? AND id != ?').get(publicSlug, excludeId ?? -1) !== undefined
  }

  static findAll(activeOnly = false): GraphWorkflowRecord[] {
    const db = getUserSettingsDb()
    let query = 'SELECT * FROM graph_workflows'
    if (activeOnly) {
      query += ' WHERE is_active = 1'
    }
    query += ' ORDER BY updated_date DESC, id DESC'

    return db.prepare(query).all() as GraphWorkflowRecord[]
  }

  static findVersionSummaries(workflowId: number, limit = 12): GraphWorkflowVersionSummaryRecord[] {
    const db = getUserSettingsDb()
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 50))
    const records = db.prepare(`
      SELECT ${GRAPH_WORKFLOW_VERSION_SUMMARY_COLUMNS}
      FROM graph_workflow_versions
      WHERE workflow_id = ?
      ORDER BY version DESC, id DESC
      LIMIT ?
    `).all(workflowId, safeLimit + 1) as GraphWorkflowVersionSummaryRow[]

    return records
      .slice(0, safeLimit)
      .map((record, index) => summarizeVersionRow(record, records[index + 1]))
  }

  /**
   * List saved workflows as list summaries (no graph document).
   * WF-1 수용 기준 ①: 44개 기준 목록 응답 < 50KB.
   */
  static findAllSummaries(activeOnly = false): GraphWorkflowSummaryRecord[] {
    const db = getUserSettingsDb()
    let query = `SELECT ${GRAPH_WORKFLOW_SUMMARY_COLUMNS} FROM graph_workflows`
    if (activeOnly) {
      query += ' WHERE is_active = 1'
    }
    query += ' ORDER BY updated_date DESC, id DESC'

    const rows = db.prepare(query).all() as GraphWorkflowSummaryRecord[]
    return this.withFinalResultNodeCounts(rows)
  }

  /** List folder-scoped saved workflows as list summaries (no graph document). */
  static findSummariesByFolderIds(folderIds: number[], activeOnly = false): GraphWorkflowSummaryRecord[] {
    if (folderIds.length === 0) {
      return []
    }

    const db = getUserSettingsDb()
    const placeholders = folderIds.map(() => '?').join(', ')
    let query = `SELECT ${GRAPH_WORKFLOW_SUMMARY_COLUMNS} FROM graph_workflows WHERE folder_id IN (${placeholders})`
    if (activeOnly) {
      query += ' AND is_active = 1'
    }
    query += ' ORDER BY updated_date DESC, id DESC'

    const rows = db.prepare(query).all(...folderIds) as GraphWorkflowSummaryRecord[]
    return this.withFinalResultNodeCounts(rows)
  }

  /** List `{ id, name }` entries only, for reservation/header label maps (WF-2). */
  static findNameEntries(activeOnly = false, folderIds?: number[]): GraphWorkflowNameRecord[] {
    if (folderIds?.length === 0) return []
    const db = getUserSettingsDb()
    let query = 'SELECT id, name FROM graph_workflows'
    const filters: string[] = []
    if (activeOnly) filters.push('is_active = 1')
    if (folderIds) filters.push('folder_id IN (SELECT value FROM json_each(?))')
    if (filters.length) query += ` WHERE ${filters.join(' AND ')}`
    query += ' ORDER BY updated_date DESC, id DESC'

    return db.prepare(query).all(...(folderIds ? [JSON.stringify(folderIds)] : [])) as GraphWorkflowNameRecord[]
  }

  /**
   * Count explicit final-result nodes per workflow without leaving SQLite.
   * `json_each` 는 C 레벨 파서라 40여 개 그래프 전체를 훑어도 1ms 미만이다.
   */
  static countFinalResultNodesByWorkflowIds(workflowIds: number[]): Map<number, number> {
    const counts = new Map<number, number>()
    if (workflowIds.length === 0) {
      return counts
    }

    const db = getUserSettingsDb()
    const placeholders = workflowIds.map(() => '?').join(', ')
    const rows = db.prepare(`
      SELECT w.id AS workflow_id, COUNT(*) AS final_result_node_count
      FROM graph_workflows w, json_each(CASE WHEN json_valid(w.graph_json) THEN w.graph_json ELSE '{}' END, '$.nodes') node
      WHERE w.id IN (${placeholders})
        AND CAST(json_extract(node.value, '$.module_id') AS INTEGER) IN (${FINAL_RESULT_MODULE_ID_SUBQUERY})
      GROUP BY w.id
    `).all(...workflowIds) as Array<{ workflow_id: number; final_result_node_count: number }>

    for (const row of rows) {
      counts.set(row.workflow_id, row.final_result_node_count)
    }

    return counts
  }

  private static withFinalResultNodeCounts(rows: GraphWorkflowSummaryRecord[]): GraphWorkflowSummaryRecord[] {
    const counts = this.countFinalResultNodesByWorkflowIds(rows.map((row) => row.id))
    return rows.map((row) => ({ ...row, final_result_node_count: counts.get(row.id) ?? 0 }))
  }

  static update(id: number, workflowData: GraphWorkflowUpdateData, expectedRevision?: number): { updated: boolean; versionChanged: boolean; conflict: boolean; revision?: number; missing?: boolean } {
    const db = getUserSettingsDb()
    const incomingGraphJson = workflowData.graph !== undefined ? stringifyGraph(workflowData.graph) : undefined
    return db.transaction(() => {
      const current = db.prepare(`SELECT revision, version, name, description, folder_id, is_active, saved_by_account_id, is_public_page, public_slug, public_queue_max_count, public_queue_role_limits${incomingGraphJson === undefined ? '' : ', graph_json'} FROM graph_workflows WHERE id = ?`)
        .get(id) as Pick<GraphWorkflowRecord, 'revision' | 'version' | 'name' | 'description' | 'folder_id' | 'is_active' | 'saved_by_account_id' | keyof GraphWorkflowPublicPage> & { graph_json?: string } | undefined
      if (!current) {
        return { updated: false, versionChanged: false, conflict: false, missing: true }
      }
      if (expectedRevision !== undefined && expectedRevision !== current.revision) {
        return { updated: false, versionChanged: false, conflict: true }
      }

      // An identical graph must not invalidate partial runs or pause schedules for review.
      const graphChanged = incomingGraphJson !== undefined && incomingGraphJson !== current.graph_json
        && !isDeepStrictEqual(JSON.parse(incomingGraphJson), parseJsonOr<unknown>(current.graph_json, null))
      const minimum = current.version + (graphChanged ? 1 : 0)
      const nextVersion = Math.max(workflowData.version ?? minimum, minimum)
      const page = workflowData.public_page && publicPageColumns(workflowData.public_page)
      const pageChanges = page && Object.fromEntries(Object.entries(page).filter(([key, value]) => value !== current[key as keyof typeof page]))
      const updates = filterDefined({
        ...pageChanges,
        name: current.name !== workflowData.name ? workflowData.name : undefined,
        description: current.description !== workflowData.description ? workflowData.description : undefined,
        folder_id: current.folder_id !== workflowData.folder_id ? workflowData.folder_id : undefined,
        is_active: workflowData.is_active !== undefined && Boolean(current.is_active) !== Boolean(workflowData.is_active) ? Number(Boolean(workflowData.is_active)) : undefined,
        version: nextVersion !== current.version ? nextVersion : undefined,
        graph_json: graphChanged ? incomingGraphJson : undefined,
        saved_by_account_id: incomingGraphJson !== undefined && workflowData.saved_by_account_id !== undefined
          && workflowData.saved_by_account_id !== (current.saved_by_account_id ?? null) ? workflowData.saved_by_account_id : undefined,
      })
      if (Object.keys(updates).length === 0) {
        return { updated: false, versionChanged: false, conflict: false, revision: current.revision }
      }

      const finalUpdates = { ...updates, updated_date: sqlLiteral('CURRENT_TIMESTAMP') }
      const { sql, values } = buildUpdateQuery('graph_workflows', finalUpdates, { id, revision: current.revision })
      const updated = db.prepare(sql).run(...values).changes > 0
      if (updated) {
        if (graphChanged) this.storeVersionSnapshot(id, nextVersion, incomingGraphJson, 'Workflow updated')
        graphWorkflowRevision++
      }
      return {
        updated,
        versionChanged: updated && nextVersion !== current.version,
        conflict: !updated,
        revision: updated ? current.revision + 1 : undefined,
      }
    }).immediate()
  }

  static delete(id: number): boolean {
    const db = getUserSettingsDb()
    const info = db.prepare('DELETE FROM graph_workflows WHERE id = ?').run(id)
    const deleted = info.changes > 0
    if (deleted) {
      graphWorkflowRevision += 1
    }
    return deleted
  }

  static createVersionSnapshot(workflowId: number, version: number, graph: unknown, changelog?: string) {
    return getUserSettingsDb().transaction(() => this.storeVersionSnapshot(workflowId, version, stringifyGraph(graph), changelog))()
  }

  private static storeVersionSnapshot(workflowId: number, version: number, graphJson: string, changelog?: string) {
    const db = getUserSettingsDb()
    db.prepare(`
      INSERT OR REPLACE INTO graph_workflow_versions (
        workflow_id, version, graph_json, changelog
      ) VALUES (?, ?, ?, ?)
    `).run(
      workflowId,
      version,
      graphJson,
      changelog || null,
    )

    db.prepare(`
      DELETE FROM graph_workflow_versions
      WHERE workflow_id = ?
        AND id NOT IN (
          SELECT id FROM graph_workflow_versions
          WHERE workflow_id = ?
          ORDER BY version DESC, id DESC
          LIMIT ?
        )
    `).run(workflowId, workflowId, MAX_VERSION_SNAPSHOTS_PER_WORKFLOW)
  }
}
