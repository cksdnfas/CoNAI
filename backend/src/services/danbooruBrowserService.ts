import Database from 'better-sqlite3';
import {
  DanbooruCharacterImageStore,
  type DanbooruBrowserCharacterImageRecord,
} from './danbooruBrowser/characterImages';
import {
  isCurrentDanbooruSchemaFile,
  resolveDanbooruDbInfo,
  type DanbooruBrowserDatabaseInfo,
} from './danbooruBrowser/dbResolver';
import type { PromptRandomTokenSpec } from '@conai/shared';
import { resolvePromptGroupPickCount } from './danbooruBrowser/promptGroupSyntax';
import { buildTaxonomyParentKeyByKey } from './danbooruBrowser/taxonomyHierarchy';
import { buildSqlContainsPattern, escapeSqlLikePattern } from '../utils/sqlLike';

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const CHARACTER_PAGE_SIZE = 30;
const DEFAULT_RELATED_TAG_LIMIT_PER_CHARACTER = 100;
const MAX_RELATED_TAG_LIMIT_PER_CHARACTER = 500;
// One character's detail for a model: enough appearance tags without the UI card's long tail.
const DETAIL_RELATED_TAG_LIMIT = 30;
const MAX_DETAIL_RELATED_TAG_LIMIT = 100;
const RELATED_TAG_CATEGORY_NAMES = ['general', 'artist', 'copyright', 'character', 'meta'] as const;

type RelatedTagCategoryName = typeof RELATED_TAG_CATEGORY_NAMES[number];

interface CharacterRelatedTagFilterOptions {
  categories?: RelatedTagCategoryName[];
  scoreMin?: number;
  scoreMax?: number;
}

export type DanbooruSearchMatchKind = 'exact' | 'name' | 'translation' | 'alias' | 'description';
export type DanbooruBrowserSection = 'tags' | 'artists' | 'characters';

export interface DanbooruBrowserTreeNode {
  id: string;
  label: string;
  description?: string | null;
  translatedLabel?: string | null;
  translatedDescription?: string | null;
  parentId: string | null;
  section: DanbooruBrowserSection;
  count: number;
  directCount?: number;
  filter?: {
    categoryCode?: number;
    taxonomyNodeId?: number;
    copyrightTagId?: number;
  };
}

export interface DanbooruBrowserPagination {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface DanbooruBrowserTagRecord {
  categoryName?: string;
  match?: DanbooruSearchMatchKind;
  matchedAlias?: string | null;
  id: number;
  name: string;
  displayName: string;
  translatedName?: string | null;
  description?: string | null;
  descriptionEn?: string | null;
  normalizedName: string;
  usageCount: number;
}

export interface DanbooruBrowserArtistRecord {
  match?: DanbooruSearchMatchKind;
  matchedAlias?: string | null;
  tagId: number;
  name: string;
  displayName: string;
  translatedName?: string | null;
  description?: string | null;
  descriptionEn?: string | null;
  normalizedName: string;
  worksCount: number;
  danbooruUrl: string;
}

export interface DanbooruBrowserRelatedTagRecord {
  id: number;
  name: string;
  displayName: string;
  translatedName?: string | null;
  categoryName: string;
  usageCount: number;
  score: number | null;
}

export interface DanbooruBrowserCopyrightRecord {
  tagId: number;
  name: string;
  displayName: string;
  translatedName?: string | null;
  confidence: number;
  isPrimary: boolean;
}

export type { DanbooruBrowserCharacterImageRecord, DanbooruBrowserDatabaseInfo };

export interface DanbooruBrowserCharacterRecord {
  match?: DanbooruSearchMatchKind;
  matchedAlias?: string | null;
  tagId: number;
  name: string;
  displayName: string;
  translatedName?: string | null;
  description?: string | null;
  descriptionEn?: string | null;
  normalizedName: string;
  worksCount: number;
  copyrights: DanbooruBrowserCopyrightRecord[];
  relatedTags: DanbooruBrowserRelatedTagRecord[];
  images: DanbooruBrowserCharacterImageRecord[];
  danbooruUrl: string;
}

interface CountRow {
  total: number;
}

interface SearchRow {
  search_match?: string;
  matchedAlias?: string;
}

interface TagRow extends SearchRow {
  id: number;
  name: string;
  normalized_name: string;
  display_name: string | null;
  name_ko?: string | null;
  description_en?: string | null;
  description_ko?: string | null;
  post_count: number;
  category_code?: number;
  category_name?: string;
}

interface ArtistRow extends SearchRow {
  tag_id: number;
  name: string;
  normalized_name: string;
  name_ko?: string | null;
  description_en?: string | null;
  description_ko?: string | null;
  post_count: number;
}

type CharacterRow = ArtistRow;

interface TaxonomyNodeRow {
  id: number;
  node_key: string;
  title_en: string;
  description_en: string | null;
  title_ko?: string | null;
  description_ko?: string | null;
  direct_member_tag_count: number;
  member_tag_count: number;
}

interface CopyrightTreeRow {
  tag_id: number;
  name: string;
  name_ko?: string | null;
  description_en?: string | null;
  description_ko?: string | null;
  post_count: number;
  character_count: number;
}

interface CharacterCopyrightRow {
  character_tag_id: number;
  tag_id: number;
  name: string;
  name_ko?: string | null;
  post_count: number;
  confidence: number;
  is_primary: number;
}

interface CharacterRelatedTagRow {
  character_tag_id: number;
  id: number;
  name: string;
  display_name: string | null;
  name_ko?: string | null;
  category_name: string;
  post_count: number;
  score: number | null;
}

interface PromptGroupTagRow {
  name: string;
  post_count: number;
}

/** A dictionary tag as the character library sorts it: category, taxonomy group keys (deepest), Korean/English name and descriptions. */
export interface DanbooruTagDescription {
  name: string;
  category: string;
  nodeKeys: string[];
  translated: string | null;
  description: string | null;
  descriptionEn: string | null;
}

export interface DanbooruTaxonomyTag {
  name: string;
  translated: string | null;
  postCount: number;
}

/**
 * Related-tag score from which a character counts as having the tag (catalog filters, appearance fills). The score is
 * co-occurrence on Danbooru posts: below this a tag is mostly incidental (fan variants, one artist's picture), e.g.
 * hatsune_miku has aqua_hair at 0.47 but blue_hair at 0.09.
 */
export const DANBOORU_APPEARANCE_MIN_SCORE = 0.1;
/** Bounded so a long-running server does not keep every looked-up name. */
const TAG_DESCRIPTION_CACHE_MAX = 100_000;

export { resolveDanbooruDbInfo };


function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function parseRelatedTagCategories(value: unknown): RelatedTagCategoryName[] | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  if (value.trim().length === 0) {
    return [];
  }

