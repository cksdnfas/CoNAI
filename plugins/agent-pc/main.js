import { connectPlugin, errorText, openMenu, patch, t } from './conai-plugin.js'
import { environments, topics } from './guide.js'

const $ = (id) => document.getElementById(id)
const esc = (value) => String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch])
/** An English count with its noun: "1 file", "2 files". */
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`
const icon = (name) => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`
const instancesPath = '/api/agent-pc/instances'
const pcPath = (id) => `${instancesPath}/${encodeURIComponent(id)}`
const maxPcs = 12
const maxFileBytes = 50 * 1024 * 1024
const listLimit = 500
const lastPc = 'conai.agent-pc.last'
const returnToRoutines = 'conai.agent-pc.routines'
/** The header has no room for the screen tools, and the screen footer none for its buttons: they go into ⋯. */
const compact = matchMedia('(max-width: 899px)')
/** File rows show one ⋯ instead of four icons. */
const narrow = matchMedia('(max-width: 760px)')
const state = {
  instances: [],
  activeId: null,
  tab: 'display',
  topic: 'compose',
  draft: null,
  models: null,
  modelError: null,
  probes: new Map(),
  check: null,
  checkError: '',
  frameId: null,
  folder: '',
  files: null,
  filesError: '',
  filesLoading: false,
  fileBusy: new Map(),
  truncated: false,
  upload: null,
  uploadFailure: null,
  routines: null,
  routinesError: '',
  routinePages: [],
  nextBefore: null,
  busy: false,
  asking: false,
  revision: 0,
}
const activeInstance = () => state.instances.find((item) => item.id === state.activeId)
/** The name of a PC, with its ID when another one has the same name. */
const pcLabel = (pc) => state.instances.some((other) => other.id !== pc.id && other.name === pc.name) ? `${pc.name} (${pc.id})` : pc.name
const creating = () => state.draft?.id === null
let api
let listRequest
let unsubscribeRoutines

/** The server answers in Korean: the start of its sentences about a PC, and what an English screen says instead. */
const serverTexts = [
  { ko: '주소를 찾지 못했어.', en: 'Address not found. Check that CoNAI and the agent PC are on the same Docker network (alias agent-pc).' },
  { ko: '응답이 없어.', en: 'No answer. Check that CoNAI and the agent PC are on the same Docker network (alias agent-pc).' },
  { ko: '연결이 거부됐어.', en: 'Connection refused. Check the port and that the container of the agent PC is running.' },
  { ko: '에이전트 PC에 연결하지 못했어.', en: 'Could not connect to the agent PC. Check that its container is running.' },
  { ko: 'MCP 토큰이 맞지 않아.', en: 'The MCP token is wrong. Check it in Connection.' },
  { ko: '이 주소는 에이전트 PC가 아니야', en: 'This is not the address of an agent PC. Check the MCP address in Connection.' },
  { ko: '이 에이전트 PC 컨테이너는 이전 버전이라', en: 'This agent PC container is too old for file transfer. Update the container.' },
  { ko: '화면 아이디 또는 비밀번호가 맞지 않아.', en: 'The screen user name or password is wrong. Check them in Connection.' },
  { ko: '화면 주소가 응답하지 않아', en: 'The screen address does not answer. Check it in Connection.' },
  { ko: '에이전트 PC가 요청을 처리하지 못했어', en: 'The agent PC could not handle the request.' },
  { ko: '에이전트 PC를 찾을 수 없어.', en: 'This PC is no longer registered.' },
  { ko: '같은 ID의 에이전트 PC가 이미 있어.', en: 'This ID is taken. Enter another one.' },
  { ko: '연결이 30초 안에 되지 않았어.', en: 'The PC did not connect within 30 seconds.' },
  { ko: '도구 목록을 30초 안에 받지 못했어.', en: 'The tool list did not arrive within 30 seconds.' },
  { ko: '연결이 끊겼어.', en: 'The connection was lost. The next call connects again.' },
  { ko: '연결 상태를 확인하지 못했어.', en: 'Could not check the connection.' },
  { ko: '그 파일이나 폴더가 없어.', en: 'This file or folder does not exist. It may already be deleted.' },
  { ko: '파일은 한 개에 ', en: 'A file can be 50 MiB at most.' },
  { ko: '에이전트 PC에서 이 파일을 다룰 권한이 없어.', en: 'The agent PC has no permission for this file.' },
  { ko: '에이전트 PC의 저장 공간이 부족해.', en: 'The agent PC is out of disk space.' },
  { ko: '이 형식은 올릴 수 없어', en: 'Files does not take this file type.' },
]

/** One sentence in the app's language for any failure, also for what the MCP client reports in English or JSON. */
function reason(error) {
  const text = String(error?.message ?? error ?? '')
  const known = serverTexts.find(({ ko }) => text.startsWith(ko))
  if (known) return t({ ko: text, en: [known.en, ...(text.match(/\(HTTP \d+\)/) ?? [])].join(' ') })
  if (!/[가-힣]/.test(text)) {
    if (error?.status !== 401 && /unauthorized/i.test(text)) return t({ ko: 'MCP 토큰이 맞지 않아. 연결 설정에서 다시 넣어줘.', en: 'The MCP token is wrong. Enter it again in Connection.' })
    if (/fetch failed|ECONN|ENOTFOUND|timed out/i.test(text)) return t({ ko: 'PC가 응답하지 않아. PC가 켜져 있는지, 주소가 맞는지 확인해줘.', en: 'The PC does not answer. Check that it is on and that its address is right.' })
  }
  return errorText(error, t({ ko: '요청에 실패했어. 연결 설정을 확인하고 다시 해줘.', en: 'The request failed. Check the connection settings and try again.' }))
}
const notify = (message, options) => api.ui.notify(message, options)
const fail = (error, options) => notify(reason(error), { tone: 'error', ...options })

async function call(path, init) {
  const response = await api.app.fetch(path, init)
  const body = await response.json().catch(() => null)
  if (!response.ok || !body?.success) {
    const message = body?.error?.message || body?.error || body?.message || ''
    throw Object.assign(new Error(message), { status: response.status })
  }
  return body.data
}

const jsonInit = (method, payload) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
})

function remember(key, value) {
  try { localStorage.setItem(key, value) } catch { /* Browser storage is optional. */ }
}

const setBusyMark = (button, on) => on ? button.setAttribute('aria-busy', 'true') : button.removeAttribute('aria-busy')

