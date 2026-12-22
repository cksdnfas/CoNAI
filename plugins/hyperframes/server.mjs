import { AsyncLocalStorage } from 'node:async_hooks'
import { languageFrom, t } from './lang.mjs'
import { validateProject, assetName, assetPath, reference, MAX_DOCUMENT, starter } from './project.mjs'
import { renderProject, rendererStatus, cleanupInterruptedRenders, originalOf, NOT_FOUND } from './render.mjs'
import { projectCatalog } from './catalog.mjs'
import { rendererInstaller } from './installer.mjs'

// The language of the request being answered: the page names its own, a model's tool call has none and reads Korean.
const language = new AsyncLocalStorage()
languageFrom(() => language.getStore())

function textResult(result) {
  const text = result?.content?.filter(p => p.type === 'text').map(p => p.text).join('\n') ?? ''
  if (result?.isError) throw new Error(text || t({ ko: '앱 도구 실행에 실패했어.', en: 'An app tool failed.' }))
  try { return JSON.parse(text) } catch { throw new Error(text.slice(0, 1000) || t({ ko: '앱 도구 결과가 없어.', en: 'An app tool gave no result.' })) }
}
const objectSchema = properties => ({ type: 'object', properties, additionalProperties: false })
const idSchema = { type: 'string', pattern: '^[a-f0-9]{32}$' }
const revisionSchema = { type: 'string', pattern: '^[a-f0-9]{64}$' }
const languageSchema = { type: 'string', enum: ['ko', 'en'], description: 'Set by the HyperFrames page only: the language of its messages' }
const requestSchema = { type: 'string', minLength: 8, maxLength: 80, pattern: '^[a-zA-Z0-9_-]+$' }
function fileId(id) { if (!/^[a-f0-9]{32}$/.test(id)) throw new Error(t({ ko: '파일 ID를 확인해줘.', en: 'Check the file ID.' })); return id }
const NAME_TAKEN = /^같은 이름의 항목이 있어/
function requestId(id) { if (!/^[a-zA-Z0-9_-]{8,80}$/.test(id)) throw new Error(t({ ko: '재시도에 사용할 requestId가 필요해.', en: 'A requestId for retries is needed.' })); return id }