  const allowed = new Set<RelatedTagCategoryName>(RELATED_TAG_CATEGORY_NAMES);
  const categories = value
    .split(',')
    .map((item) => item.trim())
    .filter((item): item is RelatedTagCategoryName => allowed.has(item as RelatedTagCategoryName));

  return Array.from(new Set(categories));
}

function parseRelatedTagScore(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return undefined;
  }

  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return undefined;
  }

  return Math.min(1, Math.max(0, parsed));
}

function parseRelatedTagFilters(params: { relatedTagCategories?: unknown; relatedTagScoreMin?: unknown; relatedTagScoreMax?: unknown }): CharacterRelatedTagFilterOptions {
  const scoreMin = parseRelatedTagScore(params.relatedTagScoreMin);
  const scoreMax = parseRelatedTagScore(params.relatedTagScoreMax);
  return {
    categories: parseRelatedTagCategories(params.relatedTagCategories),
    scoreMin: scoreMin !== undefined && scoreMax !== undefined ? Math.min(scoreMin, scoreMax) : scoreMin,
    scoreMax: scoreMin !== undefined && scoreMax !== undefined ? Math.max(scoreMin, scoreMax) : scoreMax,
  };
}

function normalizeQuery(value?: string | null): string {
  return (value ?? '').trim().toLowerCase().replace(/\s+/g, '_');
}

/** The leading digit sorts by tier only, so name and translation share the same post-count tie break. */
function searchFields(row: SearchRow): Pick<DanbooruBrowserTagRecord, 'match' | 'matchedAlias'> {
  if (!row.search_match) return {};
  const source = row.search_match.slice(1);
  const match: DanbooruSearchMatchKind = source === 'localized' ? 'alias' : source as DanbooruSearchMatchKind;
  return { match, ...(row.matchedAlias ? { matchedAlias: row.matchedAlias } : {}) };
}

function buildSearch(raw: string | undefined, table: 'tags' | 'a' | 'c', hasAliases: boolean) {
  const text = String(raw ?? '').trim().toLowerCase();
  const q = normalizeQuery(text);
  if (!q) return { join: '', select: '', order: '', clauses: [], values: [] };

  const tag = table === 'tags' ? 'tags' : 't';
  const id = table === 'tags' ? 'tags.id' : `${table}.tag_id`;
  const name = `${table}.normalized_name`;
  const translation = `LOWER(COALESCE(${tag}.name_ko, ''))`;
  const localized = table === 'c' ? '1' : table === 'a' ? '0' : "tags.category_name IN ('character', 'copyright')";
  const byName = `(${name} LIKE @pattern ESCAPE '\\' OR ${tag}.display_name LIKE @display ESCAPE '\\')`;
  const byTranslation = `${tag}.name_ko LIKE @contains ESCAPE '\\'`;
  const byKorean = `${tag}.description_ko LIKE @contains ESCAPE '\\'`;
  // Group before joining so multiple matching aliases cannot duplicate a tag or change pagination.
  const join = hasAliases ? `
    LEFT JOIN (
      SELECT target_tag_id, MAX(alias_normalized_name = @q) AS exact
      FROM tag_aliases WHERE status = 'active' AND alias_normalized_name LIKE @pattern ESCAPE '\\'
      GROUP BY target_tag_id
    ) hit ON hit.target_tag_id = ${id}` : '';
  const alias = hasAliases ? 'hit.target_tag_id IS NOT NULL' : '0';
  return {
    join,
    clauses: [`(${byName} OR ${byTranslation} OR ${byKorean} OR ${tag}.description_en LIKE @contains ESCAPE '\\' OR ${alias})`],
    values: [{
      q, text, upper: `${q}\uffff`, word: `%\\_${escapeSqlLikePattern(q)}%`, prefix: `${escapeSqlLikePattern(text)}%`,
      pattern: buildSqlContainsPattern(q), display: buildSqlContainsPattern(q.replace(/_/g, ' ')),
      contains: buildSqlContainsPattern(text), token: `%,${escapeSqlLikePattern(text)},%`,
    }],
    select: `, CASE
      WHEN ${name} = @q OR ${translation} = @text THEN '1exact'
      WHEN ${localized} AND ${byKorean} AND (',' || replace(trim(${tag}.description_ko), ', ', ',') || ',') LIKE @token ESCAPE '\\' THEN '1localized'
      WHEN (${name} >= @q AND ${name} < @upper) OR ${name} LIKE @word ESCAPE '\\' THEN '2name'
      WHEN ${translation} LIKE @prefix ESCAPE '\\' THEN '2translation'
      ${hasAliases ? "WHEN hit.exact THEN '2alias'" : ''}
      WHEN ${byName} THEN '3name'
      WHEN ${byTranslation} THEN '3translation'
      WHEN ${alias} THEN '4alias'
      WHEN ${localized} AND ${byKorean} THEN '4localized'
      ELSE '5description' END AS search_match`,
    order: 'substr(search_match, 1, 1), ',
  };
}

function normalizePromptGroupLookup(value?: string | null): string {
  return normalizeQuery(value).replace(/[^a-z0-9_가-힣ぁ-んァ-ン一-龥]/g, '');
}

function buildDanbooruPostsUrl(tagName: string): string {
  return `https://danbooru.donmai.us/posts?tags=${encodeURIComponent(tagName)}`;
}

function displayName(name: string, displayNameValue?: string | null): string {
  return displayNameValue || name.replace(/_/g, ' ');
}

function hasTableColumn(db: Database.Database, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return columns.some((entry) => entry.name === column);
}

function buildEmptyListPayload<T>(page: number, limit: number): { items: T[]; pagination: DanbooruBrowserPagination } {
  return {
    items: [],
    pagination: {
      page,
      limit,
      total: 0,
      totalPages: 1,
    },
  };
}

class DanbooruBrowserService {
  private db: Database.Database | null = null;
  private hasTagAliasesTable = false;
  private aliasNameColumn = 'alias_normalized_name';
  private taxonomyDescendantIdsById: Map<number, number[]> | null = null;
  private characterImages = new DanbooruCharacterImageStore();
  /** Normalized name → its description, null when the dictionary has no such tag. */
  private tagDescriptions = new Map<string, DanbooruTagDescription | null>();
  private taxonomyTags = new Map<string, DanbooruTaxonomyTag[]>();