function formatDate(iso) {
  if (!iso) return '—'
  const value = new Date(iso)
  if (!Number.isFinite(value.getTime())) return '—'
  return value.toLocaleString(document.documentElement.lang, { month: t({ ko: 'numeric', en: 'short' }), day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}

function publishSnapshot() {
  const revision = String(++state.revision)
  const routines = state.routines ?? []
  api.publish({
    revision,
    dirty: Boolean(state.draft?.dirty || state.upload),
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
      ...(state.tab === 'files' && { folder: state.folder, entryCount: state.files?.length ?? 0, truncated: state.truncated }),
      ...(state.tab === 'routines' && {
        routinePage: state.routinePages.length + 1,
        routineCount: routines.length,
        hasMore: Boolean(state.nextBefore),
        routines: routines.slice(0, 12).map(({ id, name, status, running, nextRunAt, lastResult }) =>
          ({ id, name, status, running, nextRunAt, lastResult })),
      }),
    },
  })
}

function mcpStatus(pc) {
  if (!pc.mcp.registered) return [t({ ko: 'MCP 미등록', en: 'MCP not registered' }), '']
  if (!pc.mcp.enabled) return [t({ ko: 'MCP 꺼짐', en: 'MCP off' }), 'warn']
  if (state.probes.get(pc.id)?.mcpHealth.ok === false) return [t({ ko: 'MCP 응답 없음', en: 'MCP not answering' }), 'destructive']
  const info = pc.mcp.status
  if (info?.state === 'error') return [t({ ko: 'MCP 연결 오류', en: 'MCP connection error' }), 'destructive']
  if (info?.state !== 'ready') return [t({ ko: 'MCP 대기 중', en: 'MCP waiting' }), 'warn']
  const count = info.tools.filter((tool) => tool.enabled).length
  return count ? [t({ ko: `도구 ${count}개`, en: plural(count, 'tool') }), 'ok'] : [t({ ko: '사용할 도구 없음', en: 'No tools on' }), 'warn']
}

/** Neither the screen nor the tools answer: the PC itself is off or out of reach. */
function pcDown(id) {
  const probe = state.probes.get(id)
  return Boolean(probe && !probe.display.ok && !probe.mcpHealth.ok)
}
const pcStatus = (pc) => pcDown(pc.id) ? [t({ ko: '연결 안 됨', en: 'Not connected' }), 'destructive']
  : state.probes.get(pc.id)?.display.ok === false ? [t({ ko: '화면 오류', en: 'Screen error' }), 'destructive'] : mcpStatus(pc)

function renderPicker() {
  const pc = activeInstance()
  $('app-title').hidden = Boolean(pc)
  $('pc-title').hidden = !pc
  if (!pc) return
  const [text, look] = state.check?.id === pc.id ? [t({ ko: '연결 확인 중', en: 'Checking' }), ''] : pcStatus(pc)
  const name = pcLabel(pc)
  $('pc-dot').className = look
  $('pc-name').textContent = name
  $('pc-picker').dataset.tip = `${name} · ${text}`
  $('pc-picker').setAttribute('aria-label', t({ ko: `PC 선택, 현재 ${name}, ${text}`, en: `Choose PC, now ${name}, ${text}` }))
}

function openPicker() {
  const count = state.instances.length
  openMenu($('pc-picker'), [
    ...state.instances.map((pc) => ({
      label: pcLabel(pc),
      hint: pcStatus(pc)[0].replace(/^MCP (.)/, (_, first) => first.toUpperCase()),
      checked: pc.id === state.activeId,
      run: () => choosePc(pc.id),
    })),
    '-',
    { label: t({ ko: 'PC 추가', en: 'Add PC' }), hint: `${count} / ${maxPcs}`, disabled: count >= maxPcs, run: () => openCreatePc() },
  ], { label: t({ ko: 'PC 선택', en: 'Choose PC' }) })
}

async function choosePc(id) {
  if (state.activeId === id && !creating()) return
  if (!await leaveDraft()) return
  selectInstance(id)
  switchTab(state.tab)
}

function openMore() {
  const pc = activeInstance()
  const onScreen = pc && state.tab === 'display'
  const inMenu = pc && (compact.matches || !onScreen)
  openMenu($('btn-more'), [
    onScreen && compact.matches && { label: t({ ko: '전체 화면', en: 'Full screen' }), icon: icon('fullscreen'), disabled: $('btn-fullscreen').disabled, run: openFullscreen },
    onScreen && compact.matches && { label: t({ ko: '새 탭에서 화면 열기', en: 'Open screen in new tab' }), icon: icon('external'), disabled: $('btn-open-tab').disabled, run: openScreenTab },
    inMenu && { label: t({ ko: '연결 확인', en: 'Check connection' }), icon: icon('check'), run: () => checkConnection(true) },
    inMenu && pc.profile && { label: t({ ko: '채팅 프로필 설정', en: 'Chat profile settings' }), icon: icon('bot'), run: openProfile },
    inMenu && '-',
    { label: t({ ko: '다시 열기', en: 'Reopen' }), icon: icon('refresh'), run: () => api.ui.reopen() },
  ])
}

function renderHeader() {
  const pc = activeInstance()
  $('tab-display').textContent = pc ? t({ ko: '원격 화면', en: 'Screen' }) : t({ ko: '시작하기', en: 'Start' })
  $('tab-setup').textContent = !pc ? t({ ko: 'PC 연결', en: 'Connect PC' })
    : creating() ? t({ ko: 'PC 추가', en: 'Add PC' }) : t({ ko: '연결 설정', en: 'Connection' })
  $('tab-files').hidden = $('tab-routines').hidden = !pc
  for (const button of $('tabs').children) {
    const selected = button.dataset.tab === state.tab
    button.setAttribute('aria-selected', String(selected))
    button.tabIndex = selected ? 0 : -1
    $(button.getAttribute('aria-controls')).hidden = !selected
  }
  const screenOff = !pc || Boolean(screenProblem(pc))
  for (const button of document.querySelectorAll('.screen-tool')) {
    button.hidden = !pc || state.tab !== 'display'
    button.disabled = screenOff
  }
  $('btn-reconnect').hidden = !pc
  setBusyMark($('btn-reconnect'), Boolean(pc) && state.check?.id === pc.id)
  $('btn-open-chat').hidden = !pc?.profile?.enabled || state.modelError?.status === 403
  // Every other tab, and a screen that failed, has its own main action.
  $('btn-open-chat').classList.toggle('primary', state.tab === 'display' && !screenOff)
  renderPicker()
}

async function ask(question) {
  const from = document.activeElement
  state.asking = true
  try {
    return await api.ui.confirm({ danger: true, ...question })
  } finally {
    state.asking = false
    // The app's dialog took the focus out of this page.
    from?.focus({ preventScroll: true })
  }
}

function setupProblem(message = '', look = 'destructive') {
  const box = $('status-setup')
  box.hidden = !message
  box.className = `conai-alert ${look}`
  box.lastElementChild.textContent = message
}

function discardDraft() {
  state.draft = null
  $('setup-form').reset()
  setupProblem()
}

const leaveDraft = async () => !state.draft?.dirty || await ask({
  title: t({ ko: '입력한 내용을 버릴까?', en: 'Discard what you entered?' }),
  description: t({ ko: '저장하지 않은 연결 정보와 인증 정보가 사라져.', en: 'The unsaved connection details and credentials will be lost.' }),
  confirmLabel: t({ ko: '버리기', en: 'Discard' }),
})

/** Forgets everything the tabs show about one PC. */
function clearPcViews() {
  Object.assign(state, { folder: '', files: null, filesError: '', truncated: false, uploadFailure: null, routines: null, routinesError: '', checkError: '', frameId: null })
  $('file-search').value = ''
  $('display-frame').removeAttribute('src')
  routineNotice()
}

function selectInstance(id) {
  if (state.activeId === id && !creating()) return
  discardDraft()
  state.activeId = id
  clearPcViews()
  if (id) remember(lastPc, id)
}

function switchTab(tab, topic, reload = false) {
  const pc = activeInstance()
  let ready
  if (!pc && (tab === 'files' || tab === 'routines')) tab = 'display'
  // Help opens at the page the person comes from.
  if (tab === 'guide' && !topic && state.tab !== 'guide') topic = ['files', 'routines'].find((key) => key === state.tab)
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
    if (state.routinePages.length) state.routines = null
    state.routinePages = []
    state.nextBefore = null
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

/** Why the remote screen cannot be shown, or ''. */
function screenProblem(pc) {
  const display = state.probes.get(pc.id)?.display
  return state.checkError || (display?.ok === false ? reason(display.error ?? '') : '')
}

/** The one screen for a PC that does not answer, and the wait before it. */
const checkingHtml = `<div class="blank"><span class="conai-spinner"></span><p class="muted">${t({ ko: '연결하는 중…', en: 'Connecting…' })}</p></div>`
const noPcText = t({ ko: 'PC에 연결할 수 없어', en: 'Cannot connect to the PC' })
const unreachableHtml = (title, message) => `<div class="blank">${icon('offline')}
  <h2>${esc(title)}</h2><p class="muted">${esc(message)}</p>
  <div class="toolbar">
    <button type="button" class="primary" data-reconnect>${t({ ko: '다시 연결', en: 'Reconnect' })}</button>
    <button type="button" data-go="setup">${t({ ko: '연결 설정', en: 'Connection' })}</button>
    <button type="button" class="ghost" data-topic="trouble">${t({ ko: '문제 해결', en: 'Get help' })}</button>
  </div>
</div>`

function renderScreen(pc) {
  const problem = screenProblem(pc)
  const waiting = state.check?.id === pc.id && state.check.cover
  $('screen-cover').hidden = !waiting && !problem
  $('display-frame').hidden = Boolean(problem)
  patch($('screen-cover'), waiting ? checkingHtml
    : problem ? unreachableHtml(pcDown(pc.id) ? noPcText : t({ ko: '원격 화면에 연결할 수 없어', en: 'Cannot connect to the screen' }), problem) : '')
}

function renderConnection(pc) {
  const probe = state.probes.get(pc.id)
  const display = probe?.display
  const [mcpText, mcpClass] = mcpStatus(pc)
  const screenText = !display ? t({ ko: '화면 미확인', en: 'Screen not checked' })
    : display.ok ? t({ ko: '화면 응답 정상', en: 'Screen OK' }) : t({ ko: '화면 오류', en: 'Screen error' })
  const screenClass = !display ? '' : display.ok ? 'ok' : 'destructive'
  $('display-status').className = `badge dot ${screenClass}`
  $('display-status').textContent = screenText
  $('mcp-status').className = `badge dot ${mcpClass}`
  $('mcp-status').textContent = mcpText
  $('profile-name').textContent = pc.profile?.name ?? t({ ko: '프로필 연결', en: 'Connect profile' })
  $('btn-profile').dataset.tip = pc.profile
    ? t({ ko: '채팅 프로필 설정 열기', en: 'Open chat profile settings' }) : t({ ko: '연결 설정 열기', en: 'Open connection settings' })
  for (const id of ['btn-check-header', 'btn-check-setup']) setBusyMark($(id), state.check?.id === pc.id)
  renderScreen(pc)
  renderHeader()
  if (state.draft?.id !== pc.id) return
  const profile = pc.profile
  const profileText = !profile ? t({ ko: '미연결', en: 'Not connected' })
    : !profile.enabled ? t({ ko: '사용 안 함', en: 'Off' })
    : profile.skillLinked ? t({ ko: 'EGO 스킬 연결됨', en: 'EGO skill linked' }) : t({ ko: 'EGO 스킬 미연결', en: 'EGO skill not linked' })
  const mcpError = probe?.mcpHealth.error ?? (pc.mcp.status?.state === 'error' ? pc.mcp.status.error : '')
  const problems = [...new Set([display?.error, mcpError].filter(Boolean).map(reason))]
  patch($('summary-kv'), `
    <dt>${t({ ko: '원격 화면', en: 'Remote screen' })}</dt><dd><span class="badge dot ${screenClass}">${screenText}</span></dd>
    <dt>${t({ ko: '외부 MCP', en: 'External MCP' })}</dt><dd><span class="badge dot ${mcpClass}">${mcpText}</span></dd>
    ${problems.map((text) => `<dt>${t({ ko: '연결 오류', en: 'Connection error' })}</dt><dd>${esc(text)}</dd>`).join('')}
    <dt>${t({ ko: '채팅 프로필', en: 'Chat profile' })}</dt><dd>${profileText}${profile ? `<button type="button" class="ghost" data-open="/chat/profiles?profile=${profile.id}">${t({ ko: '프로필 편집', en: 'Edit profile' })}</button>` : ''}</dd>
    ${probe ? `<dt>${t({ ko: '최근 확인', en: 'Last checked' })}</dt><dd>${formatDate(probe.checkedAt)}</dd>` : ''}`)
}

function renderDisplay(pc, reload = false) {
  const load = reload || state.frameId !== pc.id
  if (load) {
    state.frameId = pc.id
    $('display-frame').src = displayIframeUrl(pc, reload)
  }
  if (reload || !state.probes.has(pc.id)) void checkConnection(false, true)
  else renderConnection(pc)
}

async function runCheck(id) {
  const pc = state.instances.find((entry) => entry.id === id)
  if (!pc) throw new Error(t({ ko: '연결할 PC를 선택해줘.', en: 'Choose a PC first.' }))
  const probe = await call(`${pcPath(id)}/check`, { method: 'POST' })
  if (!state.instances.includes(pc)) return
  const recovered = state.probes.get(id)?.display.ok === false && probe.display.ok
  state.probes.set(id, probe)
  pc.mcp.status = probe.externalMcp
  if (id === state.activeId) {
    state.checkError = ''
    renderConnection(pc)
  }
  if (recovered && state.frameId === id) $('display-frame').src = displayIframeUrl(pc, true)
  publishSnapshot()
  return probe
}

/** Checks the PC in view. `announce` tells the result in a notice; `cover` waits over the remote screen. */
async function checkConnection(announce, cover = false) {
  const pc = activeInstance()
  const { id } = pc
  if (state.check?.id === id) return
  const check = state.check = { id, cover }
  renderConnection(pc)
  let problem = ''
  try {
    const probe = await runCheck(id)
    if (probe) problem = probe.display.error || probe.mcpHealth.error || (probe.externalMcp?.state === 'error' && probe.externalMcp.error) || ''
  } catch (error) {
    problem = error
    if (id === state.activeId && cover) state.checkError = reason(error)
  } finally {
    if (state.check === check) state.check = null
  }
  const current = activeInstance()
  if (current?.id !== id) return
  renderConnection(current)
  if (!announce || (state.tab === 'display' && screenProblem(current))) return
  if (problem) fail(problem, { key: 'check' })
  else notify(t({ ko: `${current.name} 연결 정상`, en: `${current.name} is connected` }) + ` · ${mcpStatus(current)[0]}`, { key: 'check' })
}

async function reconnect() {
  const pc = activeInstance()
  if (state.check?.id === pc.id) return
  if (state.tab === 'display') return renderDisplay(pc, true)
  state.frameId = null // The remote screen loads again when its tab opens.
  if (state.tab !== 'files') return checkConnection(true)
  const failed = Boolean(state.filesError)
  await Promise.all([checkConnection(!failed), refreshFiles()])
}

async function openFullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen()
    else await $('display-frame-wrap').requestFullscreen()
  } catch {
    openScreenTab()
  }
}
function openScreenTab() {
  window.open(displayIframeUrl(activeInstance()), '_blank', 'noopener')
}
function openProfile() {
  const { profile } = activeInstance()
  if (!profile) return switchTab('setup')
  void api.navigation.open(`/chat/profiles?profile=${profile.id}`).catch(fail)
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
  const notice = noAccess ? t({ ko: '채팅 활성화 상태와 접근 권한을 확인해줘.', en: 'Check that chat is on and that you have access to it.' })
    : state.modelError ? t({ ko: '채팅 모델을 불러오지 못했어.', en: 'Could not load the chat models.' })
    : missing ? t({ ko: '전용 프로필을 만들려면 먼저 채팅 모델을 추가해줘.', en: 'Add a chat model first to create a profile.' }) : ''
  $('model-notice').hidden = !notice
  $('model-issue').textContent = notice
  $('model-settings').textContent = noAccess ? t({ ko: '채팅 설정', en: 'Chat settings' }) : t({ ko: 'AI 연결', en: 'AI connections' })
  $('model-settings').dataset.open = noAccess ? '/settings?section=chat' : '/settings?section=llm'
  if (!state.draft.dirty && !keep && (noAccess || missing)) $('f-opt-profile').checked = false
  $('f-model-slot').innerHTML = `<option value="">${keep ? t({ ko: '현재 모델 유지', en: 'Keep current model' }) : t({ ko: '기본 채팅 모델', en: 'Default chat model' })}</option>` +
    models.map((model) => `<option value="${esc(model.id)}">${esc(model.label)}${model.ready ? '' : t({ ko: ' (미연결)', en: ' (not connected)' })}</option>`).join('')
  syncOptions()
}

