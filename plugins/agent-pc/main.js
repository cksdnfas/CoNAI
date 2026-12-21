import { connectPlugin } from './conai-plugin.js'

const $ = (id) => document.getElementById(id)
const esc = (value) => String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch])

const DEPLOY_GUIDES = {
  compose: {
    note: 'CoNAI와 같은 호스트에서 Docker Compose로 함께 띄우는 표준 방식이야. CoNAI가 다른 Docker 네트워크(예: Coolify)에 떠 있다면 이 탭의 단독 실행 대신 Coolify 탭을 쓰거나 같은 네트워크로 연결해야 해.',
    defaults: { id: 'agentpc', name: '메인 에이전트 PC', mcpUrl: 'http://agent-pc:8080/mcp', displayUrl: 'http://agent-pc:6080', vncUser: 'admin' },
    steps: [
      {
        title: '1. CoNAI와 에이전트 PC 컨테이너 실행',
        desc: 'CoNAI 저장소 루트에서 실행해. compose.yaml과 함께 띄우면 자동으로 같은 네트워크에 묶여 바로 통신해. 에이전트 PC만 단독으로 띄우면 별도 네트워크(conai_default)에 생기므로 아래 2번 네트워크 연결이 필요해.',
        code: [
          '# CoNAI와 함께 Compose로 실행 (자동으로 같은 네트워크)',
          'docker compose -f compose.yaml -f compose.agent-pc.yaml up -d --build',
          '',
          '# 에이전트 PC만 단독 Compose로 띄울 때 (별도 네트워크 생성됨)',
          'docker compose -f compose.agent-pc.yaml up -d --build',
        ].join('\n'),
      },
      {
        title: '2. (단독 실행 시 필수) CoNAI와 같은 Docker 네트워크 연결',
        desc: 'CoNAI가 Coolify 등 다른 Docker 네트워크에 떠 있는데 1번의 단독 Compose로 띄웠다면, 서로 agent-pc 주소를 찾지 못해 타임아웃이 나. 아래 한 줄로 같은 네트워크에 붙여줘(컨테이너를 다시 만들면 풀리므로, 영구 유지하려면 Coolify 탭의 방법 A·B를 써).',
        code: [
          '# 예: Coolify 운영 CoNAI(coolify 네트워크)에 연결',
          'docker network connect --alias agent-pc coolify conai-agent-pc-1',
        ].join('\n'),
      },
      {
        title: '3. 자동 생성된 MCP 토큰 · 화면 비밀번호 확인',
        desc: '별도 환경 변수를 지정하지 않으면 첫 기동 시 /data/secrets/ 아래에 랜덤 값이 만들어져. 1번에서 쓴 compose 파일 조합 그대로 exec를 실행해.',
        code: [
          'docker compose -f compose.yaml -f compose.agent-pc.yaml exec agent-pc cat /data/secrets/mcp-token',
          'docker compose -f compose.yaml -f compose.agent-pc.yaml exec agent-pc cat /data/secrets/vnc-password',
          '',
          '# 단독 Compose(compose.agent-pc.yaml)로 띄웠을 때',
          'docker exec conai-agent-pc-1 cat /data/secrets/mcp-token',
          'docker exec conai-agent-pc-1 cat /data/secrets/vnc-password',
        ].join('\n'),
      },
      {
        title: '4. CoNAI 연결 정보 입력 (원클릭 자동 연결)',
        desc: '위 "이 구성으로 PC 추가하기"를 누르면 내부 주소가 자동으로 채워져. CoNAI를 Docker가 아닌 호스트에서 직접 실행 중이라면 주소의 agent-pc를 127.0.0.1(포트 18080/6080)로 바꿔 입력해.',
        code: [
          'MCP 주소:   http://agent-pc:8080/mcp',
          '화면 주소:  http://agent-pc:6080',
          '화면 아이디: admin',
        ].join('\n'),
      },
    ],
  },
  docker: {
    note: 'Compose 없이 일반 Docker 명령으로 직접 띄우는 방식이야. PowerShell·CMD·Linux 셸 모두 그대로 붙여넣어 실행할 수 있게 한 줄 명령으로 정리했어.',
    defaults: { id: 'agentpc', name: '단독 에이전트 PC', mcpUrl: 'http://127.0.0.1:18080/mcp', displayUrl: 'http://127.0.0.1:6080', vncUser: 'admin' },
    steps: [
      {
        title: '1. 에이전트 PC 이미지 빌드',
        desc: 'CoNAI 저장소 루트에서 docker/agent-pc 이미지를 빌드해.',
        code: 'docker build -t conai-agent-pc:latest ./docker/agent-pc',
      },
      {
        title: '2. 격리 컨테이너 실행 (호스트 직접 실행 CoNAI용)',
        desc: '127.0.0.1에만 바인딩해서 외부 노출을 막아. CoNAI도 Docker 컨테이너(예: coolify 네트워크)라면 아래 Coolify 탭의 네트워크 연결 명령을 쓰면 포트 공개 없이 바로 통신해.',
        code: 'docker run -d --name agent-pc --restart unless-stopped --init --shm-size=1g --cpus=4 --memory=4g --security-opt no-new-privileges:true -p 127.0.0.1:6080:6080 -p 127.0.0.1:18080:8080 -v conai-agent-pc-data:/data conai-agent-pc:latest',
      },
      {
        title: '3. 토큰 · 비밀번호 확인 후 연결',
        desc: '자동 생성된 값을 복사해 "연결 · 셋팅" 탭에 넣고 자동 연결을 실행해.',
        code: [
          'docker exec agent-pc cat /data/secrets/mcp-token',
          'docker exec agent-pc cat /data/secrets/vnc-password',
        ].join('\n'),
      },
    ],
  },
  coolify: {
    note: 'Coolify에서 CoNAI를 운영 중이라면 같은 coolify 네트워크에 agent-pc 별칭으로 띄워. 6080·8080 포트를 외부 공개할 필요 없이 CoNAI 관리자 세션 뒤에서 안전하게 화면을 열 수 있어.',
    defaults: { id: 'agentpc', name: 'Coolify 에이전트 PC', mcpUrl: 'http://agent-pc:8080/mcp', displayUrl: 'http://agent-pc:6080', vncUser: 'admin' },
    steps: [
      {
        title: '방법 A. Coolify 대시보드에서 서비스 추가',
        desc: '새 Dockerfile 리소스를 만들고 아래 항목을 입력해. CPU 4 / RAM 4096M은 Resource Limits에서 지정하고, 포트·도메인은 비워 둬도 돼.',
        code: [
          'Build Pack:                  Dockerfile',
          'Base Directory:              /docker/agent-pc',
          'Dockerfile Location:         /Dockerfile',
          'Connect To Predefined Net:   ON (coolify)',
          'Persistent Storage:          /data',
          'Custom Docker Options:       --shm-size=1g --network-alias agent-pc',
        ].join('\n'),
      },
      {
        title: '방법 B. 같은 호스트에서 CLI 한 줄로 coolify 네트워크에 바로 띄우기',
        desc: 'Coolify 서버(또는 로컬 Docker Desktop) 터미널에서 바로 실행할 때 쓰는 한 줄 명령이야(PowerShell·Linux 공통, 포트 충돌 없음).',
        code: 'docker run -d --name agent-pc --restart unless-stopped --network coolify --network-alias agent-pc --init --shm-size=1g --cpus=4 --memory=4g --security-opt no-new-privileges:true -v conai-agent-pc-data:/data conai-agent-pc:latest',
      },
      {
        title: '토큰 · 비밀번호 지정(선택) 또는 자동 생성값 확인',
        desc: '환경 변수를 안 넣었다면 방법 A는 Coolify 서비스 Terminal 탭에서, 방법 B는 docker exec agent-pc로 아래 두 파일을 확인해.',
        code: [
          '# 환경 변수로 직접 고정할 때 (선택)',
          'AGENT_PC_MCP_TOKEN=<32자 이상 랜덤 토큰>',
          'AGENT_PC_VNC_PASSWORD=<화면 비밀번호>',
          'AGENT_PC_VNC_USER=admin',
          'AGENT_PC_SCREEN_SIZE=1440x900',
          '',
          '# 자동 생성값 확인 (Coolify Terminal 내부)',
          'cat /data/secrets/mcp-token',
          'cat /data/secrets/vnc-password',
          '',
          '# 방법 B(CLI)로 띄웠을 때',
          'docker exec agent-pc cat /data/secrets/mcp-token',
          'docker exec agent-pc cat /data/secrets/vnc-password',
        ].join('\n'),
      },
      {
        title: 'CoNAI 내부 주소로 연결 (외부 도메인 불필요)',
        desc: '위 "이 구성으로 PC 추가하기"를 눌러 아래 내부 주소와 토큰·비밀번호를 넣고 "저장하고 자동 연결"을 눌러줘.',
        code: [
          'MCP 주소:   http://agent-pc:8080/mcp',
          '화면 주소:  http://agent-pc:6080',
          '화면 아이디: admin',
        ].join('\n'),
      },
    ],
  },
}