  close(): void {
    this.db?.close();
    this.db = null;
    this.taxonomyDescendantIdsById = null;
    this.characterImages.clear();
    this.tagDescriptions.clear();
    this.taxonomyTags.clear();
  }

  /** Whether a compatible dictionary is installed (the library's filters and fills need it). */
  isAvailable(): boolean {
    const database = resolveDanbooruDbInfo();
    if (this.db && (!database.available || this.db.name !== database.path)) this.close();
    return database.available && isCurrentDanbooruSchemaFile(database.path);
  }

  /**
   * Describe normalized tag names (an alias resolves to its target); names the dictionary lacks are left out, as are
   * all of them without a dictionary. Cached until the dictionary changes.
   */
  describeTags(names: readonly string[]): Map<string, DanbooruTagDescription> {
    const result = new Map<string, DanbooruTagDescription>();
    if (!names.length || !this.isAvailable()) return result;
    const missing = [...new Set(names)].filter((name) => !this.tagDescriptions.has(name));
    if (missing.length) {
      if (this.tagDescriptions.size + missing.length > TAG_DESCRIPTION_CACHE_MAX) this.tagDescriptions.clear();
      const db = this.getDb();
      const rows = db.prepare(`
        WITH input(n) AS (SELECT DISTINCT value FROM json_each(?)),
        resolved AS (
          SELECT input.n AS input_name, COALESCE(
            (SELECT id FROM tags WHERE normalized_name = input.n AND is_deprecated = 0 LIMIT 1),
            ${this.hasTagAliasesTable ? "(SELECT target_tag_id FROM tag_aliases WHERE alias_normalized_name = input.n AND status = 'active' LIMIT 1)" : 'NULL'}
          ) AS tag_id FROM input
        )
        SELECT r.input_name, t.name, t.category_name, t.name_ko, t.description_en, t.description_ko,
          (SELECT group_concat(n.node_key, ' ') FROM taxonomy_tag_memberships m JOIN taxonomy_nodes n ON n.id = m.taxonomy_node_id
            WHERE m.tag_id = t.id AND n.node_type = 'manual_group') AS node_keys
        FROM resolved r
        JOIN tags t ON t.id = r.tag_id AND t.is_deprecated = 0
      `).all(JSON.stringify(missing)) as Array<{
        input_name: string;
        name: string;
        category_name: string;
        name_ko: string | null;
        description_en: string | null;
        description_ko: string | null;
        node_keys: string | null;
      }>;
      for (const name of missing) this.tagDescriptions.set(name, null);
      for (const row of rows) {
        this.tagDescriptions.set(row.input_name, {
          name: row.name,
          category: row.category_name,
          nodeKeys: row.node_keys ? row.node_keys.split(' ') : [],
          translated: row.name_ko ?? null,
          description: row.description_ko ?? null,
          descriptionEn: row.description_en ?? null,
        });
      }
    }
    for (const name of names) {
      const description = this.tagDescriptions.get(name);
      if (description) result.set(name, description);
    }
    return result;
  }

  private findCharacter(rawName: string) {
    if (!this.isAvailable()) return null;
    const db = this.getDb();
    const normalized = normalizeQuery(rawName);
    const trimmed = rawName.trim();
    const aliasTokenPattern = `%,${escapeSqlLikePattern(trimmed)},%`;
    const row = db.prepare(`
      SELECT c.tag_id, c.name, c.normalized_name, t.name_ko, t.description_en, t.description_ko, c.post_count
      FROM characters c
      LEFT JOIN tags t ON t.id = c.tag_id
      WHERE c.tag_id = COALESCE(
        (SELECT tag_id FROM characters WHERE normalized_name = ? LIMIT 1),
        ${this.hasTagAliasesTable ? "(SELECT a.target_tag_id FROM tag_aliases a JOIN characters ca ON ca.tag_id = a.target_tag_id WHERE a.alias_normalized_name = ? AND a.status = 'active' LIMIT 1)" : 'NULL'},
        (SELECT t2.id FROM tags t2 JOIN characters ct ON ct.tag_id = t2.id WHERE LOWER(t2.name_ko) = ? ORDER BY ct.post_count DESC LIMIT 1),
        (SELECT t2.id FROM tags t2 JOIN characters ct ON ct.tag_id = t2.id WHERE t2.description_ko IS NOT NULL AND (',' || replace(t2.description_ko, ', ', ',') || ',') LIKE ? ESCAPE '\\' ORDER BY ct.post_count DESC LIMIT 1)
      )
    `).get(normalized, ...(this.hasTagAliasesTable ? [normalized] : []), trimmed.toLowerCase(), aliasTokenPattern) as CharacterRow | undefined;
    return row ?? null;
  }

  /** One character by tag name, alias, or Korean name with its works and related tags; no sample-image file access. */
  getCharacterDetail(rawName: string, params: { relatedTagLimit?: unknown; relatedTagCategories?: unknown; relatedTagScoreMin?: unknown; relatedTagScoreMax?: unknown } = {}) {
    const row = this.findCharacter(rawName);
    if (!row) return null;
    const relatedTagLimit = clampInteger(params.relatedTagLimit, DETAIL_RELATED_TAG_LIMIT, 0, MAX_DETAIL_RELATED_TAG_LIMIT);
    return {
      tagId: row.tag_id,
      name: row.name,
      normalizedName: row.normalized_name,
      displayName: displayName(row.name),
      translatedName: row.name_ko ?? null,
      description: row.description_ko ?? null,
      descriptionEn: row.description_en ?? null,
      worksCount: row.post_count,
      copyrights: this.getCopyrightsByCharacter([row.tag_id]).get(row.tag_id) ?? [],
      relatedTags: this.getRelatedTagsByCharacter([row.tag_id], parseRelatedTagFilters(params), relatedTagLimit).get(row.tag_id) ?? [],
    };
  }

  async characterSampleImages(rawName: string) {
    const row = this.findCharacter(rawName);
    return row ? { tagId: row.tag_id, images: await this.characterImages.getRecords(row) } : null;
  }