const defaultName = t({ ko: '에이전트 PC', en: 'Agent PC' })
const detailsTitle = t({ ko: 'PC 정보', en: 'PC details' })
const keepsTokenText = t({ ko: '비우면 저장된 토큰 유지', en: 'Unchanged if left empty' })
const keepsPasswordText = t({ ko: '비우면 저장된 비밀번호 유지', en: 'Unchanged if left empty' })

function fillSetupForm(pc, env = 'compose') {
  discardDraft()
  const defaults = environments[env]
  state.draft = { id: pc?.id ?? null, env, dirty: false, profileNameEdited: Boolean(pc?.profile) }
  $('setup-heading').textContent = pc ? detailsTitle : t({ ko: '새 PC 연결', en: 'New PC' })
  $('f-id').readOnly = Boolean(pc)
  $('f-id').setCustomValidity('')
  $('f-id').value = pc?.id ?? nextSuggestedId()
  $('id-hint').hidden = Boolean(pc)
  $('f-name').value = pc?.name ?? (state.instances.length ? `${defaultName} ${state.instances.length + 1}` : defaultName)
  $('f-mcp-url').value = pc?.mcpUrl ?? defaults.mcpUrl
  $('f-display-url').value = pc?.displayUrl ?? defaults.displayUrl
  $('f-vnc-user').value = pc?.vncUser ?? 'admin'
  $('f-mcp-token').placeholder = pc?.mcp.hasAuthHeader ? keepsTokenText : t({ ko: 'PC의 /data/secrets/mcp-token 내용', en: 'From /data/secrets/mcp-token' })
  $('f-vnc-password').placeholder = pc?.hasVncPassword ? keepsPasswordText : t({ ko: 'PC의 /data/secrets/vnc-password 내용', en: 'From /data/secrets/vnc-password' })
  $('f-mcp-scope').value = pc?.mcp.scope ?? 'configure'
  $('f-mcp-timeout').value = String(pc?.mcp.timeoutSeconds ?? 180)
  $('f-profile-name').value = pc?.profile?.name ?? `${$('f-name').value} (EGO)`
  $('f-profile-name').readOnly = Boolean(pc?.profile)
  $('f-opt-skill').closest('label').hidden = Boolean(pc?.profile?.skillLinked)
  renderModelOptions()
  $('btn-cancel-add').hidden = Boolean(pc)
  $('btn-revert').hidden = true
  $('remove-pc').hidden = $('instance-summary').hidden = !pc
  if (pc) renderConnection(pc)
}

async function openCreatePc(env = 'compose') {
  if (state.instances.length >= maxPcs || !await leaveDraft()) return
  fillSetupForm(null, env)
  switchTab('setup')
  document.querySelector('.setup-scroll').scrollTop = 0
  $('f-name').focus({ preventScroll: true })
  $('f-name').select()
}

