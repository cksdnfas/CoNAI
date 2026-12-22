import { connectPlugin } from './conai-plugin.js'
import { environments, topics } from './guide.js'

const $ = (id) => document.getElementById(id)
const esc = (value) => String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch])
const instancesPath = '/api/agent-pc/instances'
const pcPath = (id) => `${instancesPath}/${encodeURIComponent(id)}`
const maxPcs = 12
const returnToRoutines = 'conai.agent-pc.routines'
const state = {
  instances: [],
  activeId: null,
  tab: 'display',
  topic: 'compose',
  draft: null,
  models: null,
  modelError: null,
  probes: new Map(),
  frameId: null,
  folder: '',
  files: [],
  truncated: false,
  routines: [],
  routinePages: [],
  nextBefore: null,
  busy: false,
  revision: 0,
}
const activeInstance = () => state.instances.find((item) => item.id === state.activeId)
const creating = () => state.draft?.id === null
let api
let listRequest
let unsubscribeRoutines

async function call(path, init) {
  const response = await api.app.fetch(path, init)
  const body = await response.json().catch(() => null)
  if (!response.ok || !body?.success) {
    let message = body?.error?.message || body?.error || body?.message || `요청에 실패했어. (HTTP ${response.status})`
    if (path.startsWith(instancesPath)) {
      if (/fetch failed|ECONNREFUSED|ENOTFOUND/i.test(message)) message = 'PC 실행 상태와 주소, 포트를 확인해 줘.'
      if (/Unauthorized/i.test(message)) message = '연결 설정에서 MCP 토큰을 다시 등록해 줘.'
      if (response.status === 413) message = '파일당 50 MiB까지 전송할 수 있어.'
    }
    throw Object.assign(new Error(message), { status: response.status })
  }
  return body.data
}

const jsonInit = (method, payload) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
})

function status(tab, message = '', kind = '') {
  const el = $(`status-${tab}`)
  if (!el) return
  el.textContent = message
  el.className = `status ${kind}`
}