  /**
   * A character by tag name, alias, exact Korean name, or exact comma-separated Korean localized name:
   * its primary work and general tags scored at or above `DANBOORU_APPEARANCE_MIN_SCORE`, highest first.
   */
  characterAppearance(rawName: string) {
    const row = this.findCharacter(rawName);
    if (!row) return null;
    const db = this.getDb();
    const copyright = db.prepare(`
      SELECT cp.name FROM character_copyright_links l JOIN copyrights cp ON cp.tag_id = l.copyright_tag_id
      WHERE l.character_tag_id = ? ORDER BY l.is_primary DESC, l.confidence DESC, cp.post_count DESC LIMIT 1
    `).get(row.tag_id) as { name: string } | undefined;
    const tags = db.prepare(`
      SELECT t.name, crt.score FROM character_related_tags crt JOIN tags t ON t.id = crt.related_tag_id
      WHERE crt.character_tag_id = ? AND t.is_deprecated = 0 AND t.category_name = 'general' AND crt.score >= ?
      ORDER BY crt.score DESC
    `).all(row.tag_id, DANBOORU_APPEARANCE_MIN_SCORE) as Array<{ name: string; score: number }>;
    return { name: row.name, displayName: displayName(row.name), translatedName: row.name_ko ?? null, copyright: copyright?.name ?? null, tags };
  }

  /** Tags of taxonomy groups (key prefixes, subgroups included), most used first, with Korean names. Cached. */
  listTaxonomyTags(prefixes: readonly string[]): DanbooruTaxonomyTag[] {
    if (!this.isAvailable()) return [];
    const key = prefixes.join(' ');
    const cached = this.taxonomyTags.get(key);
    if (cached) return cached;
    const rows = this.getDb().prepare(`
      SELECT t.name, MAX(t.name_ko) AS name_ko, t.post_count FROM json_each(?) p
      JOIN taxonomy_nodes n ON n.node_type = 'manual_group' AND (n.node_key = p.value OR substr(n.node_key, 1, length(p.value) + 2) = p.value || '__')
      JOIN taxonomy_tag_memberships m ON m.taxonomy_node_id = n.id
      JOIN tags t ON t.id = m.tag_id AND t.is_deprecated = 0
      GROUP BY t.id ORDER BY t.post_count DESC
    `).all(JSON.stringify(prefixes)) as Array<{ name: string; name_ko: string | null; post_count: number }>;
    const tags = rows.map((row) => ({ name: row.name, translated: row.name_ko, postCount: row.post_count }));
    this.taxonomyTags.set(key, tags);
    return tags;
  }

  private hasAvailableDb(): boolean {
    const database = resolveDanbooruDbInfo();
    if (this.db && (!database.available || this.db.name !== database.path)) this.close();
    return database.available;
  }

  private getDb(): Database.Database {
    const database = resolveDanbooruDbInfo();
    if (this.db && this.db.name === database.path && database.available) {
      return this.db;
    }

    this.close();
    if (!database.available) {
      throw new Error(`Danbooru database not found. Place a DB file matching ${database.filePatterns.join(' or ')} in ${database.expectedDirectory}. Download guide: ${database.downloadUrl}`);
    }

    const nextDb = new Database(database.path, { readonly: true, fileMustExist: true });
    nextDb.pragma('query_only = ON');
    if (!hasTableColumn(nextDb, 'tags', 'name_ko')
      || (hasTableColumn(nextDb, 'taxonomy_nodes', 'title') && !hasTableColumn(nextDb, 'taxonomy_nodes', 'title_en'))) {
      nextDb.close();
      throw new Error('Installed Danbooru database uses an outdated schema. Please update the Danbooru database.');
    }
    const aliasColumns = nextDb.pragma('table_info(tag_aliases)') as Array<{ name: string }>;
    this.hasTagAliasesTable = aliasColumns.length > 0;
    this.aliasNameColumn = aliasColumns.some(({ name }) => name === 'alias_name') ? 'alias_name' : 'alias_normalized_name';
    this.db = nextDb;
    return nextDb;
  }

  async getCharacterImageFilePath(tagId: unknown, fileName: string): Promise<string | null> {
    const parsedTagId = Number(tagId);
    if (!Number.isFinite(parsedTagId) || !fileName || fileName.includes('/') || fileName.includes('\\')) {
      return null;
    }
    if (!this.isAvailable()) {
      return null;
    }

    const row = this.getDb().prepare(`
      SELECT tag_id, name, normalized_name, post_count
      FROM characters
      WHERE tag_id = ?
    `).get(Math.trunc(parsedTagId)) as CharacterRow | undefined;
    if (!row) {
      return null;
    }

    return this.characterImages.getFilePath(row, fileName);
  }

  getSummary() {
    const database = resolveDanbooruDbInfo();
    const outdatedSchema = database.available && !isCurrentDanbooruSchemaFile(database.path);
    if (!database.available || outdatedSchema) {
      if (outdatedSchema) this.close();
      return {
        dbPath: database.path,
        database: outdatedSchema ? { ...database, available: false, outdatedSchema: true } : database,
        counts: {
          tags: 0,
          artists: 0,
          characters: 0,
        },
        tree: [
          { id: 'tags', label: 'Tags', parentId: null, section: 'tags', count: 0 },
          { id: 'artists', label: 'Artists', parentId: null, section: 'artists', count: 0 },
          { id: 'characters', label: 'Characters', parentId: null, section: 'characters', count: 0 },
        ] satisfies DanbooruBrowserTreeNode[],
      };
    }

    const db = this.getDb();
    const tagCount = db.prepare('SELECT COUNT(*) AS total FROM tags WHERE is_deprecated = 0').get() as CountRow;
    const artistCount = db.prepare('SELECT COUNT(*) AS total FROM artists').get() as CountRow;
    const characterCount = db.prepare('SELECT COUNT(*) AS total FROM characters').get() as CountRow;
    const taxonomyRows = this.getTaxonomyRows();
    const taxonomyParentKeyByKey = buildTaxonomyParentKeyByKey(taxonomyRows);
    const taxonomyIdByKey = new Map(taxonomyRows.map((row) => [row.node_key, row.id] as const));
    const copyrightNodes = db.prepare(`
      SELECT cp.tag_id, cp.name, t.name_ko, t.description_en, t.description_ko, cp.post_count, COUNT(DISTINCT l.character_tag_id) AS character_count
      FROM copyrights cp
      JOIN character_copyright_links l ON l.copyright_tag_id = cp.tag_id
      LEFT JOIN tags t ON t.id = cp.tag_id
      GROUP BY cp.tag_id, cp.name, t.name_ko, t.description_en, t.description_ko, cp.post_count
      ORDER BY character_count DESC, cp.post_count DESC
      LIMIT 120
    `).all() as CopyrightTreeRow[];

    const tree: DanbooruBrowserTreeNode[] = [
      { id: 'tags', label: 'Tags', parentId: null, section: 'tags', count: tagCount.total },
      ...taxonomyRows.map((node) => {
        const parentKey = taxonomyParentKeyByKey.get(node.node_key) ?? null;
        const parentId = parentKey ? taxonomyIdByKey.get(parentKey) : null;

        return {
          id: `taxonomy:${node.id}`,
          label: node.title_en,
          description: node.description_en ?? null,
          translatedLabel: node.title_ko ?? null,
          translatedDescription: node.description_ko ?? null,
          parentId: parentId ? `taxonomy:${parentId}` : 'tags',
          section: 'tags' as const,
          count: node.member_tag_count,
          directCount: node.direct_member_tag_count,
          filter: { taxonomyNodeId: node.id },
        };
      }),
      { id: 'artists', label: 'Artists', parentId: null, section: 'artists', count: artistCount.total },
      { id: 'characters', label: 'Characters', parentId: null, section: 'characters', count: characterCount.total },
      ...copyrightNodes.map((copyright) => ({
        id: `copyright:${copyright.tag_id}`,
        label: copyright.name.replace(/_/g, ' '),
        description: copyright.description_en ?? null,
        translatedLabel: copyright.name_ko ?? null,
        translatedDescription: copyright.description_ko ?? null,
        parentId: 'characters',
        section: 'characters' as const,
        count: copyright.character_count,
        filter: { copyrightTagId: copyright.tag_id },
      })),
    ];

    return {
      dbPath: database.path,
      database,
      counts: {
        tags: tagCount.total,
        artists: artistCount.total,
        characters: characterCount.total,
      },
      tree,
    };
  }

