export type DanbooruSearchMatchKind = 'exact' | 'name' | 'translation' | 'alias' | 'description'
export type DanbooruBrowserSection = 'tags' | 'artists' | 'characters'
export type DanbooruBrowserRelatedTagCategory = 'general' | 'artist' | 'copyright' | 'character' | 'meta'

export interface DanbooruBrowserTreeNode {
  id: string
  label: string
  description?: string | null
  translatedLabel?: string | null
  translatedDescription?: string | null
  parentId: string | null
  section: DanbooruBrowserSection
  count: number
  directCount?: number
  filter?: {
    categoryCode?: number
    taxonomyNodeId?: number
    copyrightTagId?: number
  }
}

export interface DanbooruBrowserPagination {
  page: number
  limit: number
  total: number
  totalPages: number
}

export interface DanbooruBrowserDatabaseInfo {
  available: boolean
  outdatedSchema?: boolean
  /** Server file-system locations: only sent to admins (or the local owner before any account exists). */
  path?: string
  expectedPath?: string
  expectedDirectory?: string
  downloadUrl: string
  filePatterns: string[]
  matchedBy: 'configured' | 'managed' | 'default' | 'discovered' | 'missing'
}

export interface DanbooruInstallationStatus {
  phase: 'idle' | 'checking' | 'downloading' | 'validating' | 'completed' | 'error'
  downloadedBytes: number
  totalBytes: number
  error: string | null
  canInstall: boolean
  installedVersion: string | null
  installedRevision: string | null
  latestVersion: string | null
  latestSize: number | null
  updateAvailable: boolean
  releaseError: string | null
}

export interface DanbooruBrowserSummary {
  /** Admin-only, like the path fields of `database`. */
  dbPath?: string
  database: DanbooruBrowserDatabaseInfo
  counts: {
    tags: number
    artists: number
    characters: number
  }
  tree: DanbooruBrowserTreeNode[]
}

export interface DanbooruBrowserTagRecord {
  categoryName?: string
  match?: DanbooruSearchMatchKind
  matchedAlias?: string | null
  id: number
  name: string
  displayName: string
  translatedName?: string | null
  description?: string | null
  descriptionEn?: string | null
  normalizedName: string
  usageCount: number
}

export interface DanbooruBrowserArtistRecord {
  match?: DanbooruSearchMatchKind
  matchedAlias?: string | null
  tagId: number
  name: string
  displayName: string
  translatedName?: string | null
  description?: string | null
  descriptionEn?: string | null
  normalizedName: string
  worksCount: number
  danbooruUrl: string
}

export interface DanbooruBrowserRelatedTagRecord {
  id: number
  name: string
  displayName: string
  translatedName?: string | null
  categoryName: string
  usageCount: number
  score: number | null
}

export interface DanbooruBrowserCopyrightRecord {
  tagId: number
  name: string
  displayName: string
  translatedName?: string | null
  confidence: number
  isPrimary: boolean
}

export interface DanbooruBrowserCharacterImageRecord {
  fileName: string
  url: string
}

export interface DanbooruBrowserCharacterRecord {
  match?: DanbooruSearchMatchKind
  matchedAlias?: string | null
  tagId: number
  name: string
  displayName: string
  translatedName?: string | null
  description?: string | null
  descriptionEn?: string | null
  normalizedName: string
  worksCount: number
  copyrights: DanbooruBrowserCopyrightRecord[]
  relatedTags: DanbooruBrowserRelatedTagRecord[]
  images: DanbooruBrowserCharacterImageRecord[]
  danbooruUrl: string
}

export interface DanbooruBrowserListPayload<T> {
  items: T[]
  pagination: DanbooruBrowserPagination
}
