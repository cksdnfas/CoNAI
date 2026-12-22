import { busy, connectPlugin, errorText } from './conai-plugin.js'

const $ = (id) => document.getElementById(id)
const status = $('status'), list = $('snippets'), text = $('text'), addButton = $('add')
let api, snippets = []

const fail = (error) => api.ui.notify(errorText(error), { tone: 'error' })

/** The screen's main prompt input: `prompt` when it has one, else its first text field. */
function promptField(form) {
  const fields = (form?.fields ?? []).filter((field) => field.type === 'text' && field.editable !== false && typeof field.value === 'string')
  return fields.find((field) => field.id === 'prompt') ?? fields.find((field) => /prompt/i.test(field.id)) ?? fields[0] ?? null
}

async function insert(snippet) {
  try {
    const field = promptField(await api.page.form())
    if (!field) throw new Error('이 화면에는 프롬프트 입력이 없어.')
    const current = field.value.trim().replace(/,\s*$/, '')
    await api.page.fill({ [field.id]: current ? `${current}, ${snippet.text}` : snippet.text })
    api.ui.notify(`${field.label}에 넣었어`, { key: 'insert' })
  } catch (error) { fail(error) }
}

function render() {
  list.replaceChildren(...snippets.map((snippet) => {
    const item = document.createElement('li')
    const use = document.createElement('button')
    use.type = 'button'; use.className = 'ghost use'; use.textContent = snippet.text; use.title = '프롬프트 끝에 넣기'
    use.onclick = () => busy(use, () => insert(snippet))
    const remove = document.createElement('button')
    remove.type = 'button'; remove.className = 'conai-icon-button sm'; remove.title = '지우기'; remove.setAttribute('aria-label', `${snippet.text} 지우기`)
    remove.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>'
    remove.onclick = () => busy(remove, async () => {
      if (await send({ op: 'remove', id: snippet.id })) api.ui.notify('조각을 지웠어', { key: 'remove', action: { label: '되돌리기', run: () => send({ op: 'add', text: snippet.text }) } })
    })
    item.append(use, remove)
    return item
  }))
}

async function send(body) {
  try {
    snippets = (await api.server(body)).snippets
    render()
    return true
  } catch (error) {
    fail(error)
    return false
  }
}

async function showJobs() {
  try {
    const { jobs } = await api.server({ op: 'jobs' })
    const done = jobs.filter((job) => job.status === 'completed')
    const failed = jobs.filter((job) => job.status === 'failed').length
    status.textContent = jobs.length
      ? `최근 ${jobs.length}건 · 완료 ${done.length}건(이미지 ${done.reduce((sum, job) => sum + job.images, 0)}장)${failed ? ` · 실패 ${failed}건` : ''}`
      : ''
  } catch (error) { fail(error) }
}

// Sandboxed pages can't submit forms, so the button and Enter add directly.
const add = () => busy(addButton, async () => { if (await send({ op: 'add', text: text.value })) text.value = '' })
addButton.addEventListener('click', add)
text.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) add() })

api = await connectPlugin({})
if (!api.context) status.textContent = '생성 화면의 블록으로 쓰는 페이지야.'
await send({ op: 'snippets' })
if (api.context) {
  await showJobs()
  api.events.on('queue.job.status', () => { void showJobs() })
}