const state = {
  tab: 'display',
  guideEnv: 'compose',
  sidebarOpen: true,
  instances: [],
  activeId: null,
  creating: false,
  profileNameEdited: false,
  modelOptions: [],
  loadedFrameSrc: '',
  probes: new Map(),
  files: [],
  filesLoadedFor: null,
  filesLoading: false,
  pendingConfirm: null,
  busy: false,
  forbidden: false,
  snapshotRev: 0,
}

const IMAGE_OR_VIDEO_EXT = /\.(?:png|jpe?g|webp|gif|bmp|avif|mp4|webm|mov)$/i

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '-'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatDate(iso) {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

let api = null

async function call(path, init) {
  const response = await api.app.fetch(path, init)
  const body = await response.json().catch(() => null)
  if (!response.ok || body?.success === false) {
    throw Object.assign(new Error(body?.error || body?.message || `요청이 실패했어 (HTTP ${response.status})`), {
      status: response.status,
    })
  }
  return body
}

const jsonInit = (method, payload) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
})

function activeInstance() {
  return state.instances.find((item) => item.id === state.activeId) ?? null
}

function setStatus(targetId, message, kind = '') {
  const el = $(targetId)
  if (!el) return
  el.textContent = message
  el.classList.toggle('error', kind === 'error')
  el.classList.toggle('ok', kind === 'ok')
}