function formatDate(iso) {
  if (!iso) return '—'
  const value = new Date(iso)
  if (!Number.isFinite(value.getTime())) return '—'
  return value.toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

function publishSnapshot() {
  const revision = String(++state.revision)
  api.publish({
    revision,
    dirty: Boolean(state.draft?.dirty),
    data: {
      tab: state.tab,
      activeInstanceId: state.activeId,
      creating: state.tab === 'setup' && creating(),
      instances: state.instances.map((item) => {
        const probe = state.probes.get(item.id)
        return {
          id: item.id,
          name: item.name,
          mcpRegistered: item.mcp.registered,
          mcpState: item.mcp.status?.state ?? 'unregistered',
          mcpToolCount: item.mcp.status?.tools?.length ?? 0,
          profileId: item.profile?.id ?? null,
          profileName: item.profile?.name ?? null,
          ...(probe && { checkedAt: probe.checkedAt, displayOk: probe.display.ok, mcpHealthOk: probe.mcpHealth.ok }),
        }
      }),
      ...(state.tab === 'guide' && { topic: state.topic }),
      ...(state.tab === 'files' && { folder: state.folder, entryCount: state.files.length, truncated: state.truncated }),
      ...(state.tab === 'routines' && {
        routinePage: state.routinePages.length + 1,
        routineCount: state.routines.length,
        hasMore: Boolean(state.nextBefore),
        routines: state.routines.slice(0, 12).map(({ id, name, status, running, nextRunAt, lastResult }) =>
          ({ id, name, status, running, nextRunAt, lastResult })),
      }),
    },
  })
}

function mcpStatus(pc) {
  if (!pc.mcp.registered) return ['MCP 미등록', '']
  if (!pc.mcp.enabled) return ['MCP 꺼짐', 'warn']
  if (state.probes.get(pc.id)?.mcpHealth.ok === false) return ['MCP 응답 없음', 'destructive']
  const info = pc.mcp.status
  if (info?.state === 'error') return ['MCP 연결 오류', 'destructive']
  if (info?.state !== 'ready') return ['MCP 대기 중', 'warn']
  const count = info.tools.filter((tool) => tool.enabled).length
  return count ? [`도구 ${count}개`, 'ok'] : ['사용할 도구 없음', 'warn']
}

function renderPcMenu() {
  const current = activeInstance()
  $('pc-picker').hidden = !current
  if (!current) return
  $('pc-name').textContent = current.name
  $('pc-picker').title = `${current.name} (${current.id}) · PC 선택`
  $('pc-picker').setAttribute('aria-label', `PC 선택, 현재 ${current.name}`)
  $('pc-count').textContent = `${state.instances.length} / ${maxPcs}`
  $('btn-add-pc').disabled = state.instances.length >= maxPcs
  $('pc-list').innerHTML = state.instances.map((pc) => {
    const [text, cls] = state.probes.get(pc.id)?.display.ok === false ? ['화면 오류', 'destructive'] : mcpStatus(pc)
    return `<button type="button" class="conai-nav-item" data-pc-id="${esc(pc.id)}" ${pc.id === state.activeId ? 'aria-current="true"' : ''}>
      <span class="conai-row-main"><span class="conai-row-title">${esc(pc.name)}</span><span class="conai-row-meta">${esc(pc.id)}</span></span>
      <span class="badge dot ${cls}">${text}</span>
    </button>`
  }).join('')
}

function renderHeader() {
  const pc = activeInstance()
  $('header').hidden = !pc && state.tab === 'display'
  $('tab-display').textContent = pc ? '원격 화면' : '시작하기'
  $('tab-setup').textContent = pc ? (creating() ? 'PC 추가' : '연결 설정') : 'PC 연결'
  $('tab-files').hidden = $('tab-routines').hidden = !pc
  for (const button of $('tabs').children) {
    const selected = button.dataset.tab === state.tab
    button.setAttribute('aria-selected', String(selected))
    button.tabIndex = selected ? 0 : -1
    $(button.getAttribute('aria-controls')).hidden = !selected
  }
  $('display-actions').hidden = !pc || state.tab !== 'display'
  renderPcMenu()
}

function ask(title, description, action, onConfirm) {
  const dialog = $('confirm-dialog')
  $('confirm-title').textContent = title
  $('confirm-desc').textContent = description
  $('confirm-ok').textContent = action
  dialog.returnValue = ''
  dialog.onclose = () => {
    if (dialog.returnValue === 'confirm') onConfirm()
  }
  dialog.showModal()
}

function discardDraft() {
  state.draft = null
  $('setup-form').reset()
  $('f-mcp-token').value = $('f-vnc-password').value = ''
  status('setup')
}

function replaceDraft(next) {
  if (!state.draft?.dirty) return next()
  ask('입력한 내용을 버릴까?', '저장하지 않은 연결 정보와 인증 정보가 사라져.', '버리기', next)
}

function selectInstance(id) {
  if (state.activeId === id && !creating()) return
  discardDraft()
  state.activeId = id
  state.folder = ''
  state.files = []
  state.truncated = false
  $('file-search').value = ''
  state.routines = []
  $('display-frame').removeAttribute('src')
  state.frameId = null
  for (const tab of ['display', 'files', 'routines']) status(tab)
}

function switchTab(tab, topic, reload = false) {
  const pc = activeInstance()
  let ready
  if (!pc && (tab === 'files' || tab === 'routines')) tab = 'display'
  state.tab = tab
  listRequest?.abort()
  unsubscribeRoutines?.()
  unsubscribeRoutines = null
  if (tab === 'setup' && !state.draft) fillSetupForm(pc)
  renderHeader()
  if (tab === 'display') {
    $('display-empty').hidden = Boolean(pc)
    $('display-shell').hidden = !pc
    if (pc) renderDisplay(pc, reload)
  }
  if (tab === 'files') void refreshFiles()
  if (tab === 'routines') {
    state.routinePages = []
    state.routines = []
    state.nextBefore = null
    $('routines-list').replaceChildren()
    ready = refreshRoutines()
    if (pc.profile) unsubscribeRoutines = api.events.on('chat.routine.changed', () => void refreshRoutines())
  }
  if (tab === 'guide') renderGuide(topic ?? state.topic)
  publishSnapshot()
  return ready
}

function displayIframeUrl(pc, reload = false) {
  // KasmVNC needs the entire proxy subpath for the WebSocket.
  const path = `${pc.displayPath.replace(/^\/+/, '')}websockify`
  const params = new URLSearchParams({ autoconnect: '1', resize: 'remote', path })
  if (reload) params.set('_r', String(Date.now()))
  return `${pc.displayPath}?${params}`
}

function renderConnection(pc) {
  const probe = state.probes.get(pc.id)
  const display = probe?.display
  const [mcpText, mcpClass] = mcpStatus(pc)
  const screenText = !display ? '화면 미확인' : display.ok ? '화면 응답 정상' : '화면 오류'
  const screenClass = !display ? '' : display.ok ? 'ok' : 'destructive'
  $('display-status').className = `badge dot ${screenClass}`
  $('display-status').textContent = screenText
  $('mcp-status').className = `badge dot ${mcpClass}`
  $('mcp-status').textContent = mcpText
  $('btn-profile').textContent = pc.profile?.name ?? '프로필 연결'
  $('btn-profile').title = pc.profile ? '프로필 설정 열기' : '연결 설정 열기'
  $('btn-open-chat').hidden = !pc.profile?.enabled || state.modelError?.status === 403
  $('screen-error').hidden = display?.ok !== false
  $('display-frame').hidden = display?.ok === false
  $('screen-reason').textContent = display?.error ?? ''
  if (state.draft?.id !== pc.id) return
  const profile = pc.profile
  const profileText = !profile ? '미연결' : !profile.enabled ? '사용 안 함' : profile.skillLinked ? 'EGO 스킬 연결됨' : 'EGO 스킬 미연결'
  const mcpError = probe?.mcpHealth.error
  const commonError = display?.error && display.error === mcpError
  $('summary-kv').innerHTML = `
    <dt>원격 화면</dt><dd><span class="badge dot ${screenClass}">${screenText}</span> ${commonError ? '' : esc(display?.error)}</dd>
    <dt>외부 MCP</dt><dd><span class="badge dot ${mcpClass}">${mcpText}</span> ${commonError ? '' : esc(mcpError)}</dd>
    <dt>채팅 프로필</dt><dd>${profileText}${profile ? `<button type="button" class="ghost" data-open="/chat/profiles?profile=${profile.id}">프로필 편집</button>` : ''}</dd>
    ${probe ? `<dt>최근 확인</dt><dd>${formatDate(probe.checkedAt)}</dd>` : ''}
    ${commonError ? `<dt>연결 오류</dt><dd>${esc(mcpError)}</dd>` : ''}
  `
}

function renderDisplay(pc, reload = false) {
  $('btn-open-tab').href = displayIframeUrl(pc)
  renderConnection(pc)
  if (!reload && state.frameId === pc.id) return
  state.frameId = pc.id
  $('display-frame').src = displayIframeUrl(pc, reload)
  if (reload || !state.probes.has(pc.id)) void checkCurrent()
}

async function runCheck(id) {
  const pc = state.instances.find((entry) => entry.id === id)
  if (!pc) throw new Error('연결할 PC를 선택해 줘.')
  const probe = await call(`${pcPath(id)}/check`, { method: 'POST' })
  if (!state.instances.includes(pc)) return
  const recovered = state.probes.get(id)?.display.ok === false && probe.display.ok
  state.probes.set(id, probe)
  pc.mcp.status = probe.externalMcp
  if (id === state.activeId) renderConnection(pc)
  if (recovered && state.frameId === id) $('display-frame').src = displayIframeUrl(pc, true)
  renderPcMenu()
  publishSnapshot()
  return probe
}

async function checkCurrent() {
  const id = state.activeId
  const tab = state.tab
  status(tab, '저장된 연결을 확인하는 중…')
  $('btn-check-header').disabled = $('btn-check-setup').disabled = true
  try {
    const probe = await runCheck(id)
    if (probe && id === state.activeId) {
      const showMcpError = tab === 'display' && probe.display.error !== probe.mcpHealth.error
      status(tab, showMcpError ? probe.mcpHealth.error ?? '' : '', 'error')
    }
  } catch (error) {
    if (id === state.activeId) status(tab, error.message, 'error')
  } finally {
    $('btn-check-header').disabled = $('btn-check-setup').disabled = false
  }
}

function nextSuggestedId() {
  const used = new Set(state.instances.map((item) => item.id))
  for (let i = 1; i <= maxPcs; i++) {
    const id = i === 1 ? 'agentpc' : `agentpc${i}`
    if (!used.has(id)) return id
  }
  return ''
}

function syncOptions() {
  for (const key of ['mcp', 'profile']) {
    const off = !$(`f-opt-${key}`).checked
    const fields = $(`opt-${key}-detail`)
    fields.disabled = fields.hidden = off
  }
  $('token-field').hidden = !$('f-opt-mcp').checked
  $('btn-save-setup').hidden = !$('f-opt-mcp').checked && !$('f-opt-profile').checked
  $('btn-save-only').classList.toggle('primary', $('btn-save-setup').hidden)
}

function renderModelOptions() {
  const keep = !creating() && activeInstance()?.profile
  const models = state.models?.filter((model) => model.model) ?? []
  const noAccess = state.modelError?.status === 403
  const missing = !keep && state.models !== null && !models.length
  const notice = noAccess ? '채팅 활성화 상태와 접근 권한을 확인해 줘.'
    : state.modelError ? '채팅 모델을 불러오지 못했어.'
    : missing ? '전용 프로필을 만들려면 먼저 채팅 모델을 추가해 줘.' : ''
  $('model-notice').hidden = !notice
  $('model-issue').textContent = notice
  $('model-settings').textContent = noAccess ? '채팅 설정' : 'AI 연결'
  $('model-settings').dataset.open = noAccess ? '/settings?section=chat' : '/settings?section=llm'
  if (!state.draft.dirty && !keep && (noAccess || missing)) $('f-opt-profile').checked = false
  $('f-model-slot').innerHTML = `<option value="">${keep ? '현재 모델 유지' : '기본 채팅 모델'}</option>` +
    models.map((model) => `<option value="${esc(model.id)}">${esc(model.label)}${model.ready ? '' : ' (미연결)'}</option>`).join('')
  syncOptions()
}

function fillSetupForm(pc, env = 'compose') {
  discardDraft()
  const defaults = environments[env]
  state.draft = { id: pc?.id ?? null, env, dirty: false, profileNameEdited: Boolean(pc?.profile) }
  $('setup-heading').textContent = pc ? 'PC 정보' : '새 PC 연결'
  $('f-id').readOnly = Boolean(pc)
  $('f-id').setCustomValidity('')
  $('f-id').value = pc?.id ?? nextSuggestedId()
  $('id-hint').hidden = Boolean(pc)
  $('f-name').value = pc?.name ?? (state.instances.length ? `에이전트 PC ${state.instances.length + 1}` : '에이전트 PC')
  $('f-mcp-url').value = pc?.mcpUrl ?? defaults.mcpUrl
  $('f-display-url').value = pc?.displayUrl ?? defaults.displayUrl
  $('f-vnc-user').value = pc?.vncUser ?? 'admin'
  $('f-mcp-token').placeholder = pc?.mcp.hasAuthHeader ? '비우면 저장된 토큰 유지' : '/data/secrets/mcp-token'
  $('f-vnc-password').placeholder = pc?.hasVncPassword ? '비우면 저장된 비밀번호 유지' : '/data/secrets/vnc-password'
  $('f-mcp-scope').value = pc?.mcp.scope ?? 'configure'
  $('f-mcp-timeout').value = String(pc?.mcp.timeoutSeconds ?? 180)
  $('f-profile-name').value = pc?.profile?.name ?? `${$('f-name').value} (EGO)`
  $('f-profile-name').readOnly = Boolean(pc?.profile)
  $('f-opt-skill').closest('label').hidden = Boolean(pc?.profile?.skillLinked)
  renderModelOptions()
  $('btn-cancel-add').hidden = Boolean(pc)
  $('btn-go-display').hidden = true
  $('btn-delete-pc').hidden = $('instance-summary').hidden = !pc
  if (pc) renderConnection(pc)
}

function openCreatePc(env = 'compose') {
  if (state.instances.length >= maxPcs) return
  replaceDraft(() => {
    fillSetupForm(null, env)
    switchTab('setup')
    $('view-setup').scrollTop = 0
    $('f-name').focus({ preventScroll: true })
    $('f-name').select()
  })
}

function onSetupInput(event) {
  const draft = state.draft
  if (!draft) return
  if (event.target.id === 'f-id') {
    const taken = creating() && state.instances.some((pc) => pc.id === event.target.value)
    event.target.setCustomValidity(taken ? '이미 등록된 ID야. 다른 ID를 입력해 줘.' : '')
  }
  if (event.target.id === 'f-profile-name') draft.profileNameEdited = Boolean(event.target.value.trim())
  if (!draft.profileNameEdited && ['f-id', 'f-name'].includes(event.target.id)) {
    const base = $('f-name').value.trim() || $('f-id').value.trim() || '에이전트 PC'
    $('f-profile-name').value = `${base} (EGO)`
  }
  if (event.target.type === 'checkbox') syncOptions()
  if (!draft.dirty) {
    draft.dirty = true
    status('setup')
    $('btn-go-display').hidden = true
    publishSnapshot()
  }
}

function setBusy(value) {
  state.busy = value
  $('pc-picker').disabled = value
  $('tabs').inert = value
  $('setup-fields').disabled = value
  for (const button of document.querySelectorAll('#setup-form button, .pane-tools button, #files-list button, #file-path button, #btn-open-chat')) {
    button.disabled = value
  }
}

async function saveSetup(connect, discardToken = false) {
  if (state.busy || !$('setup-form').reportValidity()) return
  const id = $('f-id').value
  const token = $('f-mcp-token').value.trim()
  if (!connect && token && $('f-opt-mcp').checked && !discardToken) {
    return ask('접속 정보만 저장할까?', '입력한 MCP 토큰과 자동 연결 옵션은 저장하지 않아.', '접속 정보만 저장', () => void saveSetup(false, true))
  }
  const payload = {
    id, name: $('f-name').value.trim() || id,
    mcpUrl: $('f-mcp-url').value.trim(), displayUrl: $('f-display-url').value.trim(),
    vncUser: $('f-vnc-user').value.trim() || 'admin',
    vncPassword: $('f-vnc-password').value || undefined,
  }
  const options = {
    registerMcp: $('f-opt-mcp').checked,
    mcpToken: $('f-opt-mcp').checked && token ? token : undefined,
    mcpScope: $('f-mcp-scope').value,
    mcpTimeoutSeconds: Number($('f-mcp-timeout').value),
    createProfile: $('f-opt-profile').checked,
    profileName: $('f-profile-name').value.trim() || undefined,
    modelSlotId: Number($('f-model-slot').value) || undefined,
    linkSkill: $('f-opt-skill').checked,
  }
  setBusy(true)
  let saved
  try {
    status('setup', '접속 정보를 저장하는 중…')
    saved = creating()
      ? await call(instancesPath, jsonInit('POST', payload))
      : await call(pcPath(id), jsonInit('PUT', payload))
    const index = state.instances.findIndex((pc) => pc.id === id)
    const slot = index < 0 ? state.instances.length : index
    state.instances[slot] = saved
    if (state.activeId !== id) {
      state.folder = ''
      $('file-search').value = ''
    }
    state.activeId = id
    state.probes.delete(id)
    state.frameId = null
    $('display-frame').removeAttribute('src')
    state.draft.id = id
    $('f-id').readOnly = true
    $('f-vnc-password').value = ''
    $('btn-cancel-add').hidden = true
    renderHeader()
    if (!connect) {
      fillSetupForm(saved)
      $('btn-go-display').hidden = false
      status('setup', '접속 정보만 저장했어. 외부 MCP와 채팅 프로필은 변경하지 않았어.', 'ok')
      return
    }

    status('setup', '선택한 항목을 연결하는 중…')
    const result = await call(`${pcPath(id)}/setup`, jsonInit('POST', options))
    state.instances[slot] = result.instance
    fillSetupForm(result.instance)
    $('f-opt-mcp').checked = options.registerMcp
    $('f-opt-profile').checked = options.createProfile
    $('f-opt-skill').checked = options.linkSkill
    syncOptions()
    const probe = await runCheck(id).catch(() => null)
    if (result.mcpError || !probe || !probe.display.ok || !probe.mcpHealth.ok) {
      status('setup', result.mcpError ? `PC 저장 완료. MCP 연결 오류 · ${result.mcpError}` : 'PC를 저장했어. 연결 상태를 확인해 줘.', 'error')
    } else if (options.createProfile && options.linkSkill && !result.instance.profile?.skillLinked) {
      status('setup', 'PC는 연결했어. 플러그인 관리에서 EGO 스킬을 확인해 줘.', 'warn')
    } else {
      $('btn-go-display').hidden = false
      status('setup', '연결 설정을 저장했어.', 'ok')
    }
  } catch (error) {
    if (saved) {
      const current = await call(pcPath(id)).catch(() => saved)
      state.instances[state.instances.findIndex((pc) => pc.id === id)] = current
      $('btn-delete-pc').hidden = $('instance-summary').hidden = false
      $('id-hint').hidden = true
      $('setup-heading').textContent = 'PC 정보'
      if (current.hasVncPassword) $('f-vnc-password').placeholder = '비우면 저장된 비밀번호 유지'
      renderConnection(current)
    }
    status('setup', (saved ? '접속 정보는 저장했어. 자동 연결에 실패했어. ' : '') + error.message, 'error')
  } finally {
    setBusy(false)
    renderHeader()
    publishSnapshot()
  }
}

function deletePc() {
  const pc = activeInstance()
  ask('PC 등록을 해제할까?', `${pc.name} (${pc.id})의 접속 정보가 삭제돼. 컨테이너와 파일, 외부 MCP, 채팅 프로필, 루틴은 남아.`, '등록 해제', async () => {
    setBusy(true)
    try {
      await call(pcPath(pc.id), { method: 'DELETE' })
      state.instances = state.instances.filter((item) => item.id !== pc.id)
      state.probes.delete(pc.id)
      selectInstance(state.instances[0]?.id ?? null)
      switchTab('display')
    } catch (error) {
      status('setup', error.message, 'error')
    } finally {
      setBusy(false)
    }
  })
}

const mediaPattern = /\.(?:png|jpe?g|webp|gif|bmp|avif|mp4|webm|mov)$/i
const basename = (path) => path.split('/').at(-1)

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function renderFilePath() {
  const parts = state.folder ? state.folder.split('/') : []
  $('file-path').innerHTML = ['작업 폴더', ...parts].map((part, index) => {
    const name = esc(part)
    return index === parts.length
      ? `<span aria-current="page">${name}</span>`
      : `<button type="button" class="ghost" data-folder="${esc(parts.slice(0, index).join('/'))}">${name}</button><span aria-hidden="true">/</span>`
  }).join('')
}

function fileRow(entry) {
  const path = esc(entry.path)
  const name = esc(basename(entry.path))
  const isFolder = entry.type === 'dir'
  const glyph = isFolder
    ? '<path d="M3 6a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'
    : '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M8 13h8M8 17h5"/>'
  const main = `<svg class="file-glyph" aria-hidden="true" viewBox="0 0 24 24">${glyph}</svg>
    <div class="conai-row-main">
      <span class="conai-row-title" title="${path}">${name}</span>
      <span class="conai-row-meta">${isFolder ? '폴더' : formatBytes(entry.size)} · ${formatDate(entry.modifiedAt)}</span>
    </div>`
  if (isFolder) return `<li><button type="button" class="conai-list-row folder" data-folder="${path}">${main}</button></li>`
  return `<li class="conai-list-row file-entry" data-path="${path}">${main}
    <div class="toolbar file-actions">
      ${mediaPattern.test(entry.path) ? '<button type="button" class="ghost" data-file="library">라이브러리 저장</button>' : ''}
      <button type="button" class="ghost" data-file="download">다운로드</button>
      <button type="button" class="ghost" data-file="store">파일함 저장</button>
      <button type="button" class="conai-icon-button" data-file="delete" aria-label="${name} 삭제" title="삭제">
        <svg viewBox="0 0 24 24"><path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7"/></svg>
      </button>
    </div>
  </li>`
}

function renderFiles() {
  const query = $('file-search').value.trim().toLowerCase()
  const shown = state.files.filter((item) => basename(item.path).toLowerCase().includes(query))
  $('file-count').textContent = (query ? `검색 결과 ${shown.length}개` : `${shown.length}개`) + (state.truncated ? ' · 처음 500개 항목만 표시' : '')
  $('files-list').innerHTML = shown.length
    ? shown.map(fileRow).join('')
    : `<li class="conai-empty">${query ? '일치하는 파일이나 폴더가 없어.' : '이 폴더에 파일이 없어.'}</li>`
}

async function refreshFiles(folder = state.folder) {
  listRequest?.abort()
  const request = listRequest = new AbortController()
  if (folder !== state.folder) $('file-search').value = ''
  state.folder = folder
  state.files = []
  state.truncated = false
  renderFilePath()
  $('file-count').textContent = ''
  $('files-list').replaceChildren()
  $('file-search').disabled = true
  status('files', '폴더를 불러오는 중…')
  try {
    const params = new URLSearchParams({ path: folder, depth: '1', limit: '500' })
    const result = await call(`${pcPath(state.activeId)}/files?${params}`, { signal: request.signal })
    if (request.signal.aborted) return
    state.files = result.entries.filter((item) => item.type === 'file' || item.type === 'dir')
      .sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir'))
    state.truncated = result.truncated
    $('file-search').disabled = false
    status('files')
    renderFiles()
    publishSnapshot()
    return true
  } catch (error) {
    if (request.signal.aborted) return
    status('files', `폴더를 열 수 없어. ${error.message}`, 'error')
    $('files-list').innerHTML = '<li class="toolbar"><button type="button" data-go="setup">연결 설정</button><button type="button" class="ghost" data-topic="trouble">문제 해결</button></li>'
  }
}

async function sendFiles(files) {
  if (state.busy) return
  const base = pcPath(state.activeId)
  setBusy(true)
  try {
    const items = files ?? await api.pickMedia({ kind: 'all', max: 10, title: '에이전트 PC로 보낼 미디어 선택' })
    if (!items?.length) return
    let done = 0
    let failure = ''
    for (const [index, item] of items.entries()) {
      status('files', `inbox로 전송 중 · ${index + 1} / ${items.length}`)
      try {
        if (files) {
          if (item.size > 50 * 1024 * 1024) throw new Error(`${item.name} · 50 MiB 초과`)
          const form = new FormData()
          form.append('file', item, item.name)
          form.append('dir', 'inbox')
          await call(`${base}/files/upload`, { method: 'POST', body: form })
        } else {
          await call(`${base}/files/push`, jsonInit('POST', { compositeHash: item.compositeHash }))
        }
        done++
      } catch (error) {
        failure = error.message
      }
    }
    if (done) {
      $('file-search').value = ''
      if (!await refreshFiles('inbox')) return
    }
    status('files', failure ? `${done}개 완료 · ${items.length - done}개 실패 · ${failure}` : `inbox에 ${done}개를 올렸어.`, failure ? 'error' : 'ok')
  } catch (error) {
    status('files', error.message, 'error')
  } finally {
    setBusy(false)
  }
}

async function handleFile(action, path, id) {
  if (state.busy || id !== state.activeId) return
  const base = `${pcPath(id)}/files`
  setBusy(true)
  try {
    if (action === 'download') {
      await api.app.download(`${base}/download?path=${encodeURIComponent(path)}`, basename(path))
      return
    }
    if (action === 'delete') {
      await call(`${base}?path=${encodeURIComponent(path)}`, { method: 'DELETE' })
      if (await refreshFiles()) status('files', `${basename(path)} 삭제 완료`, 'ok')
      return
    }
    const importToLibrary = action === 'library'
    status('files', '공용 파일함에 저장하는 중…')
    const result = await call(`${base}/pull`, jsonInit('POST', { remotePath: path, importToLibrary }))
    if (importToLibrary && !result.composite_hash) {
      status('files', `파일함에 저장했어. 라이브러리 저장 실패 · ${result.library_error || '지원하는 이미지나 영상인지 확인해 줘.'}`, 'error')
    } else {
      const target = importToLibrary ? '공용 파일함과 라이브러리' : `공용 파일함 / 에이전트 PC / ${id}`
      status('files', `${target}에 ${result.name} 저장 완료`, 'ok')
    }
  } catch (error) {
    status('files', error.message, 'error')
  } finally {
    setBusy(false)
  }
}

const routineStates = {
  active: ['예약 중', 'ok'], paused: ['일시정지', ''], completed: ['완료', ''], error_stopped: ['오류로 중지', 'destructive'],
}
const lastResults = { ok: '성공', skipped: '건너뜀', failed: '실패' }

function routineRow(routine) {
  const [label, cls] = routine.running ? ['실행 중', 'ok'] : routineStates[routine.status] ?? ['상태 미확인', '']
  const schedule = routine.scheduleType === 'once' ? `한 번 · ${formatDate(routine.runAt)}`
    : routine.scheduleType === 'interval' ? `${routine.intervalMinutes}분마다` : `매일 ${routine.dailyTime} · ${routine.timezone}`
  const reason = routine.status === 'error_stopped' ? routine.stopReason : routine.lastResult === 'failed' && routine.lastError
  return `<li class="conai-list-row routine-row">
    <div class="conai-row-main">
      <div class="toolbar"><strong>${esc(routine.name)}</strong><span class="badge dot ${cls}">${label}</span></div>
      <span class="routine-meta">${esc(schedule)} · ${routine.runCount}${routine.maxRunCount ? ` / ${routine.maxRunCount}` : ''}회 실행</span>
      ${reason ? `<span class="status error">${esc(reason)}</span>` : ''}
    </div>
    <div class="routine-times">
      <span>다음 실행 <b>${formatDate(routine.nextRunAt)}</b></span>
      <span>최근 결과 <b>${lastResults[routine.lastResult] ?? '기록 없음'}</b></span>
    </div>
    <div class="toolbar">
      ${routine.threadId ? `<button type="button" class="ghost" data-thread="${esc(routine.threadId)}">대화 열기</button>` : ''}
      <button type="button" data-open="/chat/routines?routine=${esc(routine.id)}">수정</button>
    </div>
  </li>`
}

async function refreshRoutines() {
  listRequest?.abort()
  const request = listRequest = new AbortController()
  const { profile } = activeInstance()
  const list = $('routines-list')
  const before = state.routinePages.at(-1)
  $('routine-pages').hidden = true
  $('routine-profile').textContent = profile?.name ?? ''
  $('routine-count').textContent = ''
  $('routine-paused').hidden = true
  $('btn-new-routine').hidden = !profile?.enabled
  $('btn-routines-refresh').hidden = !profile
  status('routines')
  if (!profile) {
    state.routines = []
    list.removeAttribute('aria-busy')
    list.innerHTML = '<li class="blank"><h2>먼저 채팅 프로필을 연결해 줘.</h2><button type="button" class="primary" data-go="setup">연결 설정</button></li>'
    return
  }
  $('btn-new-routine').dataset.open = `/chat/routines?newProfile=${profile.id}`
  list.setAttribute('aria-busy', 'true')
  try {
    const page = await call(`/api/chat-routines/profiles/${profile.id}${before ? `?before=${before}` : ''}`, { signal: request.signal })
    if (request.signal.aborted) return
    state.routines = page.items
    state.nextBefore = page.nextBefore
    $('routine-paused').hidden = !page.paused
    $('routine-pages').hidden = !before && !page.nextBefore
    $('routine-prev').disabled = !before
    $('routine-next').disabled = !page.nextBefore
    $('routine-page').textContent = `${state.routinePages.length + 1}페이지`
    $('routine-count').textContent = $('routine-pages').hidden ? `${state.routines.length}개` : ''
    if (!profile.enabled) status('routines', '연결된 프로필이 꺼져 있어. 채팅 프로필 설정을 확인해 줘.', 'warn')
    list.innerHTML = state.routines.length
      ? state.routines.map(routineRow).join('')
      : '<li class="conai-empty">이 프로필의 전용 방과 1:1 채팅에 등록된 루틴이 없어.</li>'
    publishSnapshot()
  } catch (error) {
    if (request.signal.aborted) return
    state.routines = []
    state.nextBefore = null
    list.replaceChildren()
    status('routines', `루틴을 불러오지 못했어. ${error.message}`, 'error')
    publishSnapshot()
  } finally {
    if (!request.signal.aborted) list.removeAttribute('aria-busy')
  }
}

function buildGuideMenu() {
  $('install-list').innerHTML = Object.entries(environments).map(([key, item]) => `
    <button type="button" class="conai-list-row" data-topic="${key}">
      <span class="conai-row-main"><strong>${item.title}</strong><span class="muted">${item.summary}</span></span>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
    </button>`).join('')
  const sections = [
    ['설치', Object.keys(environments)],
    ['사용 방법', ['chat', 'files', 'routines', 'trouble']],
  ]
  $('guide-nav').innerHTML = sections.map(([title, keys]) => `
    <span class="conai-overline">${title}</span>
    ${keys.map((key) => `<button type="button" class="conai-nav-item" data-topic="${key}">${topics[key].title}</button>`).join('')}`).join('')
  $('guide-select').innerHTML = sections.map(([title, keys]) => `<optgroup label="${title}">
    ${keys.map((key) => `<option value="${key}">${topics[key].title}</option>`).join('')}</optgroup>`).join('')
}

function guideDetails(step) {
  const fields = step.fields?.map(([name, value]) => `<dt>${esc(name)}</dt><dd><code>${esc(value)}</code></dd>`).join('')
  const commands = (step.commands ?? []).map(({ label, code }) => `<div class="command">
    <div class="toolbar"><span>${esc(label)}</span><button type="button" class="ghost" data-copy aria-label="${esc(label)} 복사">복사</button></div>
    <pre><code>${esc(code)}</code></pre>
  </div>`).join('')
  return `<p>${esc(step.text)}</p>${fields ? `<dl class="conai-kv">${fields}</dl>` : ''}${commands}`
}

function renderGuide(key) {
  state.topic = key
  const item = topics[key]
  const installing = Object.hasOwn(environments, key)
  const body = $('guide-body')
  $('guide-select').value = key
  for (const button of $('guide-nav').querySelectorAll('button')) {
    button.setAttribute('aria-current', button.dataset.topic === key ? 'page' : 'false')
  }
  const steps = [...item.steps]
  if (installing) {
    steps.push({
      title: 'CoNAI에 연결',
      text: '아래 주소와 확인한 인증 정보를 입력하고 ‘저장하고 연결’을 눌러. 토큰과 비밀번호는 채팅에 붙여 넣지 마.',
      fields: [['MCP 주소', item.mcpUrl], ['KasmVNC 주소', item.displayUrl], ['기본 사용자 이름', 'admin']],
    })
  }
  const target = { chat: 'display', routines: 'routines', files: 'files', trouble: 'setup' }[key]
  const backToDraft = state.draft?.dirty && installing
  let action
  if (backToDraft) {
    action = '<button type="button" class="primary" data-go="setup">입력 중인 설정으로 돌아가기</button>'
  } else if (installing) {
    action = state.instances.length < maxPcs
      ? '<button type="button" class="primary" id="btn-guide-apply">이 설정으로 PC 연결</button>'
      : `최대 ${maxPcs}대까지 등록할 수 있어.`
  } else if (!activeInstance()) {
    action = '<button type="button" class="primary" data-go="setup">PC 연결</button>'
  } else {
    action = `<button type="button" class="primary" data-go="${target}">${$(`tab-${target}`).textContent} 열기</button>`
  }
  body.innerHTML = `<div class="guide-content">
    <header class="toolbar"><h1>${item.title}</h1><span class="conai-spacer"></span>${action}</header>
    <ol class="guide-steps">${steps.map((step) => `<li><h2>${step.title}</h2>${guideDetails(step)}</li>`).join('')}</ol>
    ${item.alternate ? `<details><summary>${item.alternate.title}</summary>${guideDetails(item.alternate)}</details>` : ''}
    ${installing ? '<button type="button" class="ghost" data-topic="trouble">연결 문제 해결</button>' : ''}
  </div>`
  body.scrollTop = 0
  $('view-guide').scrollTop = 0
}

async function copyCode(button) {
  const text = button.closest('.command').querySelector('code').textContent
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.className = 'clipboard-fallback'
    document.body.appendChild(area)
    area.select()
    const copied = document.execCommand('copy')
    area.remove()
    button.focus()
    if (!copied) {
      button.textContent = '직접 복사해 줘'
      return
    }
  }
  button.textContent = '복사됨'
  setTimeout(() => { button.textContent = '복사' }, 1400)
}