function onSetupInput(event) {
  const draft = state.draft
  if (!draft) return
  if (event.target.id === 'f-id') {
    const taken = creating() && state.instances.some((pc) => pc.id === event.target.value)
    event.target.setCustomValidity(taken ? t({ ko: '이미 등록된 ID야. 다른 ID를 입력해줘.', en: 'This ID is taken. Enter another one.' }) : '')
  }
  if (event.target.id === 'f-profile-name') draft.profileNameEdited = Boolean(event.target.value.trim())
  if (!draft.profileNameEdited && ['f-id', 'f-name'].includes(event.target.id)) {
    const base = $('f-name').value.trim() || $('f-id').value.trim() || defaultName
    $('f-profile-name').value = `${base} (EGO)`
  }
  if (event.target.type === 'checkbox') syncOptions()
  if (!draft.dirty) {
    draft.dirty = true
    setupProblem()
    $('btn-revert').hidden = creating()
    publishSnapshot()
  }
}

/** Locks the page while the connection is saved or removed; the pressed button shows the work and gets the focus back. */
function setBusy(value, button) {
  state.busy = value
  $('pc-picker').disabled = $('btn-more').disabled = value
  $('tabs').inert = value
  $('setup-fields').disabled = value
  for (const item of document.querySelectorAll('#setup-form button, #btn-reconnect, #btn-open-chat')) item.disabled = value && item !== button
  setBusyMark(button, value)
  if (!value && document.activeElement === document.body) button.focus({ preventScroll: true })
}

async function saveSetup(connect) {
  if (state.busy || state.asking || !$('setup-form').reportValidity()) return
  const id = $('f-id').value
  const token = $('f-mcp-token').value.trim()
  if (!connect && token && $('f-opt-mcp').checked && !await ask({
    title: t({ ko: '접속 정보만 저장할까?', en: 'Save without connecting?' }),
    description: t({ ko: '입력한 MCP 토큰과 자동 연결 옵션은 저장하지 않아.', en: 'The MCP token and the automatic setup options will not be saved.' }),
    confirmLabel: t({ ko: '접속 정보만 저장', en: 'Save only' }), danger: false,
  })) return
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
  const button = connect ? $('btn-save-setup') : $('btn-save-only')
  const openScreen = { action: { label: t({ ko: '화면 보기', en: 'View screen' }), run: () => switchTab('display') } }
  setupProblem()
  setBusy(true, button)
  let saved
  try {
    saved = creating()
      ? await call(instancesPath, jsonInit('POST', payload))
      : await call(pcPath(id), jsonInit('PUT', payload))
    const index = state.instances.findIndex((pc) => pc.id === id)
    const slot = index < 0 ? state.instances.length : index
    state.instances[slot] = saved
    state.activeId = id
    remember(lastPc, id)
    state.probes.delete(id)
    clearPcViews()
    state.draft.id = id
    $('f-id').readOnly = true
    $('f-vnc-password').value = ''
    $('btn-cancel-add').hidden = true
    renderHeader()
    if (!connect) {
      fillSetupForm(saved)
      notify(t({ ko: '접속 정보만 저장했어. 외부 MCP와 채팅 프로필은 그대로야.', en: 'Connection details saved. External MCP and the chat profile did not change.' }), openScreen)
      return
    }

    const result = await call(`${pcPath(id)}/setup`, jsonInit('POST', options))
    state.instances[slot] = result.instance
    fillSetupForm(result.instance)
    $('f-opt-mcp').checked = options.registerMcp
    $('f-opt-profile').checked = options.createProfile
    $('f-opt-skill').checked = options.linkSkill
    syncOptions()
    const probe = await runCheck(id).catch(() => null)
    const problem = result.mcpError || (probe ? probe.display.error || probe.mcpHealth.error
      : t({ ko: '상태를 확인하지 못했어. 저장된 연결 확인을 눌러줘.', en: 'Could not check it. Press “Check saved connection”.' }))
    if (problem) {
      setupProblem(`${t({ ko: 'PC는 저장했어.', en: 'The PC is saved.' })} ${reason(problem)}`)
    } else if (options.createProfile && options.linkSkill && !result.instance.profile?.skillLinked) {
      setupProblem(t({ ko: 'PC는 연결했어. 플러그인 관리에서 EGO 스킬을 확인해줘.', en: 'The PC is connected. Check the EGO skill in Plugin management.' }), 'warn')
    } else {
      notify(t({ ko: `${result.instance.name}에 연결했어.`, en: `Connected to ${result.instance.name}.` }), openScreen)
    }
  } catch (error) {
    if (saved) {
      const current = await call(pcPath(id)).catch(() => saved)
      state.instances[state.instances.findIndex((pc) => pc.id === id)] = current
      $('remove-pc').hidden = $('instance-summary').hidden = false
      $('id-hint').hidden = true
      $('setup-heading').textContent = detailsTitle
      if (current.hasVncPassword) $('f-vnc-password').placeholder = keepsPasswordText
      renderConnection(current)
    }
    const outcome = saved ? t({ ko: '접속 정보는 저장했어. 자동 연결에 실패했어.', en: 'The connection details are saved, but the automatic setup failed.' })
      : t({ ko: '저장하지 못했어.', en: 'Could not save.' })
    setupProblem(`${outcome} ${reason(error)}`)
  } finally {
    setBusy(false, button)
    renderHeader()
    publishSnapshot()
  }
}

async function deletePc() {
  const pc = activeInstance()
  if (!await ask({
    title: t({ ko: 'PC 등록을 해제할까?', en: 'Remove this PC?' }),
    description: t({
      ko: `${pc.name} (${pc.id})의 접속 정보가 삭제돼. 컨테이너와 파일, 외부 MCP, 채팅 프로필, 루틴은 남아.`,
      en: `The connection details of ${pc.name} (${pc.id}) will be deleted. Its container, files, external MCP server, chat profile and routines stay.`,
    }),
    confirmLabel: t({ ko: '등록 해제', en: 'Remove' }),
  })) return
  setBusy(true, $('btn-delete-pc'))
  try {
    await call(pcPath(pc.id), { method: 'DELETE' })
    state.instances = state.instances.filter((item) => item.id !== pc.id)
    state.probes.delete(pc.id)
    selectInstance(state.instances[0]?.id ?? null)
    switchTab('display')
    notify(t({ ko: `${pc.name} 등록을 해제했어.`, en: `Removed ${pc.name}.` }))
  } catch (error) {
    fail(error)
  } finally {
    setBusy(false, $('btn-delete-pc'))
  }
}

const imagePattern = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i
const videoPattern = /\.(?:mp4|webm|mov)$/i
const basename = (path) => path.split('/').at(-1)
const fileKey = (pcId, path) => `${pcId}:${path}`

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function renderFilePath() {
  const parts = [t({ ko: '작업 폴더', en: 'Workspace' }), ...(state.folder ? state.folder.split('/') : [])]
  const crumb = (index) => `<button type="button" class="ghost" data-folder="${esc(parts.slice(1, index + 1).join('/'))}">${esc(parts[index])}</button><span aria-hidden="true">/</span>`
  const last = parts.length - 1
  // Folders between the first and the open one wait behind … so the path stays on one line.
  const middle = last > 2 ? `<button type="button" class="ghost" id="btn-path-more" aria-label="${t({ ko: '사이 폴더', en: 'Folders in between' })}" aria-haspopup="menu">…</button><span aria-hidden="true">/</span>`
    : last === 2 ? crumb(1) : ''
  patch($('file-path'), `${last ? crumb(0) : ''}${middle}<span aria-current="page" title="${esc(state.folder)}">${esc(parts[last])}</span>`)
}

function openPathMenu() {
  const parts = state.folder.split('/').slice(0, -1)
  openMenu($('btn-path-more'), parts.map((part, index) => ({
    label: part, icon: icon('folder'), run: () => refreshFiles(parts.slice(0, index + 1).join('/')),
  })))
}

/** The end of a long name (its number and extension) stays visible when the middle is cut. */
function fileName(name) {
  const cut = name.length > 24 ? name.length - 10 : name.length
  return `<span>${esc(name.slice(0, cut))}</span>${cut < name.length ? `<span>${esc(name.slice(cut))}</span>` : ''}`
}

const fileActions = [
  ['library', t({ ko: '라이브러리에 저장', en: 'Save to Library' }), 'library'],
  ['store', t({ ko: '파일함에 저장', en: 'Save to CoNAI Files' }), 'store'],
  ['download', t({ ko: '다운로드', en: 'Download' }), 'download'],
  ['delete', t({ ko: '삭제', en: 'Delete' }), 'trash'],
]
const isMedia = (path) => imagePattern.test(path) || videoPattern.test(path)
const actionsFor = (path) => fileActions.filter(([action]) => action !== 'library' || isMedia(path))