function publishSnapshot() {
  if (!api) return
  state.snapshotRev += 1
  const revision = String(state.snapshotRev)
  api.publish(() => ({
    revision,
    data: {
      tab: state.tab,
      activeInstanceId: state.activeId,
      creating: state.creating,
      instances: state.instances.map((item) => ({
        id: item.id,
        name: item.name,
        mcpRegistered: item.mcp.registered,
        mcpState: item.mcp.status?.state ?? 'unregistered',
        mcpToolCount: item.mcp.status?.tools?.length ?? 0,
        profileId: item.profile?.id ?? null,
        profileName: item.profile?.name ?? null,
      })),
    },
  }))
}

function badgeSpecFor(instance) {
  if (!instance) return { text: '미등록', cls: '' }
  const probe = state.probes.get(instance.id)
  if (probe) {
    if (probe.display.ok && probe.mcpHealth.ok) return { text: '정상 연결', cls: 'ok' }
    if (!probe.display.ok) return { text: '화면 응답 없음', cls: 'destructive' }
    return { text: 'MCP 확인 필요', cls: 'warn' }
  }
  const mcpState = instance.mcp?.status?.state
  if (mcpState === 'ready') return { text: `MCP 도구 ${instance.mcp.status.tools.length}개`, cls: 'ok' }
  if (mcpState === 'error') return { text: 'MCP 오류', cls: 'destructive' }
  if (instance.mcp?.registered) return { text: 'MCP 대기', cls: 'warn' }
  return { text: '셋팅 전', cls: 'warn' }
}

function renderSidebar() {
  const sidebar = $('sidebar')
  sidebar.hidden = !state.sidebarOpen
  $('toggle-sidebar').setAttribute('aria-pressed', String(state.sidebarOpen))
  $('pc-count').textContent = `${state.instances.length}대`

  const list = $('pc-list')
  if (state.instances.length === 0) {
    list.innerHTML = '<p class="conai-empty">등록된 PC 없음</p>'
    return
  }

  list.innerHTML = state.instances
    .map((item) => {
      const selected = !state.creating && item.id === state.activeId
      const badge = badgeSpecFor(item)
      return `<button type="button" class="conai-nav-item" data-pc-id="${esc(item.id)}" ${selected ? 'aria-current="page"' : ''}>
        <span class="pc-item-meta">
          <span class="pc-item-name">${esc(item.name)}</span>
          <span class="pc-item-id">${esc(item.id)}</span>
        </span>
        <span class="badge dot ${badge.cls}">${esc(badge.text)}</span>
      </button>`
    })
    .join('')
}

function displayIframeUrl(instance, cacheBust = false) {
  // KasmVNC builds `ws(s)://<host>/<path>`, so pass the full sub-path under CoNAI's proxy.
  const wsPath = `${instance.displayPath.replace(/^\/+/, '')}websockify`
  const params = new URLSearchParams({
    autoconnect: '1',
    resize: 'remote',
    path: wsPath,
  })
  if (cacheBust) params.set('_r', String(Date.now()))
  return `${instance.displayPath}?${params.toString()}`
}

function renderHeader() {
  document.querySelectorAll('#tabs > button').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === state.tab))
  })
  const inst = !state.creating ? activeInstance() : null
  const badgeEl = $('header-badge')
  if (inst) {
    const spec = badgeSpecFor(inst)
    badgeEl.hidden = false
    badgeEl.className = `badge dot ${spec.cls}`
    badgeEl.textContent = spec.text
  } else {
    badgeEl.hidden = true
  }

  const showDisplayActions = state.tab === 'display' && Boolean(inst)
  $('display-actions').hidden = !showDisplayActions
  if (showDisplayActions && inst) {
    $('btn-open-tab').href = displayIframeUrl(inst)
  }
}

function renderDisplayTab(forceReload = false) {
  const inst = activeInstance()
  const empty = $('display-empty')
  const shell = $('display-shell')
  if (!inst) {
    empty.hidden = false
    shell.hidden = true
    if (state.loadedFrameSrc) {
      $('display-frame').removeAttribute('src')
      state.loadedFrameSrc = ''
    }
    return
  }
  empty.hidden = true
  shell.hidden = false

  $('foot-pc-name').textContent = `${inst.name} (${inst.id})`
  const mcpBadge = $('foot-mcp-badge')
  const mcpState = inst.mcp?.status?.state
  if (mcpState === 'ready') {
    mcpBadge.className = 'badge dot ok'
    mcpBadge.textContent = `MCP ${inst.mcp.status.tools.length}개 도구`
  } else if (mcpState === 'error') {
    mcpBadge.className = 'badge dot destructive'
    mcpBadge.textContent = 'MCP 오류'
  } else if (inst.mcp?.registered) {
    mcpBadge.className = 'badge dot warn'
    mcpBadge.textContent = 'MCP 대기 중'
  } else {
    mcpBadge.className = 'badge dot warn'
    mcpBadge.textContent = 'MCP 미등록'
  }

  const profileBadge = $('foot-profile-badge')
  const openChatBtn = $('btn-open-chat')
  if (inst.profile) {
    profileBadge.hidden = false
    profileBadge.className = inst.profile.skillLinked ? 'badge ok' : 'badge'
    profileBadge.textContent = inst.profile.skillLinked
      ? `에이전트: ${inst.profile.name} · 스킬 연결됨`
      : `에이전트: ${inst.profile.name}`
    openChatBtn.hidden = false
  } else {
    profileBadge.hidden = false
    profileBadge.className = 'badge'
    profileBadge.textContent = '전용 에이전트 미생성'
    openChatBtn.hidden = true
  }

  const targetSrc = displayIframeUrl(inst, forceReload)
  if (forceReload || state.loadedFrameSrc !== displayIframeUrl(inst, false)) {
    $('display-frame').src = targetSrc
    state.loadedFrameSrc = displayIframeUrl(inst, false)
  }
}