  private getTaxonomyRows(): TaxonomyNodeRow[] {
    const db = this.getDb();
    return db.prepare(`
      SELECT id, node_key, title_en, description_en, title_ko, description_ko, direct_member_tag_count, member_tag_count
      FROM taxonomy_nodes
      WHERE node_type = 'manual_group'
      ORDER BY member_tag_count DESC, title_en ASC
    `).all() as TaxonomyNodeRow[];
  }

  private getTaxonomyDescendantIds(taxonomyNodeId: number): number[] {
    if (!this.taxonomyDescendantIdsById) {
      const rows = this.getTaxonomyRows();
      const parentKeyByKey = buildTaxonomyParentKeyByKey(rows);
      const idByKey = new Map(rows.map((row) => [row.node_key, row.id] as const));
      const childIdsById = new Map<number, number[]>();

      for (const row of rows) {
        const parentKey = parentKeyByKey.get(row.node_key) ?? null;
        const parentId = parentKey ? idByKey.get(parentKey) : null;
        if (parentId) {
          const children = childIdsById.get(parentId) ?? [];
          children.push(row.id);
          childIdsById.set(parentId, children);
        }
      }

      const collect = (nodeId: number): number[] => {
        const collected = [nodeId];
        for (const childId of childIdsById.get(nodeId) ?? []) {
          collected.push(...collect(childId));
        }
        return collected;
      };

      this.taxonomyDescendantIdsById = new Map(rows.map((row) => [row.id, collect(row.id)] as const));
    }

    return this.taxonomyDescendantIdsById.get(taxonomyNodeId) ?? [taxonomyNodeId];
  }

  private findPromptGroupNode(groupName: string): TaxonomyNodeRow | null {
    const normalizedGroupName = normalizePromptGroupLookup(groupName);
    if (!normalizedGroupName) {
      return null;
    }

    for (const row of this.getTaxonomyRows()) {
      const nodeKeyLeaf = row.node_key.split('__').at(-1) ?? row.node_key;
      const candidates = [
        row.title_en,
        row.title_ko,
        row.node_key,
        nodeKeyLeaf,
        row.title_en.replace(/_/g, ' '),
      ];

      if (candidates.some((candidate) => normalizePromptGroupLookup(candidate) === normalizedGroupName)) {
        return row;
      }
    }

    return null;
  }

  private listPromptGroupTags(node: TaxonomyNodeRow, spec: Pick<PromptRandomTokenSpec, 'usage'>, limit: number): string[] {
    if (limit <= 0) {
      return [];
    }

    const taxonomyNodeIds = this.getTaxonomyDescendantIds(node.id);
    const placeholders = taxonomyNodeIds.map(() => '?').join(',');
    const clauses = [
      'tags.is_deprecated = 0',
      `EXISTS (SELECT 1 FROM taxonomy_tag_memberships tm WHERE tm.tag_id = tags.id AND tm.taxonomy_node_id IN (${placeholders}))`,
    ];
    const values: Array<number | string> = [...taxonomyNodeIds];

    if (spec.usage.min !== undefined) {
      clauses.push('tags.post_count >= ?');
      values.push(spec.usage.min);
    }
    if (spec.usage.max !== undefined) {
      clauses.push('tags.post_count <= ?');
      values.push(spec.usage.max);
    }

    const maxRow = this.getDb().prepare(`
      SELECT MAX(tags.id) as maxId
      FROM tags
      WHERE ${clauses.join(' AND ')}
    `).get(...values) as { maxId: number | null } | undefined;

    if (maxRow?.maxId == null) {
      return [];
    }

    const pivot = Math.max(1, Math.floor(Math.random() * maxRow.maxId) + 1);
    const selectFromPivot = (operator: '>=' | '<', rowLimit: number) => this.getDb().prepare(`
      SELECT tags.name, tags.post_count
      FROM tags
      WHERE ${clauses.join(' AND ')}
        AND tags.id ${operator} ?
      ORDER BY tags.id ASC
      LIMIT ?
    `).all(...values, pivot, rowLimit) as PromptGroupTagRow[];

    const rows = selectFromPivot('>=', limit);
    if (rows.length < limit) {
      rows.push(...selectFromPivot('<', limit - rows.length));
    }

    return rows.map((row) => row.name);
  }

  /** Expand one parsed tag-group token (`__tag:hair_color|1-2|1k+__`) into random tags; empty when unresolved. */
  expandPromptGroupToken(spec: Pick<PromptRandomTokenSpec, 'name' | 'pick' | 'usage'>): string {
    if (!this.isAvailable()) {
      return '';
    }

    const node = this.findPromptGroupNode(spec.name);
    if (!node) {
      return '';
    }

    const pickCount = resolvePromptGroupPickCount(spec.pick);
    if (pickCount === 0) {
      return '';
    }

    // 입력창 기본 삽입과 같게 밑줄 없이 낸다 (long_hair → long hair)
    return this.listPromptGroupTags(node, spec, pickCount).map((tag) => tag.replace(/_/g, ' ')).join(', ');
  }