function fileRow(entry) {
  const path = esc(entry.path)
  const name = basename(entry.path)
  const isFolder = entry.type === 'dir'
  const glyph = isFolder ? 'folder' : imagePattern.test(name) ? 'image' : videoPattern.test(name) ? 'video' : 'file'
  const main = `${icon(glyph)}
    <span class="file-name" title="${path}">${fileName(name)}</span>
    <span class="file-meta"><span>${isFolder ? t({ ko: '폴더', en: 'Folder' }) : formatBytes(entry.size)}</span><span>${formatDate(entry.modifiedAt)}</span></span>`
  if (isFolder) return `<li><button type="button" class="conai-list-row file-row" data-folder="${path}">${main}${icon('next')}</button></li>`
  const button = (action, label, glyphName) => `<button type="button" class="conai-icon-button" data-file="${action}" data-path="${path}" data-tip="${label}" aria-label="${esc(name)} ${label}">${icon(glyphName)}</button>`
  return `<li class="conai-list-row file-row">${main}
    <span class="file-actions">${narrow.matches ? button('menu', t({ ko: '더보기', en: 'More' }), 'more') : actionsFor(name).map((item) => button(...item)).join('')}</span>
  </li>`
}

const retryText = t({ ko: '다시 시도', en: 'Try again' })
/** The last row of a cut list. The PC does not tell how many entries it left out. */
const cutHtml = `<li class="conai-empty">${t({ ko: '이 폴더에 항목이 더 있어. 나머지는 원격 화면이나 채팅에서 확인해.', en: 'This folder has more items. Use the remote screen or a chat to see the rest.' })}</li>`
const skeletonHtml = '<li class="conai-list-row skeleton-row" aria-hidden="true"><span class="conai-skeleton"></span></li>'.repeat(8)

function renderFiles() {
  const { files, filesError, filesLoading } = state
  // Nothing of this PC could be read: the whole tab is the one "cannot connect" screen.
  const offline = filesError && !state.folder
  $('files-offline').hidden = !offline
  if (offline) {
    patch($('files-offline'), filesLoading ? checkingHtml
      : unreachableHtml(pcDown(state.activeId) ? noPcText : t({ ko: '파일을 불러오지 못했어', en: 'Could not load the files' }), filesError))
  }
  renderFilePath()
  setBusyMark($('btn-files-refresh'), filesLoading)
  $('file-search').disabled = !files
  patch($('files-list'), !files && !filesError ? skeletonHtml
    : filesError ? `<li class="conai-empty">${icon('alert')}<span>${esc(filesError)}</span><button type="button" id="btn-files-retry">${retryText}</button></li>`
    : files.length ? files.map(fileRow).join('') + `<li class="conai-empty" id="files-none" hidden>${icon('search')}<span>${t({ ko: '일치하는 파일이나 폴더가 없어.', en: 'No matching files or folders.' })}</span><button type="button" id="btn-search-clear">${t({ ko: '검색 지우기', en: 'Clear search' })}</button></li>${state.truncated ? cutHtml : ''}`
    : `<li class="conai-empty">${icon('folder')}<span>${t({ ko: '빈 폴더야.', en: 'This folder is empty.' })}</span></li>`, { neighbour: true })
  filterFiles()
  markFiles()
}

/** Hides the rows that do not match instead of drawing hundreds of them on every key. */
function filterFiles() {
  const { files } = state
  const query = $('file-search').value.trim().toLowerCase()
  let shown = 0
  if (files?.length) {
    const rows = $('files-list').children
    files.forEach((item, index) => {
      const match = basename(item.path).toLowerCase().includes(query)
      rows[index].hidden = !match
      if (match) shown++
    })
    $('files-none').hidden = shown > 0
  }
  $('file-count').textContent = !files ? '' : query ? t({ ko: `검색 결과 ${shown}개`, en: plural(shown, 'result') })
    : state.truncated ? t({ ko: `처음 ${files.length}개만 표시`, en: `First ${files.length} only` }) : t({ ko: `${files.length}개`, en: plural(files.length, 'item') })
}

/** The pressed button of a file shows the work; its other buttons wait. */
function markFiles() {
  for (const button of $('files-list').querySelectorAll('[data-file]')) {
    const action = state.fileBusy.get(fileKey(state.activeId, button.dataset.path))
    const pressed = Boolean(action) && [action, 'menu'].includes(button.dataset.file)
    setBusyMark(button, pressed)
    button.disabled = Boolean(action) && !pressed
  }
}

const closeText = t({ ko: '닫기', en: 'Close' })

function renderUpload() {
  const { upload, uploadFailure } = state
  const foot = $('files-foot')
  foot.className = `pane-foot${uploadFailure && !upload ? ' conai-alert destructive' : ''}`
  $('btn-files-upload').disabled = $('btn-files-pick-library').disabled = Boolean(upload)
  const elsewhere = upload && upload.pc.id !== state.activeId && esc(pcLabel(upload.pc))
  patch(foot, upload
    ? `<span class="upload-name">${elsewhere ? t({ ko: `${elsewhere}의 inbox에 올리는 중`, en: `Uploading to inbox on ${elsewhere}` }) : t({ ko: 'inbox에 올리는 중', en: 'Uploading to inbox' })} · ${upload.index + 1} / ${upload.total} · ${esc(upload.name)}</span>
      <progress aria-label="${t({ ko: '전송 진행', en: 'Upload progress' })}" max="${upload.total}" ${upload.total > 1 ? `value="${upload.index}"` : ''}></progress>
      <button type="button" data-upload="stop">${t({ ko: '중지', en: 'Stop' })}</button>`
    : uploadFailure
      ? `${icon('alert')}<span title="${esc(uploadFailure.names)}">${esc(uploadFailure.text)}</span>
        ${uploadFailure.items.length ? `<button type="button" data-upload="retry">${t({ ko: '다시 올리기', en: 'Try again' })}</button>` : ''}
        <button type="button" class="conai-icon-button" data-upload="dismiss" data-tip="${closeText}" aria-label="${closeText}">${icon('close')}</button>`
      : `<span>${t({ ko: '업로드 위치 <code>inbox/</code> · 파일당 최대 50 MiB', en: 'Uploads go to <code>inbox/</code> · up to 50 MiB per file' })}</span>`)
}

async function refreshFiles(folder = state.folder) {
  listRequest?.abort()
  const request = listRequest = new AbortController()
  const fromList = $('files-list').contains(document.activeElement)
  if (folder !== state.folder) {
    $('file-search').value = ''
    Object.assign(state, { folder, files: null, filesError: '', truncated: false })
    $('files-scroll').scrollTop = 0
  }
  state.filesLoading = true
  renderFiles()
  renderUpload()
  try {
    const params = new URLSearchParams({ path: folder, depth: '1', limit: String(listLimit) })
    const result = await call(`${pcPath(state.activeId)}/files?${params}`, { signal: request.signal })
    if (request.signal.aborted) return
    state.files = result.entries.filter((item) => item.type === 'file' || item.type === 'dir')
      .sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir'))
    state.truncated = result.truncated
    state.filesError = ''
  } catch (error) {
    if (request.signal.aborted) return
    if (state.files) fail(error, { key: 'files' })
    else state.filesError = reason(error)
  }
  state.filesLoading = false
  renderFiles()
  if (fromList && document.activeElement === document.body) {
    const first = $('files-list').querySelector('button') ?? $('file-path').querySelector('button')
    first?.focus({ preventScroll: true })
  }
  publishSnapshot()
}

const listNames = (names) => names.slice(0, 3).join(', ') + (names.length > 3 ? t({ ko: ` 외 ${names.length - 3}개`, en: ` and ${names.length - 3} more` }) : '')