function renderModelOptions(selectedSlotId = null) {
  const select = $('f-model-slot')
  const options = ['<option value="">기본 채팅 모델 사용</option>']
  for (const item of state.modelOptions) {
    const suffix = item.ready ? '' : ' (미연결)'
    const selected = selectedSlotId !== null && Number(selectedSlotId) === Number(item.id) ? ' selected' : ''
    options.push(`<option value="${esc(item.id)}"${selected}>${esc(item.label)}${suffix}</option>`)
  }
  select.innerHTML = options.join('')
}

function fillSetupForm(instance, defaults = null) {
  const editing = Boolean(instance && !state.creating)
  $('setup-heading').textContent = editing ? `${instance.name} 설정` : '새 에이전트 PC 등록'
  const modeBadge = $('setup-mode-badge')
  modeBadge.textContent = editing ? '편집 중' : '새 PC'
  modeBadge.className = editing ? 'badge ok' : 'badge'

  const idInput = $('f-id')
  idInput.readOnly = editing
  idInput.value = editing ? instance.id : (defaults?.id ?? nextSuggestedId())
  $('f-name').value = editing ? instance.name : (defaults?.name ?? '에이전트 PC')
  $('f-mcp-url').value = editing ? instance.mcpUrl : (defaults?.mcpUrl ?? 'http://agent-pc:8080/mcp')
  $('f-display-url').value = editing ? instance.displayUrl : (defaults?.displayUrl ?? 'http://agent-pc:6080')
  $('f-vnc-user').value = editing ? instance.vncUser : (defaults?.vncUser ?? 'admin')

  const mcpTokenInput = $('f-mcp-token')
  mcpTokenInput.value = ''
  mcpTokenInput.placeholder =
    editing && instance.mcp?.hasAuthHeader
      ? '저장됨 (비우면 기존 Bearer 토큰 유지)'
      : '컨테이너 /data/secrets/mcp-token 값'

  const vncPwInput = $('f-vnc-password')
  vncPwInput.value = ''
  vncPwInput.placeholder =
    editing && instance.hasVncPassword
      ? '저장됨 (비우면 기존 비밀번호 유지)'
      : '컨테이너 /data/secrets/vnc-password 값'

  $('f-mcp-scope').value = editing && instance.mcp?.scope ? instance.mcp.scope : 'configure'
  $('f-mcp-timeout').value = String(editing && instance.mcp?.timeoutSeconds ? instance.mcp.timeoutSeconds : 180)
  state.profileNameEdited = Boolean(editing && instance.profile?.name)
  $('f-profile-name').value = editing && instance.profile?.name ? instance.profile.name : `${$('f-name').value} (EGO)`

  renderModelOptions()
  $('btn-check-setup').hidden = !editing
  $('btn-go-display').hidden = !editing
  $('btn-delete-pc').hidden = !editing

  const summaryBox = $('instance-summary')
  if (editing) {
    summaryBox.hidden = false
    const mcpSummary = instance.mcp.registered
      ? `${instance.mcp.id} · ${instance.mcp.status?.state ?? 'unknown'} (${instance.mcp.status?.tools?.length ?? 0}개 도구)`
      : '아직 등록되지 않았어'
    const profileSummary = instance.profile
      ? `${instance.profile.name} (#${instance.profile.id})${instance.profile.skillLinked ? ' · EGO 스킬 연결됨' : ''}`
      : '아직 생성되지 않았어'
    const probe = state.probes.get(instance.id)
    const displaySummary = probe
      ? (probe.display.ok ? `연결됨 (HTTP ${probe.display.status})` : `실패 (${probe.display.error})`)
      : `${instance.displayPath}`
    $('summary-kv').innerHTML = `
      <dt>외부 MCP</dt><dd>${esc(mcpSummary)}</dd>
      <dt>전용 에이전트</dt><dd>${esc(profileSummary)}</dd>
      <dt>내장 화면 경로</dt><dd><code>${esc(displaySummary)}</code></dd>
    `
  } else {
    summaryBox.hidden = true
  }
}

function nextSuggestedId() {
  const used = new Set(state.instances.map((item) => item.id))
  if (!used.has('agentpc')) return 'agentpc'
  for (let i = 2; i <= 12; i += 1) {
    const candidate = `agentpc${i}`
    if (!used.has(candidate)) return candidate
  }
  return 'pc1'
}