async function newChat() {
  const { profile } = activeInstance()
  if (!profile?.enabled || state.busy) return
  setBusy(true)
  try {
    const thread = await call('/api/codex-chat/threads', jsonInit('POST', { profileId: profile.id }))
    await api.navigation.openChat(thread.id)
  } catch (error) {
    status('display', error.message, 'error')
  } finally {
    setBusy(false)
  }
}

function bindEvents() {
  $('pc-menu').addEventListener('click', (event) => {
    const button = event.target.closest('button')
    if (!button) return
    $('pc-menu').hidePopover()
    if (button.id === 'btn-add-pc') return openCreatePc()
    const id = button.dataset.pcId
    if (!id || (state.activeId === id && !creating())) return
    replaceDraft(() => {
      selectInstance(id)
      switchTab(state.tab)
    })
  })
  $('tabs').addEventListener('keydown', (event) => {
    const tabs = [...$('tabs').children].filter((button) => !button.hidden)
    const index = tabs.indexOf(event.target)
    const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key]
    if (next === undefined) return
    event.preventDefault()
    const target = tabs[(next + tabs.length) % tabs.length]
    target.focus()
    switchTab(target.dataset.tab)
  })
  $('tabs').addEventListener('click', (event) => {
    const tab = event.target.closest('button')?.dataset.tab
    if (tab && tab !== state.tab) switchTab(tab)
  })
  $('workspace').addEventListener('click', (event) => {
    const button = event.target.closest('button')
    if (!button || state.busy) return
    const { go, topic, open, thread, folder, file } = button.dataset
    if (topic) switchTab('guide', topic)
    if (go) switchTab(go)
    if (open || thread) {
      if (state.tab === 'routines') {
        try { sessionStorage.setItem(returnToRoutines, state.activeId) } catch { /* Browser storage is optional. */ }
      }
      const navigation = thread ? api.navigation.openChat(Number(thread)) : api.navigation.open(open)
      void navigation.catch((error) => status(state.tab, error.message, 'error'))
    }
    if (folder !== undefined) void refreshFiles(folder)
    if (file) {
      const path = button.closest('[data-path]').dataset.path
      const pc = activeInstance()
      if (file === 'delete') {
        ask('파일을 삭제할까?', `${pc.name}에서 /data/workspace/${path} 파일을 삭제해. 되돌릴 수 없어.`, '삭제', () => void handleFile(file, path, pc.id))
      } else void handleFile(file, path, pc.id)
    }
    if (button.id === 'btn-guide-apply') openCreatePc(state.topic)
    if (button.hasAttribute('data-copy')) void copyCode(button)
  })
  $('guide-select').addEventListener('change', (event) => switchTab('guide', event.target.value))
  $('btn-install-help').addEventListener('click', () => switchTab('guide', state.draft.env))
  $('btn-empty-add').addEventListener('click', () => {
    if (creating()) switchTab('setup')
    else openCreatePc()
  })
  $('btn-check-header').addEventListener('click', checkCurrent)
  $('btn-check-setup').addEventListener('click', checkCurrent)
  $('btn-reload-screen').addEventListener('click', () => renderDisplay(activeInstance(), true))
  $('btn-retry-screen').addEventListener('click', () => renderDisplay(activeInstance(), true))
  $('btn-fullscreen').addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await $('display-frame-wrap').requestFullscreen()
    } catch {
      window.open(displayIframeUrl(activeInstance()), '_blank', 'noopener')
    }
  })
  $('btn-open-chat').addEventListener('click', newChat)
  $('btn-profile').addEventListener('click', () => {
    const profile = activeInstance().profile
    if (!profile) return switchTab('setup')
    void api.navigation.open(`/chat/profiles?profile=${profile.id}`).catch((error) => status('display', error.message, 'error'))
  })
  $('btn-files-refresh').addEventListener('click', () => void refreshFiles())
  $('file-search').addEventListener('input', renderFiles)
  $('btn-files-upload').addEventListener('click', () => $('files-input').click())
  $('files-input').addEventListener('change', (event) => {
    const files = [...event.target.files]
    event.target.value = ''
    if (files.length) void sendFiles(files)
  })
  $('btn-files-pick-library').addEventListener('click', () => void sendFiles())
  $('btn-routines-refresh').addEventListener('click', () => void refreshRoutines())
  $('routine-prev').addEventListener('click', () => {
    state.routinePages.pop()
    $('view-routines').scrollTop = 0
    void refreshRoutines()
  })
  $('routine-next').addEventListener('click', () => {
    state.routinePages.push(state.nextBefore)
    $('view-routines').scrollTop = 0
    void refreshRoutines()
  })
  $('setup-form').addEventListener('input', onSetupInput)
  $('setup-form').addEventListener('submit', (event) => {
    event.preventDefault()
    void saveSetup(!$('btn-save-setup').hidden)
  })
  $('btn-save-only').addEventListener('click', () => void saveSetup(false))
  $('btn-delete-pc').addEventListener('click', deletePc)
  $('btn-cancel-add').addEventListener('click', () => replaceDraft(() => {
    discardDraft()
    switchTab('display')
  }))
  $('confirm-cancel').addEventListener('click', () => $('confirm-dialog').close())
  $('confirm-ok').addEventListener('click', () => $('confirm-dialog').close('confirm'))
  $('btn-retry').addEventListener('click', loadInstances)
}

