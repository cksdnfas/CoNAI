import { errorText, t } from './conai-plugin.js'

const textLimit = 256 * 1024
const esc = (value) => String(value).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch])

/** The start of a text file, or null when it is not UTF-8 text. An older PC ignores the range, so reading stops here too. */
async function readText(fetchFile, signal) {
  const response = await fetchFile({ headers: { Range: `bytes=0-${textLimit - 1}` }, signal })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw Object.assign(new Error(body?.error ?? ''), { status: response.status })
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = ''
  let bytes = 0
  try {
    while (bytes < textLimit) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = value.subarray(0, textLimit - bytes)
      bytes += chunk.length
      text += decoder.decode(chunk, { stream: true })
      if (text.includes('\0')) return null
    }
    return text
  } catch (error) {
    if (error instanceof TypeError && !signal.aborted) return null
    throw error
  } finally {
    void reader.cancel().catch(() => {})
  }
}

/**
 * Shows `file` in the dialog and steps through `files` with the arrows. Images, videos and sounds load by address,
 * so a video plays while it arrives; any other file shows its text, or a download button when it has none.
 */
export function openPreview(dialog, files, file, { icon, kindOf, name, url, fetch, meta, maxBytes, download, shown, closed }) {
  const [title, count, body] = ['.preview-name', '.preview-count', '.preview-body'].map((part) => dialog.querySelector(part))
  let current = file
  let reading

  const message = (text) => {
    body.innerHTML = `<div class="blank">${icon('file')}<p class="muted">${esc(text)}</p><button type="button" data-preview="download">${t({ ko: '다운로드', en: 'Download' })}</button></div>`
  }
  const unsupported = () => message(t({ ko: '미리 볼 수 없는 형식이야.', en: 'This file type has no preview.' }))

  async function show(next) {
    current = next
    reading?.abort()
    const request = reading = new AbortController()
    const at = files.indexOf(next)
    title.textContent = name(next)
    count.textContent = [files.length > 1 && `${at + 1} / ${files.length}`, meta(next)].filter(Boolean).join(' · ')
    for (const button of dialog.querySelectorAll('[data-preview="previous"], [data-preview="next"]')) button.hidden = files.length < 2
    shown(next)
    const kind = kindOf(next)
    if (next.size > maxBytes) return message(t({ ko: '50 MiB를 넘는 파일은 열 수 없어. 원격 화면에서 확인해.', en: 'Files over 50 MiB cannot be opened. Use the remote screen.' }))
    if (!next.size) return message(t({ ko: '빈 파일이야.', en: 'This file is empty.' }))
    if (kind !== 'file') {
      const media = document.createElement({ image: 'img', video: 'video', audio: 'audio' }[kind])
      if (kind === 'image') media.alt = name(next)
      else media.controls = true
      media.addEventListener('error', () => { if (current === next) unsupported() })
      media.src = url(next)
      body.replaceChildren(media)
      return
    }
    body.innerHTML = '<div class="blank"><span class="conai-spinner"></span></div>'
    try {
      const text = await readText((init) => fetch(next, init), request.signal)
      if (request.signal.aborted) return
      if (text === null) return unsupported()
      const pre = document.createElement('pre')
      pre.tabIndex = 0
      pre.textContent = text
      body.replaceChildren(pre)
      if (next.size > textLimit) {
        const note = document.createElement('p')
        note.className = 'muted'
        note.textContent = t({ ko: '앞부분 256 KiB만 표시했어.', en: 'Only the first 256 KiB is shown.' })
        body.append(note)
      }
    } catch (error) {
      if (!request.signal.aborted) message(errorText(error))
    }
  }

  const step = (by) => { if (files.length > 1) void show(files[(files.indexOf(current) + by + files.length) % files.length]) }
  dialog.onclick = (event) => {
    if (event.target === dialog) return dialog.close()
    const action = event.target.closest('[data-preview]')?.dataset.preview
    if (action === 'close') dialog.close()
    if (action === 'download') void download(current)
    if (action === 'previous') step(-1)
    if (action === 'next') step(1)
  }
  dialog.onkeydown = (event) => {
    // In a player the arrows seek, and in a text they scroll.
    if (event.target.closest('video, audio, pre') || event.ctrlKey || event.altKey || event.metaKey) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    step(event.key === 'ArrowLeft' ? -1 : 1)
  }
  dialog.onclose = () => {
    reading?.abort()
    body.replaceChildren()
    closed(current)
  }
  if (!dialog.open) dialog.showModal()
  void show(file)
}