function renderGuideTab() {
  const guide = DEPLOY_GUIDES[state.guideEnv] ?? DEPLOY_GUIDES.compose
  document.querySelectorAll('#guide-env > button').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.env === state.guideEnv))
  })
  $('guide-note').textContent = guide.note
  $('guide-steps').innerHTML = guide.steps
    .map(
      (step, idx) => `<article class="guide-step">
        <div class="guide-step-head"><h3>${esc(step.title)}</h3></div>
        <p>${esc(step.desc)}</p>
        <div class="code-wrap">
          <pre><code>${esc(step.code)}</code></pre>
          <button type="button" class="copy-btn" data-copy-idx="${idx}">복사</button>
        </div>
      </article>`,
    )
    .join('')
}

function renderFilesTab() {
  const inst = activeInstance()
  $('files-empty-pc').hidden = Boolean(inst)
  $('files-shell').hidden = !inst
  if (!inst) return

  $('btn-files-pick-library').hidden = !api?.supports('pickMedia')
  $('files-root-label').innerHTML = `${esc(inst.name)} · <code>/data/workspace</code>`

  const list = $('files-list')
  if (state.filesLoading) {
    list.innerHTML = '<li class="conai-empty">파일 목록을 불러오는 중…</li>'
    return
  }

  const fileEntries = state.files.filter((entry) => entry.type === 'file')
  if (fileEntries.length === 0) {
    list.innerHTML = '<li class="conai-empty">/data/workspace에 파일이 없어. 위 버튼으로 올리거나 채팅에서 웹 파일을 저장해 봐.</li>'
    return
  }

  list.innerHTML = fileEntries
    .map((entry) => {
      const dlUrl = `/api/agent-pc/instances/${encodeURIComponent(inst.id)}/files/download?path=${encodeURIComponent(entry.path)}`
      const isMedia = IMAGE_OR_VIDEO_EXT.test(entry.path)
      const meta = [formatBytes(entry.size), formatDate(entry.modifiedAt)].filter(Boolean).join(' · ')
      return `<li class="conai-list-row">
        <div class="conai-row-main">
          <span class="conai-row-title"><code>${esc(entry.path)}</code></span>
          <span class="conai-row-meta">${esc(meta)}</span>
        </div>
        <div class="file-actions">
          <a class="link-btn" href="${esc(dlUrl)}" download>다운로드</a>
          <button type="button" class="ghost" data-file-pull="${esc(entry.path)}">파일함 저장</button>
          ${isMedia ? `<button type="button" class="ghost" data-file-library="${esc(entry.path)}">라이브러리 저장</button>` : ''}
          <button type="button" class="ghost" data-file-delete="${esc(entry.path)}">삭제</button>
        </div>
      </li>`
    })
    .join('')
}

async function refreshFiles(force = false) {
  const inst = activeInstance()
  if (!inst) return
  if (!force && state.filesLoadedFor === inst.id && !state.filesLoading) {
    renderFilesTab()
    return
  }
  state.filesLoading = true
  renderFilesTab()
  try {
    const res = await call(`/api/agent-pc/instances/${encodeURIComponent(inst.id)}/files?depth=4&limit=200`)
    state.files = Array.isArray(res.data?.entries) ? res.data.entries : []
    state.filesLoadedFor = inst.id
    setStatus('status-files', `총 ${state.files.filter((e) => e.type === 'file').length}개 파일`)
  } catch (error) {
    state.files = []
    state.filesLoadedFor = null
    setStatus('status-files', error.message, 'error')
  } finally {
    state.filesLoading = false
    renderFilesTab()
  }
}

async function uploadBrowserFiles(fileList) {
  const inst = activeInstance()
  if (!inst || !fileList || fileList.length === 0) return
  setStatus('status-files', `${fileList.length}개 파일 올리는 중…`)
  let okCount = 0
  let lastError = null
  for (const file of [...fileList]) {
    const form = new FormData()
    form.append('file', file, file.name)
    form.append('dir', 'inbox')
    try {
      await call(`/api/agent-pc/instances/${encodeURIComponent(inst.id)}/files/upload`, {
        method: 'POST',
        body: form,
      })
      okCount += 1
    } catch (error) {
      lastError = error.message
    }
  }
  await refreshFiles(true)
  if (lastError) {
    setStatus('status-files', `${okCount}개 완료 · 오류: ${lastError}`, 'error')
  } else {
    setStatus('status-files', `${okCount}개 파일을 /data/workspace/inbox/에 올렸어.`, 'ok')
  }
}

async function pushPickedLibraryMedia() {
  const inst = activeInstance()
  if (!inst || !api?.supports('pickMedia')) return
  const picked = await api.pickMedia({ kind: 'all', max: 10, title: '에이전트 PC로 보낼 미디어 선택' })
  if (!Array.isArray(picked) || picked.length === 0) return
  setStatus('status-files', `라이브러리 미디어 ${picked.length}개 보내는 중…`)
  let okCount = 0
  let lastError = null
  for (const item of picked) {
    try {
      await call(
        `/api/agent-pc/instances/${encodeURIComponent(inst.id)}/files/push`,
        jsonInit('POST', { compositeHash: item.compositeHash }),
      )
      okCount += 1
    } catch (error) {
      lastError = error.message
    }
  }
  await refreshFiles(true)
  if (lastError) {
    setStatus('status-files', `${okCount}개 전송 · 오류: ${lastError}`, 'error')
  } else {
    setStatus('status-files', `${okCount}개 미디어를 /data/workspace/inbox/로 보냈어.`, 'ok')
  }
}