/** Sends files from this computer, or (`fromLibrary`) library media, to the PC's inbox one after another. */
async function sendFiles(items, fromLibrary = false) {
  if (state.upload || !items?.length) return
  const pc = activeInstance()
  const base = `${pcPath(pc.id)}/files`
  const startFolder = state.folder
  const nameOf = (item) => item.name || item.fileName || item.compositeHash.slice(0, 12)
  const upload = state.upload = { pc, total: items.length, index: 0, name: nameOf(items[0]), stop: new AbortController() }
  state.uploadFailure = null
  renderUpload()
  publishSnapshot()
  const failed = []
  let done = 0
  try {
    if (!fromLibrary) {
      // An inbox or a file that does not exist yet has nothing to replace.
      const list = (query) => call(`${base}?${new URLSearchParams(query)}`).catch((error) => {
        if (error.status !== 404) throw error
        return { entries: [] }
      })
      const same = []
      try {
        const inbox = await list({ path: 'inbox', depth: '1', limit: String(listLimit) })
        const listed = new Set(inbox.entries.map((entry) => basename(entry.path)))
        for (const item of items) {
          // A cut list may lack the name, so the PC is asked for that file.
          if (listed.has(item.name) || (inbox.truncated && (await list({ path: `inbox/${item.name}` })).entries.length)) same.push(item)
        }
      } catch (error) {
        // Nothing is sent while it is unknown what it would replace.
        failed.push(...items.map((item) => ({ item, text: reason(error) })))
        return
      }
      if (same.length && !await ask({
        title: t({ ko: `inbox에 같은 이름이 ${same.length}개 있어. 덮어쓸까?`, en: `Replace ${plural(same.length, 'file')} in inbox?` }),
        description: `${listNames(same.map(nameOf))} · ${t({ ko: 'PC에 있던 파일은 되돌릴 수 없어.', en: 'What is on the PC now cannot be recovered.' })}`,
        confirmLabel: t({ ko: '덮어쓰기', en: 'Replace' }),
      })) return
    }
    for (const [index, item] of items.entries()) {
      if (upload.stop.signal.aborted) break
      Object.assign(upload, { index, name: nameOf(item) })
      renderUpload()
      try {
        if (fromLibrary) {
          await call(`${base}/push`, { ...jsonInit('POST', { compositeHash: item.compositeHash }), signal: upload.stop.signal })
        } else if (item.size > maxFileBytes) {
          failed.push({ item, tooBig: true, text: t({ ko: '파일 하나는 50 MiB까지 보낼 수 있어.', en: 'A file can be 50 MiB at most.' }) })
          continue
        } else {
          const form = new FormData()
          form.append('file', item, item.name)
          form.append('dir', 'inbox')
          await call(`${base}/upload`, { method: 'POST', body: form, signal: upload.stop.signal })
        }
        done++
      } catch (error) {
        if (upload.stop.signal.aborted) break
        failed.push({ item, text: reason(error) })
      }
    }
  } finally {
    state.upload = null
    const here = pc.id === state.activeId
    if (failed.length && here) {
      const names = failed.map(({ item }) => nameOf(item))
      state.uploadFailure = {
        fromLibrary, items: failed.filter((entry) => !entry.tooBig).map((entry) => entry.item), names: names.join('\n'),
        text: t({
          ko: `${done ? `${done}개는 올렸어. ` : ''}${failed.length}개를 못 올렸어: ${listNames(names)}. ${failed[0].text}`,
          en: `${done ? `${done} uploaded. ` : ''}${failed.length} failed: ${listNames(names)}. ${failed[0].text}`,
        }),
      }
    }
    renderUpload()
    publishSnapshot()
    const inView = here && state.tab === 'files' && state.folder === startFolder
    if (done && inView) void refreshFiles('inbox')
    const stopped = upload.stop.signal.aborted
    if (stopped || (done && !failed.length) || (failed.length && !(here && state.tab === 'files'))) {
      notify(stopped ? t({ ko: `전송을 멈췄어. ${items.length}개 중 ${done}개를 올렸어.`, en: `Upload stopped. ${done} of ${plural(items.length, 'file')} uploaded.` })
        : failed.length ? t({ ko: `${pc.name}에 ${failed.length}개를 못 올렸어. ${failed[0].text}`, en: `Could not upload ${plural(failed.length, 'file')} to ${pc.name}. ${failed[0].text}` })
        : t({ ko: `${pc.name}의 inbox에 ${done}개를 올렸어.`, en: `Uploaded ${plural(done, 'file')} to inbox on ${pc.name}.` }), { key: 'upload', ...(failed.length && !stopped && { tone: 'error' }) })
    }
  }
}

async function pickFromLibrary() {
  try {
    await sendFiles(await api.pickMedia({ kind: 'all', max: 10, title: t({ ko: '에이전트 PC로 보낼 미디어 선택', en: 'Choose media to send to the PC' }) }), true)
  } catch (error) {
    fail(error)
  }
}

async function handleFile(action, path) {
  const pc = activeInstance()
  const name = basename(path)
  const base = `${pcPath(pc.id)}/files`
  const key = fileKey(pc.id, path)
  if (state.asking || state.fileBusy.has(key)) return
  if (action === 'delete' && !await ask({
    title: t({ ko: '파일을 삭제할까?', en: 'Delete this file?' }),
    description: t({ ko: `${pc.name}에서 /data/workspace/${path} 파일을 삭제해. 되돌릴 수 없어.`, en: `/data/workspace/${path} will be deleted from ${pc.name}. This cannot be undone.` }),
    confirmLabel: t({ ko: '삭제', en: 'Delete' }),
  })) return
  const options = { key: `file:${key}` }
  state.fileBusy.set(key, action)
  markFiles()
  try {
    if (action === 'download') {
      await api.app.download(`${base}/download?path=${encodeURIComponent(path)}`, name)
    } else if (action === 'delete') {
      await call(`${base}?path=${encodeURIComponent(path)}`, { method: 'DELETE' })
      if (pc.id === state.activeId) {
        const list = $('files-list')
        const held = list.contains(document.activeElement)
        const at = state.files?.findIndex((item) => item.path === path) ?? -1
        const next = at < 0 ? undefined : state.files[at + 1] ?? state.files[at - 1]
        state.files = state.files?.filter((item) => item.path !== path) ?? null
        renderFiles()
        if (held && next) list.querySelector(`.file-actions > :last-child[data-path="${CSS.escape(next.path)}"]`)?.focus({ preventScroll: true })
      }
      publishSnapshot()
      notify(t({ ko: `${name} 파일을 삭제했어.`, en: `Deleted ${name}.` }), options)
    } else {
      const importToLibrary = action === 'library'
      const result = await call(`${base}/pull`, jsonInit('POST', { remotePath: path, importToLibrary }))
      const openStore = { action: { label: t({ ko: '파일함 열기', en: 'Open Files' }), run: () => api.navigation.open('/files') } }
      if (importToLibrary && !result.composite_hash) {
        fail(t({ ko: `${name}: 파일함에는 저장했는데 라이브러리에는 못 넣었어. 이미지나 영상 파일인지 확인해줘.`, en: `${name} is saved to Files, but could not be added to the Library. Check that it is an image or a video.` }), options)
      } else {
        notify(importToLibrary ? t({ ko: `${result.name} 파일을 라이브러리와 파일함에 저장했어.`, en: `Saved ${result.name} to the Library and Files.` })
          : t({ ko: `${result.name} 파일을 파일함의 에이전트 PC / ${pc.id} 폴더에 저장했어.`, en: `Saved ${result.name} to Files, in 에이전트 PC / ${pc.id}.` }), { ...options, ...openStore })
      }
    }
  } catch (error) {
    notify(`${name}: ${reason(error)}`, { ...options, tone: 'error' })
  } finally {
    state.fileBusy.delete(key)
    markFiles()
  }
}

function openFileMenu(button) {
  const { path } = button.dataset
  openMenu(button, [{ heading: basename(path) }, ...actionsFor(path).flatMap(([action, label, glyph]) => [
    action === 'delete' && '-',
    { label, icon: icon(glyph), danger: action === 'delete', run: () => handleFile(action, path) },
  ])], { label: basename(path) })
}

const routineStates = {
  active: [t({ ko: '예약 중', en: 'Scheduled' }), 'ok'],
  paused: [t({ ko: '일시정지', en: 'Paused' }), ''],
  completed: [t({ ko: '완료', en: 'Done' }), ''],
  error_stopped: [t({ ko: '오류로 중지', en: 'Stopped' }), 'destructive'],
}
const lastResults = { ok: t({ ko: '성공', en: 'OK' }), skipped: t({ ko: '건너뜀', en: 'Skipped' }), failed: t({ ko: '실패', en: 'Failed' }) }

const openChatText = t({ ko: '대화 열기', en: 'Open chat' })
const editText = t({ ko: '수정', en: 'Edit' })