export async function activate(conai) {
  await cleanupInterruptedRenders(conai.dataDir)
  const catalog = projectCatalog(conai.db)
  const installer = rendererInstaller(conai.dataDir)
  // Installing downloads npm packages that then run on the host, so only administrators may start or cancel it.
  const requireAdmin = account => { if (account?.type !== 'admin') throw new Error(t({ ko: '렌더러 설치는 관리자만 할 수 있어.', en: 'Only an administrator can install the renderer.' })) }
  const status = async account => ({ ...await rendererStatus(conai.dataDir), install: installer.snapshot(), canInstall: account?.type === 'admin' })
  const call = async (name, args) => textResult(await conai.tools.call(name, args))
  async function readProject(id, expectedRevision) {
    fileId(id)
    let text = '', offset = 0, revision
    do {
      let part
      try {
        part = await call('read_file_text', { file_id: id, offset, limit: 16000, source: 'original', ...(revision || expectedRevision ? { revision: revision ?? expectedRevision } : {}) })
      } catch (error) {
        // The native MCP contract currently carries errors as text. Only its exact not-found
        // response takes a project off the list; permission/network/revision failures keep it there.
        if (error.message === NOT_FOUND) catalog.missing(id)
        throw error
      }
      if (!revision) revision = part.revision
      text += part.text
      if (new TextEncoder().encode(text).length > MAX_DOCUMENT) throw new Error(t({ ko: '프로젝트가 64KB를 넘었어.', en: 'The project is over 64 KB.' }))
      offset = part.nextOffset
    } while (offset !== null && offset !== undefined)
    const saved = { fileId: id, revision, project: validateProject(text) }
    catalog.remember(saved)
    return saved
  }
  async function bindAssets(assets) {
    if (!Array.isArray(assets) || assets.length > 24) throw new Error(t({ ko: '소재는 24개까지 선택해줘.', en: 'Choose up to 24 assets.' }))
    const result = []
    for (const a of assets) {
      const ref = reference(a.reference), media = await originalOf(conai, assets, { ...a, reference: ref })
      if (a.fingerprint && a.fingerprint !== media.fingerprint) throw new Error(t({ ko: `소재 ‘${assetName(assets, a)}’의 원본이 바뀌었어. 다시 골라줘.`, en: `‘${assetName(assets, a)}’ has changed. Choose it again.` }))
      result.push({ id: a.id, reference: ref, ...(a.label ? { label: a.label } : {}), fingerprint: media.fingerprint, mimeType: media.mimeType, path: assetPath(a.id, media.mimeType) })
    }
    return result
  }
  /** The ids of the assets whose original cannot be read now. */
  async function lostAssets(assets) {
    if (!Array.isArray(assets) || assets.length > 24) throw new Error(t({ ko: '소재는 24개까지 선택해줘.', en: 'Choose up to 24 assets.' }))
    const lost = await Promise.all(assets.map(asset => conai.media.resolve(reference(asset.reference)).then(() => false, () => true)))
    return assets.filter((asset, index) => lost[index]).map(asset => asset.id)
  }
  /** The file store's HyperFrames folder: its id, null when a file has that name, undefined when there is none. */
  async function findProjectFolder() {
    for (let offset = 0; offset !== null;) {
      const page = await call('list_files', { offset, limit: 100 })
      const folder = page.entries.find(entry => entry.name.toLowerCase() === 'hyperframes') // the file store ignores case in names
      if (folder) return folder.kind === 'folder' ? folder.id : null
      if (page.entries.at(-1)?.kind !== 'folder') break // folders come first
      offset = page.nextOffset
    }
  }
  /** New projects go into that folder; ones an older version saved at the top level stay there. */
  async function projectFolder() {
    const found = await findProjectFolder()
    if (found !== undefined) return found
    try { return (await call('create_file_folder', { name: 'HyperFrames' })).id } catch (error) {
      if (!NAME_TAKEN.test(error.message)) throw error
      return findProjectFolder() // another save made it in the meantime
    }
  }
  /** "제목.json", or "제목 (2).json" when the name is taken. */
  async function writeNewProject(title, text) {
    const safe = title.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '')
    let name = ''
    for (const character of safe) { if (Buffer.byteLength(name + character) > 120) break; name += character }
    const parent_id = await projectFolder()
    for (let copy = 1; ; copy++) {
      try { return await call('write_text_file', { name: `${name || t({ ko: '영상', en: 'Video' })}${copy > 1 ? ` (${copy})` : ''}.json`, text, overwrite: false, ...(parent_id ? { parent_id } : {}) }) }
      catch (error) { if (!NAME_TAKEN.test(error.message) || copy >= 200) throw error }
    }
  }
  async function saveProject(args, { account }) {
    requestId(args.requestId)
    const project = validateProject(args.document)
    const request = args.fileId ? null : catalog.requestKey(account, args.requestId, JSON.stringify(project)), already = request && catalog.createdBy(request)
    if (already) return readProject(already) // a retry of a save whose answer was lost
    project.assets = await bindAssets(project.assets)
    const text = JSON.stringify(project, null, 2)
    validateProject(text)
    let saved
    if (args.fileId) {
      fileId(args.fileId)
      if (!/^[a-f0-9]{64}$/.test(args.revision)) throw new Error(t({ ko: '수정할 파일의 최신 revision이 필요해.', en: 'The latest revision of the file is needed.' }))
      await readProject(args.fileId, args.revision)
      saved = await call('update_file_text', { file_id: args.fileId, text, expected_revision: args.revision })
    } else {
      saved = await writeNewProject(project.title, text)
    }
    const result = { fileId: saved.id, revision: saved.revision, project }
    catalog.remember(result)
    if (request) catalog.created(saved.id, request)
    return result
  }
  async function startRender(args, { account }) {
    requestId(args.requestId)
    if (!/^[a-f0-9]{64}$/.test(args.revision)) throw new Error(t({ ko: '저장한 프로젝트의 revision이 필요해.', en: 'The revision of the saved project is needed.' }))
    const saved = await readProject(args.fileId, args.revision)
    const input = { ...saved, preview: args.preview === true, language: args.language }
    const job = await conai.jobs.start({ requestId: args.requestId, data: input })
    catalog.started(input, job.jobId, account)
    return job
  }
  async function listProjects(args) {
    await call('list_files', { limit: 1 }) // Recheck native shared-file access before returning index data.
    // The list never offers a project that cannot open: one whose file is gone hides, and shows again once the file is back.
    const check = async ids => {
      const gone = await Promise.all(ids.map(id => call('get_file_info', { file_id: id }).then(() => false, error => error.message === NOT_FOUND)))
      return ids.map((id, index) => ({ id, gone: gone[index] }))
    }
    let hidden
    do {
      hidden = await check(catalog.hidden())
      for (const { id, gone } of hidden) catalog.missing(id, gone)
    } while (hidden.length && !hidden.some(item => item.gone)) // a restored folder can hold more than one batch
    for (;;) {
      const page = catalog.list(args), missing = (await check(page.items.map(item => item.fileId))).filter(item => item.gone)
      if (!missing.length) return page
      for (const { id } of missing) catalog.missing(id)
    }
  }
  async function history(id, account) {
    await call('get_file_info', { file_id: fileId(id) })
    for (const item of catalog.history(id, account)) if (['queued', 'running'].includes(item.status)) await jobStatus(item.jobId, account)
    return { items: catalog.history(id, account) }
  }
  async function jobStatus(jobId, account) {
    let job
    try { job = await conai.jobs.get(jobId) } catch (error) {
      // The host forgets a job after a day; one that never reported its end was cut off by a restart.
      const item = [404, 410].includes(error.status) ? catalog.lost(jobId, account, t({ ko: '출력이 끝나기 전에 중단됐어.', en: 'The render was interrupted.' })) : null
      if (!item) throw error
      return item
    }
    catalog.finished(jobId, job.status, { hash: job.result?.compositeHash, error: job.status === 'failed' ? job.error : null })
    return job
  }
  const guide = () => ({
    workflow: 'Search existing CoNAI media first. Use search_images (media_type image/video/animated, prompt search, group_id), search_images_by_tags, or search_images_by_meaning (only if embeddings are available); search_files for shared files and list_audio_candidates for audio. Inspect candidates with get_image_metadata/view_images/view_media_frames when available. Never invent IDs, paths, URLs or visual content. inspect_assets binds chosen IDs to immutable source fingerprints and returns exact local asset paths. Build a HyperFrames JSON document and save_project. Revisions are mandatory for edits and renders. render returns a durable jobId immediately; use job_status/cancel_render. Report success only after completed. Outputs go into the native library.',
    project: starter('영상 제목'),
    management: 'list_projects searches indexed projects by title and stage (draft/completed/archived). read_project registers older files in the index; search_files can discover older HyperFrames JSON files. Rename or change stage through save_project with the current revision. Duplicate by saving a document with a new requestId and no fileId. project_history returns your latest 20 output references per project. Files are shared; job history is account-scoped. Stage is an editorial label, not proof of a successful render.',
    authoring: 'HTML composition must have data-composition-id="main", data-start="0", data-duration equal to project.duration, data-width and data-height. Mark timed scenes with class="clip", data-start, data-duration and data-track-index. Use local asset.path values in img/video/audio src. Use muted playsinline on video when its audio is not wanted. Available animation library: vendor/gsap.min.js; create a paused GSAP timeline and set window.__timelines={main:timeline}. No external URLs, imports, package installs or credentials: a render uses only files of the project. Fonts include Noto Sans CJK KR. Keep projects <=64KB, 24 assets, 120s, 1080p, 24/30fps. Keep code in html, media references in assets. A media source must be selected again when its fingerprint changes. Optional scenes [{asset, seconds, caption}] is the editor storyboard; the page rebuilds html from it only when the user asks, so when you change scene order or timing in html, update scenes to match or omit them. A scene may also carry motion (zoom-in default, zoom-out, pan-left, pan-right, none), transition (0-2 seconds of cross-fade from the scene before) and captionPosition (center default, top, bottom); project.style {captionSize 3-25 (percent of the short side), accent "#rrggbb", musicVolume 0-1} applies to html built from scenes. Give each asset a short label (<=40 characters): the user refers to sources by that name. When you write html yourself, expose the values the user is likely to tune as project.controls, at most 12: {id, label, type:"range", min, max, step, value, unit?} | {id, label, type:"toggle", value:true|false} | {id, label, type:"color", value:"#rrggbb"}. Each is the CSS custom property --<id> on :root (a toggle is 1 or 0, a range is a bare number: write calc(var(--speed) * 1s)); read it in CSS with var(--id) or in script with getComputedStyle(document.documentElement).getPropertyValue("--id"). Saving writes the current values into a <style id="hf-controls"> block in html, so never hard-code a value that has a control and never write that block yourself.',
    sourceExamples: [{ id: 'photo', reference: { source: 'library', compositeHash: '<hash returned by search_images>' } }, { id: 'clip', reference: { source: 'files', fileId: '<id returned by search_files>' } }, { id: 'music', reference: { source: 'audio', candidateId: '<id returned by list_audio_candidates>' } }],
  })
  const definitions = [
    { name: 'list_projects', description: 'Search saved HyperFrames projects, newest first, 20 per page. Archived projects are hidden by default. Documents stay in shared files; read_project registers legacy files.', scope: 'read', inputSchema: objectSchema({ query: { type: 'string', maxLength: 100 }, stage: { type: 'string', enum: ['active', 'all', 'draft', 'completed', 'archived'] }, offset: { type: 'integer', minimum: 0, maximum: 1000000 } }), handler: listProjects },
    { name: 'project_history', description: 'Read your latest 20 rendering jobs and saved output references for a HyperFrames project. Use job_status for live state; library output remains available after job expiry.', scope: 'read', inputSchema: { ...objectSchema({ fileId: idSchema }), required: ['fileId'] }, handler: (args, context) => history(args.fileId, context.account) },
    { name: 'guide', description: 'Read the HyperFrames project format, local media search workflow, rendering limits and HTML animation example before creating/editing a video.', scope: 'read', inputSchema: objectSchema({}), handler: guide },
    { name: 'inspect_assets', description: 'Validate chosen INTERNAL image/video/audio IDs and return exact asset paths and source fingerprints for a HyperFrames project. Search with native search_images/search_files first; this does not copy or modify originals.', scope: 'read', inputSchema: { ...objectSchema({ assets: { type: 'array', maxItems: 24, items: { type: 'object', properties: { id: { type: 'string' }, reference: { type: 'object' } }, required: ['id', 'reference'] } } }), required: ['assets'] }, handler: async args => ({ assets: await bindAssets(args.assets) }) },
    { name: 'read_project', description: 'Read a saved HyperFrames JSON project and its revision from the native shared file store.', scope: 'read', inputSchema: { ...objectSchema({ fileId: idSchema }), required: ['fileId'] }, handler: args => readProject(args.fileId) },
    { name: 'save_project', description: 'Save a validated HyperFrames document to shared files, binding its internal media sources. Pass fileId and revision for conflict-safe edits. New documents require a unique stable requestId; never overwrite another project.', scope: 'organize', inputSchema: { ...objectSchema({ document: { type: 'string', maxLength: MAX_DOCUMENT }, fileId: idSchema, revision: revisionSchema, requestId: requestSchema, language: languageSchema }), required: ['document', 'requestId'] }, handler: saveProject },
    { name: 'render', description: 'Render a SAVED HyperFrames project with its exact revision and internal media. Returns a durable jobId, NOT a completed video. Reuse requestId only for an identical retry. Preview uses draft quality. Read job_status for completion, library result and source provenance.', scope: 'generate', inputSchema: { ...objectSchema({ fileId: idSchema, revision: revisionSchema, requestId: requestSchema, preview: { type: 'boolean' }, language: languageSchema }), required: ['fileId', 'revision', 'requestId'] }, handler: startRender },
    { name: 'job_status', description: 'Read your HyperFrames render progress, errors, result library hash and source references. Does not restart failed renders.', scope: 'read', inputSchema: { ...objectSchema({ jobId: { type: 'string', format: 'uuid' } }), required: ['jobId'] }, handler: (args, context) => jobStatus(args.jobId, context.account) },
    { name: 'cancel_render', description: 'Cancel your running HyperFrames render. Does not delete already saved library output.', scope: 'generate', inputSchema: { ...objectSchema({ jobId: { type: 'string', format: 'uuid' } }), required: ['jobId'] }, handler: args => conai.jobs.cancel(args.jobId) },
    { name: 'renderer_status', description: 'Check whether the HyperFrames renderer can run: a Chromium browser on the host and the installed renderer package, plus the progress of a renderer install.', scope: 'read', inputSchema: objectSchema({}), handler: (args, context) => status(context.account) },
    { name: 'install_renderer', description: 'Install the HyperFrames renderer package with npm into the plugin data folder (a few minutes, needs network and npm). Returns at once without a job ID (task_wait cannot wait on it): do not poll, tell the user it is installing and check renderer_status once in a later turn. Administrators only.', scope: 'configure', inputSchema: objectSchema({ language: languageSchema }), handler: async (args, context) => {
      requireAdmin(context.account)
      // Installing replaces the renderer folder, which a running render is using.
      if ((await rendererStatus(conai.dataDir)).package.ok) throw new Error(t({ ko: '렌더러 패키지는 이미 설치돼 있어.', en: 'The renderer is already installed.' }))
      return installer.start()
    } },
    { name: 'cancel_renderer_install', description: 'Cancel a running HyperFrames renderer install. Administrators only.', scope: 'configure', inputSchema: objectSchema({ language: languageSchema }), handler: (args, context) => { requireAdmin(context.account); return installer.cancel() } },
  ]
  for (const definition of definitions) conai.tools.register({ ...definition, handler: (args, context) => language.run(args.language, () => definition.handler(args, context)) })
  conai.onRequest(({ body, account }) => language.run(body?.language, async () => {
    // Page requests are read-only. Mutations use app.call (the account's permissions and request-ID idempotency); assistant review comes from the commit-tier page actions.
    if (body?.op === 'guide') return guide()
    if (body?.op === 'status') return status(account)
    if (body?.op === 'read') return readProject(body.fileId)
    if (body?.op === 'inspect') return { assets: await bindAssets(body.assets) }
    if (body?.op === 'lost') return { lost: await lostAssets(body.assets) }
    if (body?.op === 'list') return listProjects({ query: body.query, stage: body.stage, offset: body.offset })
    if (body?.op === 'history') return history(body.fileId, account)
    if (body?.op === 'job') return jobStatus(body.jobId, account)
    throw new Error(t({ ko: '지원하지 않는 요청이야.', en: 'This request is not supported.' }))
  }))
  conai.onJob((input, context) => language.run(input.language, async () => {
    catalog.started(input, context.jobId, context.account, 'running')
    try {
      const result = await renderProject(conai, input, context)
      catalog.finished(context.jobId, 'completed', { hash: result.compositeHash })
      return result
    } catch (error) {
      catalog.finished(context.jobId, context.signal.aborted ? 'cancelled' : 'failed', { error: context.signal.aborted ? null : error?.message })
      throw error
    }
  }))
}