async function pullWorkspaceFile(remotePath, importToLibrary) {
  const inst = activeInstance()
  if (!inst) return
  setStatus('status-files', importToLibrary ? '파일함 · 라이브러리로 가져오는 중…' : '공용 파일함으로 가져오는 중…')
  try {
    const res = await call(
      `/api/agent-pc/instances/${encodeURIComponent(inst.id)}/files/pull`,
      jsonInit('POST', { remotePath, importToLibrary }),
    )
    const d = res.data
    if (importToLibrary && d.composite_hash) {
      setStatus('status-files', `"${d.name}"을 파일함과 라이브러리에 저장했어.`, 'ok')
    } else if (importToLibrary && d.library_error) {
      setStatus('status-files', `파일함 저장 완료 · 라이브러리: ${d.library_error}`, 'error')
    } else {
      setStatus('status-files', `"${d.name}"을 공용 파일함(에이전트 PC/${inst.id})에 저장했어.`, 'ok')
    }
  } catch (error) {
    setStatus('status-files', error.message, 'error')
  }
}

function renderAll({ reloadFrame = false, fillForm = false, formDefaults = null } = {}) {
  if (state.forbidden) {
    $('access-denied').hidden = false
    $('workspace').hidden = true
    $('btn-add-pc').hidden = true
    $('display-actions').hidden = true
    $('header-badge').hidden = true
    return
  }
  $('access-denied').hidden = true
  $('workspace').hidden = false

  $('view-display').hidden = state.tab !== 'display'
  $('view-files').hidden = state.tab !== 'files'
  $('view-setup').hidden = state.tab !== 'setup'
  $('view-guide').hidden = state.tab !== 'guide'

  renderHeader()
  renderSidebar()
  if (state.tab === 'display') renderDisplayTab(reloadFrame)
  if (state.tab === 'files') void refreshFiles(false)
  if (state.tab === 'setup' && fillForm) fillSetupForm(state.creating ? null : activeInstance(), formDefaults)
  if (state.tab === 'guide') renderGuideTab()
  publishSnapshot()
}

function switchTab(tab, options = {}) {
  state.tab = tab
  if (tab !== 'setup' && state.creating) state.creating = false
  renderAll({
    reloadFrame: Boolean(options.reloadFrame),
    fillForm: tab === 'setup',
    formDefaults: options.formDefaults ?? null,
  })
}

async function refreshInstances(preferredId = null) {
  const res = await call('/api/agent-pc/instances')
  state.instances = Array.isArray(res.data) ? res.data : []
  if (preferredId && state.instances.some((item) => item.id === preferredId)) {
    state.activeId = preferredId
  } else if (!state.instances.some((item) => item.id === state.activeId)) {
    state.activeId = state.instances[0]?.id ?? null
  }
}

async function loadModelOptions() {
  try {
    const res = await call('/api/codex-chat/model-options')
    state.modelOptions = Array.isArray(res.data) ? res.data : []
  } catch {
    state.modelOptions = []
  }
}

function readInstanceFormPayload() {
  const id = $('f-id').value.trim()
  const name = $('f-name').value.trim()
  const mcpUrl = $('f-mcp-url').value.trim()
  const displayUrl = $('f-display-url').value.trim()
  const vncUser = $('f-vnc-user').value.trim() || 'admin'
  const vncPasswordRaw = $('f-vnc-password').value
  const payload = { id, name: name || id, mcpUrl, displayUrl, vncUser }
  if (vncPasswordRaw.length > 0) {
    payload.vncPassword = vncPasswordRaw
  }
  return payload
}

async function saveInstanceOnly() {
  const payload = readInstanceFormPayload()
  const isNew = state.creating || !state.instances.some((item) => item.id === payload.id)
  const res = isNew
    ? await call('/api/agent-pc/instances', jsonInit('POST', payload))
    : await call(`/api/agent-pc/instances/${encodeURIComponent(payload.id)}`, jsonInit('PUT', payload))
  state.creating = false
  await refreshInstances(res.data.id)
  return res.data
}

async function runCheck(id) {
  const targetId = id || state.activeId
  if (!targetId) return null
  setStatus('status-display', '연결 확인 중…')
  setStatus('status-setup', '연결 확인 중…')
  const res = await call(`/api/agent-pc/instances/${encodeURIComponent(targetId)}/check`, { method: 'POST' })
  state.probes.set(targetId, res.data)
  const parts = [
    `MCP ${res.data.mcpHealth.ok ? '정상' : `실패(${res.data.mcpHealth.error || '오류'})`}`,
    `화면 ${res.data.display.ok ? '정상' : `실패(${res.data.display.error || '오류'})`}`,
  ]
  const allOk = res.data.mcpHealth.ok && res.data.display.ok
  const msg = parts.join(' · ')
  setStatus('status-display', msg, allOk ? 'ok' : 'error')
  setStatus('status-setup', msg, allOk ? 'ok' : 'error')
  renderAll({ fillForm: state.tab === 'setup' })
  return res.data
}

