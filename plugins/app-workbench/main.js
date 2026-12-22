import { busy, connectPlugin, errorText } from './conai-plugin.js'
const $ = id => document.getElementById(id)
let revision = 0
let formVersion = 0, submittedVersion = 0
const api = await connectPlugin()
function publish() {
  api.publish({ revision: String(++revision), dirty: formVersion !== submittedVersion, data: { lastResult: $('result').textContent.slice(0, 2000), form: { groupName: $('group-name').value, title: $('post-title').value, body: $('post-body').value.slice(0, 2000) } } })
}
function show(result) {
  $('result').textContent = JSON.stringify(result, null, 2)
  $('status').textContent = result.status === 'pending' ? '앱 검토 카드에서 대상과 입력을 확인하고 적용해줘.' : ''
  publish()
}
function press(id, task, submit = false) {
  $(id).onclick = event => busy(event.currentTarget, async () => {
    const version = formVersion, result = await task()
    if (submit && ['pending', 'starting', 'running', 'completed'].includes(result.status)) submittedVersion = version
    show(result)
  }).catch(error => api.ui.notify(errorText(error), { tone: 'error' }))
}
for (const action of ['groups', 'workflows', 'audio']) press(action, () => api.app.run(`app-workbench.${action}`))
press('tools', () => api.app.tools())
press('create-group', () => api.app.run('app-workbench.create_group', { name: $('group-name').value }), true)
press('write-note', () => api.app.run('app-workbench.write_note', { title: $('post-title').value, body: $('post-body').value }), true)
api.onSaved(({ result }) => show({ status: 'completed', result }))
$('status').textContent = ''
for (const id of ['group-name', 'post-title', 'post-body']) $(id).oninput = () => { formVersion++; publish() }
publish()