function routineRow(routine) {
  const [label, cls] = routine.running ? [t({ ko: '실행 중', en: 'Running' }), 'ok'] : routineStates[routine.status] ?? [t({ ko: '상태 미확인', en: 'Unknown' }), '']
  const schedule = routine.scheduleType === 'once' ? `${t({ ko: '한 번', en: 'Once' })} · ${formatDate(routine.runAt)}`
    : routine.scheduleType === 'interval' ? t({ ko: `${routine.intervalMinutes}분마다`, en: `Every ${routine.intervalMinutes} min` })
    : `${t({ ko: '매일', en: 'Daily' })} ${routine.dailyTime} · ${routine.timezone}`
  const limit = routine.maxRunCount ? ` / ${routine.maxRunCount}` : ''
  const runs = t({ ko: `${routine.runCount}${limit}회 실행`, en: limit ? `${routine.runCount}${limit} runs` : plural(routine.runCount, 'run') })
  const problem = routine.status === 'error_stopped' ? t({ ko: routine.stopReason, en: routine.lastError }) : routine.lastResult === 'failed' && routine.lastError
  const name = esc(routine.name)
  return `<li class="conai-list-row routine-row">
    <div class="conai-row-main">
      <div class="routine-name"><strong title="${name}">${name}</strong><span class="badge dot ${cls}">${label}</span></div>
      <span class="routine-meta">${esc(schedule)} · ${runs}</span>
      ${problem ? `<span class="routine-problem">${esc(reason(problem))}</span>` : ''}
    </div>
    <div class="routine-times">
      <span>${t({ ko: '다음 실행', en: 'Next run' })} <b>${formatDate(routine.nextRunAt)}</b></span>
      <span>${t({ ko: '최근 결과', en: 'Last result' })} <b>${lastResults[routine.lastResult] ?? t({ ko: '기록 없음', en: 'None' })}</b></span>
    </div>
    <div class="routine-actions">
      ${routine.threadId ? `<button type="button" class="conai-icon-button" data-thread="${esc(routine.threadId)}" data-routine="${esc(routine.id)}" data-tip="${openChatText}" aria-label="${name} ${openChatText}">${icon('chat')}</button>` : ''}
      <button type="button" class="conai-icon-button" data-open="/chat/routines?routine=${esc(routine.id)}" data-tip="${editText}" aria-label="${name} ${editText}">${icon('edit')}</button>
    </div>
  </li>`
}

function routineNotice(message = '') {
  $('routine-notice').hidden = !message
  $('routine-notice').lastElementChild.textContent = message
}

function renderRoutines() {
  const { routines, routinesError } = state
  const { profile } = activeInstance()
  const paged = Boolean(state.routinePages.length || state.nextBefore)
  $('routine-profile').textContent = $('routine-profile').title = profile?.name ?? t({ ko: '루틴', en: 'Routines' })
  $('btn-new-routine').hidden = !profile?.enabled
  $('btn-routines-refresh').hidden = !profile
  $('routine-count').textContent = routines && !paged ? t({ ko: `${routines.length}개`, en: plural(routines.length, 'routine') }) : ''
  $('routine-pages').hidden = !paged
  $('routine-prev').disabled = !state.routinePages.length
  $('routine-next').disabled = !state.nextBefore || Boolean(routinesError)
  $('routine-page').textContent = t({ ko: `${state.routinePages.length + 1}페이지`, en: `Page ${state.routinePages.length + 1}` })
  patch($('routines-list'), !profile
    ? `<li class="conai-empty">${icon('bot')}<span>${t({ ko: '먼저 채팅 프로필을 연결해줘.', en: 'Connect a chat profile first.' })}</span><button type="button" class="primary" data-go="setup">${t({ ko: '연결 설정', en: 'Connection' })}</button></li>`
    : routinesError ? `<li class="conai-empty">${icon('alert')}<span>${t({ ko: '루틴을 불러오지 못했어.', en: 'Could not load the routines.' })} ${esc(routinesError)}</span><button type="button" id="btn-routines-retry">${retryText}</button></li>`
    : !routines ? skeletonHtml
    : routines.length ? routines.map(routineRow).join('')
    : `<li class="conai-empty">${icon('routine')}<span>${t({ ko: '이 프로필의 전용 방과 1:1 채팅에 등록된 루틴이 없어.', en: 'This profile has no routines in its own room or 1:1 chats.' })}</span></li>`, { neighbour: true })
}

async function refreshRoutines() {
  listRequest?.abort()
  const request = listRequest = new AbortController()
  const { profile } = activeInstance()
  const before = state.routinePages.at(-1)
  if (!profile) {
    state.routines = null
    routineNotice()
    return renderRoutines()
  }
  $('btn-new-routine').dataset.open = `/chat/routines?newProfile=${profile.id}`
  setBusyMark($('btn-routines-refresh'), true)
  renderRoutines()
  try {
    const page = await call(`/api/chat-routines/profiles/${profile.id}${before ? `?before=${before}` : ''}`, { signal: request.signal })
    if (request.signal.aborted) return
    Object.assign(state, { routines: page.items, nextBefore: page.nextBefore, routinesError: '' })
    routineNotice(page.paused ? t({ ko: '자동화 전체 멈춤이 켜져 있어. 예약한 루틴은 실행되지 않아.', en: 'All automation is stopped. Scheduled routines do not run.' })
      : profile.enabled ? '' : t({ ko: '연결된 프로필이 꺼져 있어. 채팅 프로필 설정을 확인해줘.', en: 'The connected profile is off. Check its chat profile settings.' }))
  } catch (error) {
    if (request.signal.aborted) return
    if (state.routines) fail(error, { key: 'routines' })
    else {
      state.routinesError = reason(error)
      routineNotice()
    }
  }
  setBusyMark($('btn-routines-refresh'), false)
  renderRoutines()
  publishSnapshot()
}

/** Another page of routines: the old rows make room at once. */
function turnRoutines() {
  Object.assign(state, { routines: null, routinesError: '' })
  $('routines-scroll').scrollTop = 0
  void refreshRoutines()
}

function buildGuideMenu() {
  $('install-list').innerHTML = Object.entries(environments).map(([key, item]) => `
    <button type="button" class="conai-list-row" data-topic="${key}">
      <span class="conai-row-main"><strong>${item.title}</strong><span class="muted">${item.summary}</span></span>
      ${icon('next')}
    </button>`).join('')
  const sections = [
    [t({ ko: '설치', en: 'Install' }), Object.keys(environments)],
    [t({ ko: '사용 방법', en: 'How to use' }), ['chat', 'files', 'routines', 'trouble']],
  ]
  $('guide-nav').innerHTML = sections.map(([title, keys]) => `
    <span class="conai-overline">${title}</span>
    ${keys.map((key) => `<button type="button" class="conai-nav-item" data-topic="${key}">${topics[key].title}</button>`).join('')}`).join('')
  $('guide-select').innerHTML = sections.map(([title, keys]) => `<optgroup label="${title}">
    ${keys.map((key) => `<option value="${key}">${topics[key].title}</option>`).join('')}</optgroup>`).join('')
}

const copyText = t({ ko: '복사', en: 'Copy' })

function guideDetails(step) {
  const fields = step.fields?.map(([name, value]) => `<dt>${esc(name)}</dt><dd><code>${esc(value)}</code></dd>`).join('')
  const commands = (step.commands ?? []).map(({ label, code }) => `<div class="command">
    <div class="toolbar"><span>${esc(label)}</span><button type="button" class="ghost" data-copy aria-label="${esc(label)} ${copyText}">${copyText}</button></div>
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
      title: t({ ko: 'CoNAI에 연결', en: 'Connect it to CoNAI' }),
      text: t({
        ko: '아래 주소와 확인한 인증 정보를 입력하고 ‘저장하고 연결’을 눌러. 토큰과 비밀번호는 채팅에 붙여 넣지 마.',
        en: 'Enter these addresses and the credentials you looked up, then press “Save and connect”. Never paste the token or the password into a chat.',
      }),
      fields: [
        [t({ ko: 'MCP 주소', en: 'MCP address' }), item.mcpUrl],
        [t({ ko: 'KasmVNC 주소', en: 'KasmVNC address' }), item.displayUrl],
        [t({ ko: '기본 사용자 이름', en: 'Default user name' }), 'admin'],
      ],
    })
  }
  const target = { chat: 'display', routines: 'routines', files: 'files', trouble: 'setup' }[key]
  const backToDraft = state.draft?.dirty && installing
  let action
  if (backToDraft) {
    action = `<button type="button" class="primary" data-go="setup">${t({ ko: '입력 중인 설정으로 돌아가기', en: 'Back to setup' })}</button>`
  } else if (installing) {
    action = state.instances.length < maxPcs
      ? `<button type="button" class="primary" id="btn-guide-apply">${t({ ko: '이 설정으로 PC 연결', en: 'Connect this way' })}</button>`
      : t({ ko: `최대 ${maxPcs}대까지 등록할 수 있어.`, en: `Up to ${maxPcs} PCs can be added.` })
  } else if (!activeInstance()) {
    action = `<button type="button" class="primary" data-go="setup">${t({ ko: 'PC 연결', en: 'Connect PC' })}</button>`
  } else {
    const targetName = $(`tab-${target}`).textContent
    action = `<button type="button" class="primary" data-go="${target}">${t({ ko: `${targetName} 열기`, en: `Open ${targetName}` })}</button>`
  }
  body.innerHTML = `<div class="guide-content">
    <header class="toolbar"><h2>${item.title}</h2><span class="conai-spacer"></span>${action}</header>
    <ol class="guide-steps">${steps.map((step) => `<li><h3>${step.title}</h3>${guideDetails(step)}</li>`).join('')}</ol>
    ${item.alternate ? `<details><summary>${item.alternate.title}</summary>${guideDetails(item.alternate)}</details>` : ''}
    ${installing ? `<button type="button" class="ghost" data-topic="trouble">${t({ ko: '연결 문제 해결', en: 'Troubleshooting' })}</button>` : ''}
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
      button.textContent = t({ ko: '직접 복사해줘', en: 'Copy it by hand' })
      return
    }
  }
  button.textContent = t({ ko: '복사됨', en: 'Copied' })
  setTimeout(() => { button.textContent = copyText }, 1400)
}