async function handleSaveAndSetup(runAutoSetup) {
  if (state.busy) return
  state.busy = true
  $('btn-save-setup').disabled = true
  $('btn-save-only').disabled = true
  try {
    setStatus('status-setup', '접속 정보 저장 중…')
    const saved = await saveInstanceOnly()
    if (!runAutoSetup) {
      setStatus('status-setup', '접속 정보를 저장했어.', 'ok')
      renderAll({ fillForm: true })
      return
    }

    setStatus('status-setup', '외부 MCP · 전용 에이전트 자동 연결 중…')
    const slotRaw = $('f-model-slot').value
    const setupPayload = {
      registerMcp: $('f-opt-mcp').checked,
      mcpToken: $('f-mcp-token').value.trim() || undefined,
      mcpScope: $('f-mcp-scope').value,
      mcpTimeoutSeconds: Number($('f-mcp-timeout').value) || 180,
      createProfile: $('f-opt-profile').checked,
      profileName: $('f-profile-name').value.trim() || undefined,
      modelSlotId: slotRaw ? Number(slotRaw) : undefined,
      linkSkill: $('f-opt-skill').checked,
    }

    const setupRes = await call(
      `/api/agent-pc/instances/${encodeURIComponent(saved.id)}/setup`,
      jsonInit('POST', setupPayload),
    )
    const data = setupRes.data
    await refreshInstances(saved.id)
    const probe = await runCheck(saved.id).catch(() => null)

    const summary = []
    if (setupPayload.registerMcp) {
      summary.push(data.mcpError ? `MCP 오류(${data.mcpError})` : `MCP 도구 ${data.mcpToolCount}개 연결`)
    }
    if (setupPayload.createProfile) {
      summary.push(data.profileCreated ? '전용 에이전트 생성' : data.profileUpdated ? '전용 에이전트 갱신' : '에이전트 유지')
    }
    if (data.linkedSkillIds?.length > 0) {
      summary.push('EGO 스킬 연결')
    }
    if (probe) {
      summary.push(probe.display.ok ? '화면 정상' : `화면 ${probe.display.error || '확인 필요'}`)
    }
    const hasWarn = Boolean(data.mcpError) || Boolean(probe && !probe.display.ok)
    setStatus('status-setup', summary.join(' · ') || '설정을 적용했어.', hasWarn ? 'error' : 'ok')
    renderAll({ fillForm: true })
  } catch (error) {
    setStatus('status-setup', error.message, 'error')
  } finally {
    state.busy = false
    $('btn-save-setup').disabled = false
    $('btn-save-only').disabled = false
  }
}

async function copyCode(text, button) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    document.execCommand('copy')
    area.remove()
  }
  const orig = button.textContent
  button.textContent = '복사됨'
  setTimeout(() => {
    button.textContent = orig
  }, 1400)
}

function openCreatePc(defaults = null) {
  state.creating = true
  state.tab = 'setup'
  setStatus('status-setup', '')
  renderAll({ fillForm: true, formDefaults: defaults })
  $('f-id').focus()
}