  private attachMatchedAliases(db: Database.Database, rows: (TagRow | ArtistRow)[], query?: string, exactOnly = false): void {
    const matches = new Map<number, SearchRow>();
    for (const row of rows) {
      if (row.search_match?.endsWith('alias')) matches.set('id' in row ? row.id : row.tag_id, row);
    }
    if (!matches.size) return;

    const q = normalizeQuery(query);
    const aliases = db.prepare(`
      SELECT target_tag_id, alias FROM (
        SELECT target_tag_id, COALESCE(${this.aliasNameColumn}, alias_normalized_name) AS alias,
          row_number() OVER (PARTITION BY target_tag_id ORDER BY alias_normalized_name = ? DESC,
            alias_normalized_name LIKE ? ESCAPE '\\' DESC, length(alias_normalized_name), alias_normalized_name) AS position
        FROM tag_aliases WHERE target_tag_id IN (SELECT value FROM json_each(?))
          AND status = 'active' AND alias_normalized_name ${exactOnly ? '= ?' : "LIKE ? ESCAPE '\\'"}
      ) WHERE position = 1
    `).all(q, `${escapeSqlLikePattern(q)}%`, JSON.stringify([...matches.keys()]), exactOnly ? q : buildSqlContainsPattern(q)) as Array<{ target_tag_id: number; alias: string }>;
    for (const row of aliases) matches.get(row.target_tag_id)!.matchedAlias = row.alias;
  }

