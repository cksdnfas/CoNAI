import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { runtimePaths } from '../../config/runtimePaths'
import { deleteFile } from '../../utils/recycleBin'
import { exclusiveWrites, writeMediaFileWithUniqueName } from '../../utils/mediaFileNames'
import { getDateFolder, normalizeRelativePath } from '../../utils/mediaStoragePaths'
import { isPathStrictlyInside } from '../../utils/pathResolver'

export type ImageApiSvgRecord = {
  /** Path relative to `runtimePaths.uploadsDir`, always under `API/svg/`. */
  path: string
  file_name: string
  size_bytes: number
  sha256: string
}

function svgRootDir() {
  return path.resolve(runtimePaths.uploadsDir, 'API', 'svg')
}

/** Save a model-generated SVG file beside the flattened PNG preview under `uploads/API/svg/YYYY-MM-DD/`. */
export async function saveImageApiSvg(buffer: Buffer, requestedName?: string): Promise<ImageApiSvgRecord> {
  const dateFolder = getDateFolder()
  const directory = path.join(svgRootDir(), dateFolder)
  await fs.promises.mkdir(directory, { recursive: true })
  const fullPath = await writeMediaFileWithUniqueName(
    { directory, extension: 'svg', kind: 'generated', requestedName, engine: 'image_api' },
    exclusiveWrites.bytes(buffer),
  )
  return {
    path: normalizeRelativePath(fullPath, runtimePaths.uploadsDir),
    file_name: path.basename(fullPath),
    size_bytes: buffer.byteLength,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
  }
}

/** Parse the `image_api_svg` record from a history row's JSON metadata, or null when absent/invalid. */
export function parseImageApiSvgMetadata(metadataJson: string | null | undefined): ImageApiSvgRecord | null {
  if (!metadataJson) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(metadataJson)
  } catch {
    return null
  }
  const svg = parsed && typeof parsed === 'object' ? (parsed as { image_api_svg?: unknown }).image_api_svg : null
  if (!svg || typeof svg !== 'object') return null
  const record = svg as Record<string, unknown>
  if (typeof record.path !== 'string' || !record.path.trim() || typeof record.file_name !== 'string' || !record.file_name.trim()) {
    return null
  }
  return {
    path: record.path,
    file_name: record.file_name,
    size_bytes: typeof record.size_bytes === 'number' && Number.isFinite(record.size_bytes) ? record.size_bytes : 0,
    sha256: typeof record.sha256 === 'string' ? record.sha256 : '',
  }
}

/** Resolve one stored SVG record to an existing absolute path strictly inside `uploads/API/svg/`. */
export function resolveImageApiSvgAbsolutePath(record: ImageApiSvgRecord | null | undefined): string | null {
  if (!record?.path) return null
  const root = svgRootDir()
  const segments = record.path.split(/[\\/]+/).filter(Boolean)
  const resolved = path.resolve(runtimePaths.uploadsDir, ...segments)
  if (!isPathStrictlyInside(root, resolved)) return null
  try {
    return fs.statSync(resolved).isFile() ? resolved : null
  } catch {
    return null
  }
}

/**
 * Remove the sidecar SVG of a history row deleted with its files: into the RecycleBin (as a library file, without
 * library restore data) when delete protection is on, otherwise for good. Resolves the bin name when it was binned.
 */
export async function deleteImageApiSvg(metadataJson: string | null | undefined, useRecycleBin: boolean): Promise<string | undefined> {
  const absolutePath = resolveImageApiSvgAbsolutePath(parseImageApiSvgMetadata(metadataJson))
  if (!absolutePath) return undefined
  try {
    const binPath = await deleteFile(absolutePath, useRecycleBin, 'library')
    return binPath ? path.basename(binPath) : undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}