function bindEvents() {
  $('toggle-sidebar').addEventListener('click', () => {
    state.sidebarOpen = !state.sidebarOpen
    renderSidebar()
  })

  $('tabs').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-tab]')
    if (!btn) return
    switchTab(btn.dataset.tab)
  })

  $('btn-add-pc').addEventListener('click', () => openCreatePc())
  $('btn-add-pc-side').addEventListener('click', () => openCreatePc())
  $('btn-empty-guide').addEventListener('click', () => switchTab('guide'))
  $('btn-empty-add').addEventListener('click', () => openCreatePc(DEPLOY_GUIDES.compose.defaults))

  $('pc-list').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-pc-id]')
    if (!btn) return
    state.creating = false
    state.activeId = btn.dataset.pcId
    state.filesLoadedFor = null
    setStatus('status-display', '')
    setStatus('status-files', '')
    setStatus('status-setup', '')
    renderAll({ fillForm: state.tab === 'setup' })
  })

  $('btn-files-go-setup').addEventListener('click', () => openCreatePc(DEPLOY_GUIDES.compose.defaults))
  $('btn-files-refresh').addEventListener('click', () => void refreshFiles(true))
  $('btn-files-upload').addEventListener('click', () => $('files-input').click())
  $('files-input').addEventListener('change', (event) => {
    const input = event.target
    if (input.files?.length) void uploadBrowserFiles(input.files)
    input.value = ''
  })
  $('btn-files-pick-library').addEventListener('click', () => void pushPickedLibraryMedia().catch((e) => setStatus('status-files', e.message, 'error')))
  $('files-list').addEventListener('click', (event) => {
    const pullBtn = event.target.closest('button[data-file-pull]')
    if (pullBtn) { void pullWorkspaceFile(pullBtn.dataset.filePull, false); return }
    const libBtn = event.target.closest('button[data-file-library]')
    if (libBtn) { void pullWorkspaceFile(libBtn.dataset.fileLibrary, true); return }
    const delBtn = event.target.closest('button[data-file-delete]')
    if (delBtn) {
      const targetPath = delBtn.dataset.fileDelete
      $('confirm-title').textContent = '워크스페이스 파일을 삭제할까?'
      $('confirm-desc').textContent = `/data/workspace/${targetPath} 파일을 삭제해. 되돌릴 수 없어.`
      state.pendingConfirm = async () => {
        const inst = activeInstance()
        if (!inst) return
        try {
          await call(`/api/agent-pc/instances/${encodeURIComponent(inst.id)}/files?path=${encodeURIComponent(targetPath)}`, { method: 'DELETE' })
          await refreshFiles(true)
          setStatus('status-files', `"${targetPath}" 파일을 삭제했어.`, 'ok')
        } catch (error) {
          setStatus('status-files', error.message, 'error')
        }
      }
      $('confirm-dialog').showModal()
    }
  })

  $('btn-check-header').addEventListener('click', () => void runCheck().catch((e) => setStatus('status-display', e.message, 'error')))
  $('btn-check-setup').addEventListener('click', () => void runCheck().catch((e) => setStatus('status-setup', e.message, 'error')))
  $('btn-reload-screen').addEventListener('click', () => {
    setStatus('status-display', '화면을 다시 연결하는 중…')
    renderDisplayTab(true)
  })
  $('btn-go-display').addEventListener('click', () => switchTab('display', { reloadFrame: true }))

  $('btn-fullscreen').addEventListener('click', async () => {
    const stage = $('display-frame-wrap')
    try {
      if (document.fullscreenElement) await document.exitFullscreen()
      else await stage.requestFullscreen()
    } catch {
      const inst = activeInstance()
      if (inst) window.open(displayIframeUrl(inst), '_blank', 'noopener')
    }
  })

  $('btn-open-chat').addEventListener('click', () => {
    void api.navigation.open('/chat')
  })

  $('f-opt-mcp').addEventListener('change', () => {
    $('opt-mcp-detail').hidden = !$('f-opt-mcp').checked
  })
  $('f-opt-profile').addEventListener('change', () => {
    $('opt-profile-detail').hidden = !$('f-opt-profile').checked
  })
  $('f-name').addEventListener('input', () => {
    if (!state.profileNameEdited) {
      const base = $('f-name').value.trim() || $('f-id').value.trim() || '에이전트 PC'
      $('f-profile-name').value = `${base} (EGO)`
    }
  })
  $('f-profile-name').addEventListener('input', () => {
    state.profileNameEdited = $('f-profile-name').value.trim().length > 0
  })

  $('setup-form').addEventListener('submit', (event) => {
    event.preventDefault()
    void handleSaveAndSetup(true)
  })
  $('btn-save-only').addEventListener('click', () => {
    if (!$('setup-form').reportValidity()) return
    void handleSaveAndSetup(false)
  })

  const dialog = $('confirm-dialog')
  $('btn-delete-pc').addEventListener('click', () => {
    const inst = activeInstance()
    if (!inst) return
    $('confirm-title').textContent = '에이전트 PC를 삭제할까?'
    $('confirm-desc').textContent = `"${inst.name}" (${inst.id}) 연결 설정을 지워. 이미 등록된 외부 MCP 서버와 채팅 프로필은 그대로 남아.`
    state.pendingConfirm = async () => {
      try {
        await call(`/api/agent-pc/instances/${encodeURIComponent(inst.id)}`, { method: 'DELETE' })
        state.probes.delete(inst.id)
        await refreshInstances()
        setStatus('status-setup', '에이전트 PC 설정을 삭제했어.', 'ok')
        switchTab(state.instances.length > 0 ? 'display' : 'guide')
      } catch (error) {
        setStatus('status-setup', error.message, 'error')
      }
    }
    dialog.showModal()
  })
  $('confirm-cancel').addEventListener('click', () => {
    state.pendingConfirm = null
    dialog.close()
  })
  $('confirm-ok').addEventListener('click', async () => {
    const action = state.pendingConfirm
    state.pendingConfirm = null
    dialog.close()
    if (action) await action()
  })

  $('guide-env').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-env]')
    if (!btn) return
    state.guideEnv = btn.dataset.env
    renderGuideTab()
  })
  $('btn-guide-apply').addEventListener('click', () => {
    const guide = DEPLOY_GUIDES[state.guideEnv] ?? DEPLOY_GUIDES.compose
    openCreatePc(guide.defaults)
  })
  $('guide-steps').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-copy-idx]')
    if (!btn) return
    const guide = DEPLOY_GUIDES[state.guideEnv] ?? DEPLOY_GUIDES.compose
    const step = guide.steps[Number(btn.dataset.copyIdx)]
    if (step) void copyCode(step.code, btn)
  })
}

async function boot() {
  bindEvents()
  api = await connectPlugin({
    'agent-pc.select_instance': async (args = {}) => {
      if (typeof args.id === 'string' && state.instances.some((item) => item.id === args.id)) {
        state.creating = false
        state.activeId = args.id
      }
      if (args.tab === 'display' || args.tab === 'files' || args.tab === 'setup' || args.tab === 'guide') {
        state.tab = args.tab
      }
      renderAll({ fillForm: state.tab === 'setup' })
    },
    'agent-pc.check_status': async (args = {}) => {
      await runCheck(typeof args.id === 'string' ? args.id : state.activeId)
    },
    'agent-pc.reload_screen': async () => {
      state.tab = 'display'
      renderAll({ reloadFrame: true })
    },
  })

  try {
    await Promise.all([refreshInstances(), loadModelOptions()])
    if (state.instances.length === 0) {
      state.tab = 'display'
    }
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      state.forbidden = true
    } else {
      setStatus('status-display', error.message, 'error')
    }
  }

  renderAll({ fillForm: state.tab === 'setup' })
}

void boot()