async function loadInstances() {
  $('btn-retry').hidden = true
  $('startup-message').textContent = 'PC 목록을 불러오는 중…'
  try {
    state.instances = await call(instancesPath)
    let previous
    try {
      previous = sessionStorage.getItem(returnToRoutines)
      sessionStorage.removeItem(returnToRoutines)
    } catch { /* Open the first PC when storage is disabled. */ }
    const resume = state.instances.find((item) => item.id === previous)
    state.activeId = resume?.id ?? state.instances[0]?.id ?? null
    if (state.activeId) state.topic = 'chat'
    $('startup').hidden = true
    switchTab(resume ? 'routines' : 'display')
    try {
      state.models = await call('/api/codex-chat/model-options')
    } catch (error) {
      state.modelError = error
    }
    if (state.draft) renderModelOptions()
    if (activeInstance()) renderConnection(activeInstance())
  } catch (error) {
    const forbidden = error.status === 401 || error.status === 403
    $('startup-message').textContent = forbidden ? '관리자 계정으로 로그인해야 에이전트 PC를 사용할 수 있어.' : error.message
    $('btn-retry').hidden = forbidden
  }
}

async function boot() {
  function requireAccess() {
    if (!$('startup').hidden) throw new Error('PC 목록에 접근할 수 없어.')
    if (state.busy || $('confirm-dialog').open) throw new Error('진행 중인 작업을 먼저 마쳐 줘.')
  }
  api = await connectPlugin({
    'agent-pc.select_instance': async ({ id, tab, topic } = {}) => {
      requireAccess()
      if (id && !state.instances.some((item) => item.id === id)) throw new Error('등록된 PC를 선택해 줘.')
      if (id && (id !== state.activeId || creating())) {
        if (state.draft?.dirty) throw new Error('연결 설정에 저장하지 않은 내용이 있어.')
        selectInstance(id)
      }
      const target = topic ? 'guide' : tab ?? state.tab
      if (!$(`tab-${target}`) || (topic && !Object.hasOwn(topics, topic))) throw new Error('열 수 없는 항목이야.')
      await switchTab(target, topic)
    },
    'agent-pc.check_status': async ({ id } = {}) => {
      requireAccess()
      await runCheck(id || state.activeId)
    },
    'agent-pc.reload_screen': async () => {
      requireAccess()
      if (!activeInstance()) throw new Error('다시 연결할 PC가 없어.')
      switchTab('display', undefined, true)
    },
  })
  buildGuideMenu()
  bindEvents()
  $('btn-files-pick-library').hidden = !api.supports('pickMedia')
  await loadInstances()
}

void boot().catch(() => {
  $('startup-message').textContent = 'CoNAI에 연결하지 못했어. 페이지를 새로고침해 줘.'
})