  listTags(params: { q?: string; category?: string; taxonomyNodeId?: string; page?: unknown; limit?: unknown; includeDescription?: boolean }) {
    const page = clampInteger(params.page, 1, 1, 100_000);
    const limit = clampInteger(params.limit, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
    if (!this.hasAvailableDb()) {
      return buildEmptyListPayload<DanbooruBrowserTagRecord>(page, limit);
    }

    const db = this.getDb();
    const includeDescription = params.includeDescription === true;
    const descriptionSelect = includeDescription ? ', tags.description_en, tags.description_ko' : '';
    const offset = (page - 1) * limit;
    const search = buildSearch(params.q, 'tags', this.hasTagAliasesTable);
    const clauses = ['tags.is_deprecated = 0', ...search.clauses];
    const values: unknown[] = search.values;

    if (params.category !== undefined && params.category !== null && params.category !== '') {
      const categoryCode = Number(params.category);
      if (Number.isFinite(categoryCode)) {
        clauses.push('tags.category_code = ?');
        values.push(Math.trunc(categoryCode));
      }
    }

    const taxonomyNodeId = Number(params.taxonomyNodeId);
    if (Number.isFinite(taxonomyNodeId)) {
      const taxonomyNodeIds = this.getTaxonomyDescendantIds(Math.trunc(taxonomyNodeId));
      const placeholders = taxonomyNodeIds.map(() => '?').join(',');
      clauses.push(`EXISTS (SELECT 1 FROM taxonomy_tag_memberships tm WHERE tm.tag_id = tags.id AND tm.taxonomy_node_id IN (${placeholders}))`);
      values.push(...taxonomyNodeIds);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = (db.prepare(`SELECT COUNT(*) AS total FROM tags ${search.join} ${whereSql}`).get(...values) as CountRow).total;
    const rows = db.prepare(`
      SELECT tags.id, tags.name, tags.normalized_name, tags.display_name, tags.name_ko, tags.category_name${descriptionSelect}, tags.post_count${search.select}
      FROM tags
      ${search.join}
      ${whereSql}
      ORDER BY ${search.order}tags.post_count DESC, tags.name ASC
      LIMIT ? OFFSET ?
    `).all(...values, limit, offset) as TagRow[];
    this.attachMatchedAliases(db, rows, params.q);

    return {
      items: rows.map((row) => ({
        id: row.id,
        categoryName: row.category_name,
        ...searchFields(row),
        name: row.name,
        normalizedName: row.normalized_name,
        displayName: displayName(row.name, row.display_name),
        translatedName: row.name_ko ?? null,
        ...(includeDescription ? { description: row.description_ko ?? null, descriptionEn: row.description_en ?? null } : {}),
        usageCount: row.post_count,
      })),
      pagination: this.buildPagination(page, limit, total),
    };
  }

  listArtists(params: { q?: string; page?: unknown; limit?: unknown }) {
    const page = clampInteger(params.page, 1, 1, 100_000);
    const limit = clampInteger(params.limit, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
    if (!this.hasAvailableDb()) {
      return buildEmptyListPayload<DanbooruBrowserArtistRecord>(page, limit);
    }

    const db = this.getDb();
    const offset = (page - 1) * limit;
    const search = buildSearch(params.q, 'a', this.hasTagAliasesTable);
    const { clauses, values } = search;

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = (db.prepare(`SELECT COUNT(*) AS total FROM artists a LEFT JOIN tags t ON t.id = a.tag_id ${search.join} ${whereSql}`).get(...values) as CountRow).total;
    const rows = db.prepare(`
      SELECT a.tag_id, a.name, a.normalized_name, t.name_ko, t.description_en, t.description_ko, a.post_count${search.select}
      FROM artists a
      LEFT JOIN tags t ON t.id = a.tag_id
      ${search.join}
      ${whereSql}
      ORDER BY ${search.order}a.post_count DESC, a.name ASC
      LIMIT ? OFFSET ?
    `).all(...values, limit, offset) as ArtistRow[];
    this.attachMatchedAliases(db, rows, params.q);

    return {
      items: rows.map((row) => ({
        tagId: row.tag_id,
        ...searchFields(row),
        name: row.name,
        normalizedName: row.normalized_name,
        displayName: displayName(row.name),
        translatedName: row.name_ko ?? null,
        description: row.description_ko ?? null,
        descriptionEn: row.description_en ?? null,
        worksCount: row.post_count,
        danbooruUrl: buildDanbooruPostsUrl(row.name),
      })),
      pagination: this.buildPagination(page, limit, total),
    };
  }

  /**
   * `tags`: normalized tag names the character must have (related score at least `DANBOORU_APPEARANCE_MIN_SCORE`),
   * all of them; `sort` `name` instead of most posts first.
   * Without sample images, dictionary tools can use the full page size without per-character file access.
   */
  async listCharacters(params: { q?: string; copyrightTagId?: string; page?: unknown; limit?: unknown; relatedTagCategories?: unknown; relatedTagScoreMin?: unknown; relatedTagScoreMax?: unknown; relatedTagLimit?: unknown; tags?: string[]; sort?: 'posts' | 'name'; includeImages?: boolean }) {
    const page = clampInteger(params.page, 1, 1, 100_000);
    const limit = clampInteger(params.limit, CHARACTER_PAGE_SIZE, 1, params.includeImages === false ? MAX_PAGE_SIZE : CHARACTER_PAGE_SIZE);
    if (!this.hasAvailableDb()) {
      return buildEmptyListPayload<DanbooruBrowserCharacterRecord>(page, limit);
    }

    const db = this.getDb();
    const relatedTagLimit = clampInteger(params.relatedTagLimit, DEFAULT_RELATED_TAG_LIMIT_PER_CHARACTER, 0, MAX_RELATED_TAG_LIMIT_PER_CHARACTER);
    const offset = (page - 1) * limit;
    const search = buildSearch(params.q, 'c', this.hasTagAliasesTable);
    const relatedTagFilters = parseRelatedTagFilters(params);
    const clauses = search.clauses;
    const values: unknown[] = search.values;
    const orderBySql = params.sort === 'name' ? 'c.name ASC' : search.order + 'c.post_count DESC, c.name ASC';

    const copyrightTagId = Number(params.copyrightTagId);
    if (Number.isFinite(copyrightTagId)) {
      clauses.push('EXISTS (SELECT 1 FROM character_copyright_links l WHERE l.character_tag_id = c.tag_id AND l.copyright_tag_id = ?)');
      values.push(Math.trunc(copyrightTagId));
    }

    // Each tag narrows through the related-tag index first, instead of checking every character's tags.
    for (const tag of [...new Set(params.tags ?? [])]) {
      clauses.push('c.tag_id IN (SELECT crt.character_tag_id FROM character_related_tags crt WHERE crt.related_tag_id = (SELECT id FROM tags WHERE normalized_name = ? AND is_deprecated = 0 LIMIT 1) AND crt.score >= ?)');
      values.push(tag, DANBOORU_APPEARANCE_MIN_SCORE);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = (db.prepare(`SELECT COUNT(*) AS total FROM characters c LEFT JOIN tags t ON t.id = c.tag_id ${search.join} ${whereSql}`).get(...values) as CountRow).total;
    const rows = db.prepare(`
      SELECT c.tag_id, c.name, c.normalized_name, t.name_ko, t.description_en, t.description_ko, c.post_count${search.select}
      FROM characters c
      LEFT JOIN tags t ON t.id = c.tag_id
      ${search.join}
      ${whereSql}
      ORDER BY ${orderBySql}
      LIMIT ? OFFSET ?
    `).all(...values, limit, offset) as CharacterRow[];
    this.attachMatchedAliases(db, rows, params.q);

    const tagIds = rows.map((row) => row.tag_id);
    const copyrightsByCharacter = this.getCopyrightsByCharacter(tagIds);
    const relatedTagsByCharacter = this.getRelatedTagsByCharacter(tagIds, relatedTagFilters, relatedTagLimit);

    return {
      items: await Promise.all(rows.map(async (row) => ({
        tagId: row.tag_id,
        ...searchFields(row),
        name: row.name,
        normalizedName: row.normalized_name,
        displayName: displayName(row.name),
        translatedName: row.name_ko ?? null,
        description: row.description_ko ?? null,
        descriptionEn: row.description_en ?? null,
        worksCount: row.post_count,
        copyrights: copyrightsByCharacter.get(row.tag_id) ?? [],
        relatedTags: relatedTagsByCharacter.get(row.tag_id) ?? [],
        images: params.includeImages === false ? [] : await this.characterImages.getRecords(row),
        danbooruUrl: buildDanbooruPostsUrl(row.name),
      }))),
      pagination: this.buildPagination(page, limit, total),
    };
  }

  /**
   * Keep the first `limit` unique rows across tiers.
   * Autocomplete path: no COUNT(*), and the contains scan only runs when the cheaper tiers came up short.
   */
  private collectTiered<Row>(limit: number, keyOf: (row: Row) => number, tiers: Array<(remaining: number) => Row[]>): Row[] {
    const seen = new Set<number>();
    const collected: Row[] = [];
    for (const tier of tiers) {
      const remaining = limit - collected.length;
      if (remaining <= 0) {
        break;
      }
      for (const row of tier(remaining + seen.size)) {
        const key = keyOf(row);
        if (!seen.has(key) && collected.length < limit) {
          seen.add(key);
          collected.push(row);
        }
      }
    }
    return collected;
  }

  /** Keep indexed exact lookups cheap and stop as soon as the requested number of distinct rows is available. */
  private suggestRows<Row extends TagRow | CharacterRow>(
    select: string, table: 'tags' | 'c', rawQuery: string, limit: number,
  ): Row[] {
    const db = this.getDb();
    const q = normalizeQuery(rawQuery);
    const text = rawQuery.trim().toLowerCase();
    const tag = table === 'tags' ? 'tags' : 't';
    const id = table === 'tags' ? 'tags.id' : 'c.tag_id';
    const name = `${table}.normalized_name`;
    const filter = table === 'tags' ? 'tags.is_deprecated = 0 AND ' : '';
    const pattern = buildSqlContainsPattern(text);
    const tier = (match: string, condition: string, ...values: string[]) => (count: number) =>
      db.prepare(`SELECT ${match} AS search_match, ${select}
        WHERE ${filter}(${condition})
        ORDER BY substr(search_match, 1, 1), ${table}.post_count DESC, ${table}.name ASC LIMIT ?`)
        .all(...values, count) as Row[];
    const tiers = [
      tier("'1exact'", `${name} = ?`, q),
      tier("'1exact'", `${tag}.name_ko = ?`, text),
    ];
    if (this.hasTagAliasesTable) {
      tiers.push(tier("'2alias'", `${id} IN (SELECT target_tag_id FROM tag_aliases WHERE alias_normalized_name = ? AND status = 'active')`, q));
    }
    tiers.push(
      tier("'2name'", `(${name} >= ? AND ${name} < ?) OR ${name} LIKE ? ESCAPE '\\'`, q, `${q}\uffff`, `%\\_${escapeSqlLikePattern(q)}%`),
      tier("'2translation'", `${tag}.name_ko LIKE ? ESCAPE '\\'`, `${escapeSqlLikePattern(text)}%`),
    );
    if (q.length >= 2) {
      const nameMatch = `${name} LIKE ? ESCAPE '\\'`;
      tiers.push(tier(`CASE WHEN ${nameMatch} THEN '3name' ELSE '3translation' END`,
        `${nameMatch} OR ${tag}.name_ko LIKE ? ESCAPE '\\'`, buildSqlContainsPattern(q), buildSqlContainsPattern(q), pattern));
      if (table === 'c') {
        tiers.push(
          tier("'4localized'", "t.description_ko LIKE ? ESCAPE '\\'", pattern),
          tier("'5description'", "t.description_en LIKE ? ESCAPE '\\'", pattern),
        );
      } else {
        tiers.push(tier(`CASE WHEN tags.category_name IN ('character', 'copyright') AND tags.description_ko LIKE ? ESCAPE '\\'
          THEN '4localized' ELSE '5description' END`,
          "tags.description_ko LIKE ? ESCAPE '\\' OR tags.description_en LIKE ? ESCAPE '\\'", pattern, pattern, pattern));
      }
    }
    const rows = this.collectTiered<Row>(limit, (row) => 'id' in row ? row.id : row.tag_id, tiers);
    this.attachMatchedAliases(db, rows, rawQuery, true);
    return rows;
  }

  suggestTags(rawQuery: string, limit: number): DanbooruBrowserTagRecord[] {
    if (!normalizeQuery(rawQuery) || !this.isAvailable()) return [];
    const rows = this.suggestRows<TagRow>(`
      tags.id, tags.name, tags.normalized_name, tags.display_name, tags.name_ko, tags.category_name, tags.post_count
      FROM tags
    `, 'tags', rawQuery, limit);

    return rows.map((row) => ({
      id: row.id,
      categoryName: row.category_name,
      ...searchFields(row),
      name: row.name,
      normalizedName: row.normalized_name,
      displayName: displayName(row.name, row.display_name),
      translatedName: row.name_ko ?? null,
      usageCount: row.post_count,
    }));
  }

  async suggestCharacters(rawQuery: string, limit: number, relatedTagLimit: number): Promise<DanbooruBrowserCharacterRecord[]> {
    if (normalizeQuery(rawQuery).length < 2 || !this.isAvailable()) return [];
    const rows = this.suggestRows<CharacterRow>(`
      c.tag_id, c.name, c.normalized_name, t.name_ko, t.description_en, t.description_ko, c.post_count
      FROM characters c
      LEFT JOIN tags t ON t.id = c.tag_id
    `, 'c', rawQuery, limit);

    const tagIds = rows.map((row) => row.tag_id);
    const copyrightsByCharacter = this.getCopyrightsByCharacter(tagIds);
    const relatedTagsByCharacter = this.getRelatedTagsByCharacter(tagIds, {}, relatedTagLimit);
    return Promise.all(rows.map(async (row) => ({
      tagId: row.tag_id,
      ...searchFields(row),
      name: row.name,
      normalizedName: row.normalized_name,
      displayName: displayName(row.name),
      translatedName: row.name_ko ?? null,
      description: row.description_ko ?? null,
      descriptionEn: row.description_en ?? null,
      worksCount: row.post_count,
      copyrights: copyrightsByCharacter.get(row.tag_id) ?? [],
      relatedTags: relatedTagsByCharacter.get(row.tag_id) ?? [],
      images: await this.characterImages.getRecords(row),
      danbooruUrl: buildDanbooruPostsUrl(row.name),
    })));
  }

  private getCopyrightsByCharacter(tagIds: number[]): Map<number, DanbooruBrowserCopyrightRecord[]> {
    const result = new Map<number, DanbooruBrowserCopyrightRecord[]>();
    if (tagIds.length === 0) {
      return result;
    }

    const placeholders = tagIds.map(() => '?').join(',');
    const rows = this.getDb().prepare(`
      SELECT l.character_tag_id, cp.tag_id, cp.name, t.name_ko, cp.post_count, l.confidence, l.is_primary
      FROM character_copyright_links l
      JOIN copyrights cp ON cp.tag_id = l.copyright_tag_id
      LEFT JOIN tags t ON t.id = cp.tag_id
      WHERE l.character_tag_id IN (${placeholders})
      ORDER BY l.is_primary DESC, l.confidence DESC, cp.post_count DESC
    `).all(...tagIds) as CharacterCopyrightRow[];

    for (const row of rows) {
      const bucket = result.get(row.character_tag_id) ?? [];
      bucket.push({
        tagId: row.tag_id,
        name: row.name,
        displayName: displayName(row.name),
        translatedName: row.name_ko ?? null,
        confidence: row.confidence,
        isPrimary: row.is_primary === 1,
      });
      result.set(row.character_tag_id, bucket);
    }

    return result;
  }

  private getRelatedTagsByCharacter(tagIds: number[], filters: CharacterRelatedTagFilterOptions = {}, relatedTagLimit = DEFAULT_RELATED_TAG_LIMIT_PER_CHARACTER): Map<number, DanbooruBrowserRelatedTagRecord[]> {
    const result = new Map<number, DanbooruBrowserRelatedTagRecord[]>();
    if (tagIds.length === 0 || relatedTagLimit <= 0) {
      return result;
    }

    const placeholders = tagIds.map(() => '?').join(',');
    const values: unknown[] = [...tagIds];
    const clauses = [`crt.character_tag_id IN (${placeholders})`, 'rt.is_deprecated = 0'];

    if (filters.categories !== undefined) {
      if (filters.categories.length === 0) {
        return result;
      }
      clauses.push(`rt.category_name IN (${filters.categories.map(() => '?').join(',')})`);
      values.push(...filters.categories);
    }
    if (filters.scoreMin !== undefined) {
      clauses.push('crt.score >= ?');
      values.push(filters.scoreMin);
    }
    if (filters.scoreMax !== undefined) {
      clauses.push('crt.score <= ?');
      values.push(filters.scoreMax);
    }

    const rows = this.getDb().prepare(`
      SELECT crt.character_tag_id, rt.id, rt.name, rt.display_name, rt.name_ko, rt.category_name, rt.post_count, crt.score
      FROM character_related_tags crt
      JOIN tags rt ON rt.id = crt.related_tag_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY crt.character_tag_id ASC, crt.score DESC, rt.post_count DESC
    `).all(...values) as CharacterRelatedTagRow[];

    for (const row of rows) {
      const bucket = result.get(row.character_tag_id) ?? [];
      if (bucket.length >= relatedTagLimit) {
        continue;
      }
      bucket.push({
        id: row.id,
        name: row.name,
        displayName: displayName(row.name, row.display_name),
        translatedName: row.name_ko ?? null,
        categoryName: row.category_name,
        usageCount: row.post_count,
        score: row.score,
      });
      result.set(row.character_tag_id, bucket);
    }

    return result;
  }

  private buildPagination(page: number, limit: number, total: number): DanbooruBrowserPagination {
    return {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }
}

export const danbooruBrowserService = new DanbooruBrowserService();