async function newChat() {
  const { profile } = activeInstance()
  const button = $('btn-open-chat')
  if (!profile?.enabled || state.busy || button.hasAttribute('aria-busy')) return
  setBusyMark(button, true)
  try {
    const thread = await call('/api/codex-chat/threads', jsonInit('POST', { profileId: profile.id }))
    await api.navigation.openChat(thread.id)
  } catch (error) {
    fail(error)
  } finally {
    setBusyMark(button, false)
  }
}

function bindEvents() {
  const on = (id, run) => $(id).addEventListener('click', run)
  $('tabs').addEventListener('click', (event) => {
    const tab = event.target.closest('button')?.dataset.tab
    if (tab && tab !== state.tab) switchTab(tab)
  })
  $('workspace').addEventListener('click', (event) => {
    const button = event.target.closest('button')
    if (!button || state.busy) return
    const { go, topic, open, thread, folder, file, path, upload } = button.dataset
    if (topic) switchTab('guide', topic)
    if (go) switchTab(go)
    if (open || thread) {
      if (state.tab === 'routines') {
        try { sessionStorage.setItem(returnToRoutines, state.activeId) } catch { /* Browser storage is optional. */ }
      }
      void (thread ? api.navigation.openChat(Number(thread)) : api.navigation.open(open)).catch(fail)
    }
    if (folder !== undefined) void refreshFiles(folder)
    if (file === 'menu') openFileMenu(button)
    else if (file) void handleFile(file, path)
    if (upload === 'stop') state.upload?.stop.abort()
    if (upload === 'retry') void sendFiles(state.uploadFailure.items, state.uploadFailure.fromLibrary)
    if (upload === 'dismiss') { state.uploadFailure = null; renderUpload() }
    if (button.hasAttribute('data-reconnect')) void reconnect()
    if (button.id === 'btn-path-more') openPathMenu()
    if (button.id === 'btn-files-retry') void refreshFiles()
    if (button.id === 'btn-search-clear') { $('file-search').value = ''; filterFiles(); $('file-search').focus() }
    if (button.id === 'btn-routines-retry') { state.routinesError = ''; void refreshRoutines(); $('btn-routines-refresh').focus() }
    if (button.id === 'btn-guide-apply') void openCreatePc(state.topic)
    if (button.hasAttribute('data-copy')) void copyCode(button)
  })
  on('pc-picker', openPicker)
  on('btn-more', openMore)
  on('btn-reconnect', reconnect)
  on('btn-fullscreen', openFullscreen)
  on('btn-open-tab', openScreenTab)
  on('btn-open-chat', newChat)
  on('btn-profile', openProfile)
  on('btn-check-header', () => checkConnection(true))
  on('btn-check-setup', () => checkConnection(true))
  on('btn-install-help', () => switchTab('guide', state.draft.env))
  on('btn-empty-add', () => { if (creating()) switchTab('setup'); else void openCreatePc() })
  on('btn-files-refresh', () => refreshFiles())
  on('btn-files-upload', () => $('files-input').click())
  on('btn-files-pick-library', pickFromLibrary)
  on('btn-routines-refresh', refreshRoutines)
  on('routine-prev', () => { state.routinePages.pop(); turnRoutines() })
  on('routine-next', () => {
    if (!state.routines) return
    state.routinePages.push(state.nextBefore)
    turnRoutines()
  })
  on('btn-save-only', () => saveSetup(false))
  on('btn-delete-pc', deletePc)
  on('btn-cancel-add', async () => {
    if (!await leaveDraft()) return
    discardDraft()
    switchTab('display')
  })
  on('btn-revert', async () => {
    if (!await leaveDraft()) return
    fillSetupForm(activeInstance())
    publishSnapshot()
  })
  $('guide-select').addEventListener('change', (event) => switchTab('guide', event.target.value))
  $('file-search').addEventListener('input', filterFiles)
  $('files-input').addEventListener('change', (event) => {
    const files = [...event.target.files]
    event.target.value = ''
    void sendFiles(files)
  })
  $('setup-form').addEventListener('input', onSetupInput)
  $('setup-form').addEventListener('submit', (event) => {
    event.preventDefault()
    void saveSetup(!$('btn-save-setup').hidden)
  })
  narrow.addEventListener('change', () => { if (state.tab === 'files') renderFiles() })
}

function renderStartup(message = '', retry = true) {
  $('startup').innerHTML = message
    ? `${icon('alert')}<h2>${t({ ko: 'PC 목록을 불러오지 못했어', en: 'Could not load the PC list' })}</h2><p class="muted">${esc(message)}</p>${retry ? `<button type="button" id="btn-retry" class="primary">${retryText}</button>` : ''}`
    : `<span class="conai-spinner"></span><p class="muted">${t({ ko: 'PC 목록을 불러오는 중…', en: 'Loading PCs…' })}</p>`
  $('btn-retry')?.addEventListener('click', loadInstances)
}

async function loadInstances() {
  renderStartup()
  try {
    state.instances = await call(instancesPath)
  } catch (error) {
    const forbidden = error.status === 401 || error.status === 403
    renderStartup(forbidden ? t({ ko: '관리자 계정으로 로그인해야 에이전트 PC를 사용할 수 있어.', en: 'Sign in as an administrator to use Agent PC.' }) : reason(error), !forbidden)
    api.ui.ready()
    return
  }
  let resume, last
  try {
    resume = sessionStorage.getItem(returnToRoutines)
    sessionStorage.removeItem(returnToRoutines)
    last = localStorage.getItem(lastPc)
  } catch { /* Open the first PC when storage is disabled. */ }
  const find = (id) => state.instances.find((item) => item.id === id)
  const routinesPc = find(resume)
  state.activeId = (routinesPc ?? find(last) ?? state.instances[0])?.id ?? null
  if (state.activeId) state.topic = 'chat'
  $('startup').hidden = true
  $('header').inert = false
  switchTab(routinesPc ? 'routines' : 'display')
  for (const bar of document.querySelectorAll('.screen-foot, .pane-foot, .setup-foot')) api.ui.keepClear(bar)
  api.ui.ready()
  try {
    state.models = await call('/api/codex-chat/model-options')
  } catch (error) {
    state.modelError = error
  }
  if (state.draft) renderModelOptions()
  if (activeInstance()) renderConnection(activeInstance())
}

async function boot() {
  function requireAccess() {
    if (!$('startup').hidden) throw new Error(t({ ko: 'PC 목록에 접근할 수 없어.', en: 'The PC list is not available.' }))
    if (state.busy || state.asking) throw new Error(t({ ko: '진행 중인 작업을 먼저 마쳐줘.', en: 'Finish the work in progress first.' }))
  }
  api = await connectPlugin({
    'agent-pc.select_instance': async ({ id, tab, topic } = {}) => {
      requireAccess()
      if (id && !state.instances.some((item) => item.id === id)) throw new Error(t({ ko: '등록된 PC를 선택해줘.', en: 'Choose a registered PC.' }))
      if (id && (id !== state.activeId || creating())) {
        if (state.draft?.dirty) throw new Error(t({ ko: '연결 설정에 저장하지 않은 내용이 있어.', en: 'Connection has unsaved changes.' }))
        selectInstance(id)
      }
      const target = topic ? 'guide' : tab ?? state.tab
      if (!$(`tab-${target}`) || (topic && !Object.hasOwn(topics, topic))) throw new Error(t({ ko: '열 수 없는 항목이야.', en: 'This item cannot be opened.' }))
      await switchTab(target, topic)
    },
    'agent-pc.check_status': async ({ id } = {}) => {
      requireAccess()
      await runCheck(id || state.activeId)
    },
    'agent-pc.reload_screen': async () => {
      requireAccess()
      if (!activeInstance()) throw new Error(t({ ko: '다시 연결할 PC가 없어.', en: 'There is no PC to reconnect.' }))
      switchTab('display', undefined, true)
    },
  })
  buildGuideMenu()
  bindEvents()
  $('btn-files-pick-library').hidden = !api.supports('pickMedia')
  await loadInstances()
}

void boot().catch(() => renderStartup(t({ ko: 'CoNAI에 연결하지 못했어. 페이지를 새로고침해줘.', en: 'Could not connect to CoNAI. Reload the page.' }), false))
