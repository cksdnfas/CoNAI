import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

test('model rows: connection ▸ models, legacy pairs, resolution, sync, deletion, migration, usage', { timeout: 60000 }, async (t) => {
  // Load runtime modules only after isolating every data path. Never open the user's databases.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-slots-test-'))
  process.env.RUNTIME_BASE_PATH = root
  process.env.RUNTIME_DATABASE_DIR = path.join(root, 'database')
  process.env.RUNTIME_SAVE_DIR = path.join(root, 'save')
  const dbModule = await import('../src/database/userSettingsDb')
  dbModule.initializeUserSettingsDb()
  t.after(async () => {
    dbModule.closeUserSettingsDb()
    ;(await import('../src/database/init')).closeDatabase()
    const { logger } = await import('../src/utils/logger')
    await new Promise<void>((resolve) => logger.close(resolve))
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('conai-slots-test-'))
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })
  const db = dbModule.getUserSettingsDb()
  const { ExternalApiProvider } = await import('../src/models/ExternalApiProvider')
  const { ChatProfileStore, ChatProfileError, profileGenerationOptions } = await import('../src/services/codex-chat/chatProfiles')
  const { ChatJudgePresetStore } = await import('../src/services/codex-chat/chatJudgePresets')
  const { ModelSlotStore, isSlotUsed, assertConnectionTypeChange, modelReferencesOfConnection, deleteModelsOfConnection, primaryModelOf } = await import('../src/services/codex-chat/modelSlots')
  const { resolveProfileModel, hasTranslation, modelLabelOf } = await import('../src/services/codex-chat/chatModelRoles')
  const { buildModelUsage } = await import('../src/services/codex-chat/modelUsage')
  const { migrateLlmModelRows } = await import('../src/database/llmModelRowsMigration')

  const connections = [['conn-a', 'llm_openai_compatible'], ['conn-b', 'llm_ollama'], ['plain', 'general'], ['jev', 'decision_typesafe']] as const
  for (const [name, type] of connections) {
    ExternalApiProvider.create({ provider_name: name, display_name: `Display ${name}`, provider_type: type, base_url: 'http://unused.invalid', is_enabled: true, additional_config: name === 'jev' ? {} : { default_model: `${name}-default`, request_timeout_ms: 5000 } })
  }
  const rowOf = (providerName: string, model: string) => ModelSlotStore.ensure(providerName, model, { create: false })
  const configOf = (name: string) => JSON.parse((db.prepare('SELECT additional_config FROM external_api_providers WHERE provider_name = ?').get(name) as { additional_config: string }).additional_config)

  await t.test('replacement candidates agree with atomic removal for routes, escalation and the chat default', () => {
    const old = ModelSlotStore.ensure('conn-b', 'candidate-old')!
    const other = ModelSlotStore.ensure('conn-b', 'candidate-other')!
    const replacement = ModelSlotStore.ensure('conn-b', 'candidate-new')!
    const decision = ModelSlotStore.ensure('jev', 'candidate-judge')!
    const named = ModelSlotStore.createRoute({ name: 'candidate holder', targetSlotId: old })!
    const candidateRoute = ModelSlotStore.createRoute({ name: 'candidate replacement', targetSlotId: replacement })!
    const preset = ChatJudgePresetStore.create({ name: 'candidate escalation', modelSlotId: decision, escalationSlotId: old })
    const profile = ChatProfileStore.create({ name: 'candidate consumer', modelSlotId: named.id, reactionEnabled: false, reactionSlotId: old })
    assert.equal(ChatProfileStore.update(profile.id, { reactionEnabled: false })!.reactionSlotId, old)
    const previousChat = ModelSlotStore.defaultTarget()!.id
    ModelSlotStore.setDefault(old)
    const ids = [old, other]
    const candidates = ModelSlotStore.replacementCandidates(ids)
    assert.ok(candidates.includes(replacement))
    assert.ok(candidates.includes(candidateRoute.id))
    assert.ok(!candidates.includes(old) && !candidates.includes(other) && !candidates.includes(decision))
    const rollback = new Error('rollback successful candidate')
    for (const candidate of ModelSlotStore.list().map((slot) => slot.id)) {
      let removed = false
      try {
        db.transaction(() => {
          ModelSlotStore.syncConnection('conn-b', ModelSlotStore.ofConnection('conn-b').filter((slot) => !ids.includes(slot.id)).map((slot) => slot.model), candidate)
          removed = true
          assert.equal(ModelSlotStore.defaultTarget()!.id, ModelSlotStore.target(candidate)!.id)
          throw rollback
        })()
      } catch (error) {
        if (error !== rollback && !(error instanceof ChatProfileError)) throw error
      }
      assert.equal(removed, candidates.includes(candidate), `candidate ${candidate} and removal disagree`)
    }
    assert.equal(ChatProfileStore.find(profile.id)!.reactionSlotId, old, 'candidate checks and rolled-back removals cannot alter settings')
    ModelSlotStore.setDefault(previousChat)
    ChatProfileStore.update(profile.id, { modelSlotId: replacement, reactionSlotId: replacement })
    assert.ok(!ModelSlotStore.replacementCandidates([old]).includes(decision), 'judge-preset escalation alone requires an LLM')
    ChatJudgePresetStore.update(preset.id, { escalationSlotId: null })
    assert.ok(ModelSlotStore.replacementCandidates([old]).includes(decision), 'a named route with no LLM consumers accepts a decision target')
    assert.throws(() => db.transaction(() => {
      ModelSlotStore.delete(old, decision)
      assert.equal(ModelSlotStore.target(named.id)!.id, decision)
      throw rollback
    })(), (error) => error === rollback)
    ChatJudgePresetStore.update(preset.id, { escalationSlotId: old })
    ChatProfileStore.update(profile.id, { modelSlotId: named.id, reactionSlotId: old })
    ModelSlotStore.setDefault(old)
    ModelSlotStore.delete(old, candidateRoute.id)
    assert.equal(ModelSlotStore.defaultTarget()!.id, replacement)
    assert.equal(ModelSlotStore.target(named.id)!.id, replacement)
    assert.equal(ChatJudgePresetStore.find(preset.id)!.escalationSlotId, candidateRoute.id)
    ModelSlotStore.setDefault(previousChat)
    ChatProfileStore.delete(profile.id)
    ChatJudgePresetStore.delete(preset.id)
    ModelSlotStore.delete(named.id)
    ModelSlotStore.delete(candidateRoute.id)
    ModelSlotStore.delete(other)
    ModelSlotStore.delete(replacement)
    ModelSlotStore.delete(decision)
  })

  await t.test('chat overrides never hold a removed model and fall back to the profile', async () => {
    const { CodexChatStore } = await import('../src/services/codex-chat/codexChatStore')
    const own = rowOf('conn-a', 'conn-a-default')!
    const custom = ModelSlotStore.ensure('conn-b', 'temporary-override')!
    const profile = ChatProfileStore.create({ name: 'override fallback', modelSlotId: own })
    const thread = CodexChatStore.createThread(null, 'override', 'llm', profile.id)
    CodexChatStore.updateThreadContext(thread, { chatModelSlotId: custom, reactionModelSlotId: custom })
    db.prepare('INSERT INTO chat_group_members(thread_id, profile_id, chat_model_slot_id) VALUES(?, ?, ?)').run(thread, profile.id, custom)
    assert.equal(isSlotUsed(ModelSlotStore.find(custom)!), false)
    assert.equal(ModelSlotStore.delete(custom), true)
    assert.equal(CodexChatStore.findThreadById(thread)!.chat_model_slot_id, null)
    assert.equal(CodexChatStore.findThreadById(thread)!.reaction_model_slot_id, null)
    assert.equal(ChatProfileStore.find(profile.id, thread)!.modelSlotId, own)
    assert.equal((db.prepare('SELECT chat_model_slot_id FROM chat_group_members WHERE thread_id = ?').get(thread) as { chat_model_slot_id: number | null } | undefined)!.chat_model_slot_id, null)
    const changing = ModelSlotStore.ensure('conn-b', 'changing-override')!
    const route = ModelSlotStore.createRoute({ name: 'override only', targetSlotId: changing })!
    CodexChatStore.updateThreadContext(thread, { chatModelSlotId: route.id, reactionModelSlotId: route.id })
    const judge = ModelSlotStore.ensure('jev', 'override-judge')!
    ModelSlotStore.updateRoute(route.id, { targetSlotId: judge })
    assert.equal(CodexChatStore.findThreadById(thread)!.chat_model_slot_id, null)
    assert.equal(CodexChatStore.findThreadById(thread)!.reaction_model_slot_id, null)
    ModelSlotStore.delete(route.id)
    ModelSlotStore.delete(changing)
    ModelSlotStore.delete(judge)
    CodexChatStore.deleteThread(thread)
    ChatProfileStore.delete(profile.id)
  })

  await t.test('replacement rewrites configured roles and routes atomically', async () => {
    const { loadPostsSettings, updatePostsSettings } = await import('../src/services/posts/postsSettings')
    const { loadContentEvaluationSettings, updateContentEvaluationSettings } = await import('../src/services/contentEvaluation/definitionStore')
    const { ChatUserProfileStore } = await import('../src/services/codex-chat/chatUserProfiles')
    const old = ModelSlotStore.ensure('conn-b', 'replace-old')!
    const replacement = ModelSlotStore.ensure('conn-b', 'replace-new')!
    const route = ModelSlotStore.createRoute({ name: 'replacement route', targetSlotId: old })!
    const profile = ChatProfileStore.create({ name: 'replacement roles', modelSlotId: old, reactionEnabled: true, reactionSlotId: old })
    const preset = ChatJudgePresetStore.create({ name: 'replacement judge', modelSlotId: old, escalationSlotId: old })
    const user = ChatUserProfileStore.create(null, { name: 'replacement user', modelSlotId: old })
    updatePostsSettings({ knowledge: { judgeSlotId: old } })
    const evaluation = loadContentEvaluationSettings()
    updateContentEvaluationSettings({ ...evaluation, expectedRevision: evaluation.revision, modelSlotId: old })
    assert.throws(() => ModelSlotStore.delete(old, old), /모델/)
    const incompatible = ModelSlotStore.ensure('jev', 'incompatible-replacement')!
    assert.throws(() => ModelSlotStore.delete(old, incompatible), /호환/)
    ModelSlotStore.delete(incompatible)
    db.exec(`CREATE TEMP TRIGGER fail_removal BEFORE DELETE ON llm_model_slots WHEN OLD.id = ${old}
      BEGIN SELECT RAISE(ABORT, 'test removal rollback'); END`)
    assert.throws(() => ModelSlotStore.delete(old, replacement), /test removal rollback/)
    db.exec('DROP TRIGGER fail_removal')
    assert.equal(ChatProfileStore.find(profile.id)!.modelSlotId, old)
    assert.equal(loadPostsSettings().knowledge.judgeSlotId, old)
    assert.equal(loadContentEvaluationSettings().modelSlotId, old)
    assert.equal(ModelSlotStore.delete(old, replacement), true)
    assert.equal(ChatProfileStore.find(profile.id)!.modelSlotId, replacement)
    assert.equal(ChatProfileStore.find(profile.id)!.reactionSlotId, replacement)
    assert.equal(ModelSlotStore.target(route.id)!.id, replacement)
    assert.equal(ChatJudgePresetStore.find(preset.id)!.modelSlotId, replacement)
    assert.equal(ChatJudgePresetStore.find(preset.id)!.escalationSlotId, replacement)
    assert.equal(ChatUserProfileStore.find(null, user.id)!.modelSlotId, replacement)
    assert.equal(loadContentEvaluationSettings().modelSlotId, replacement)
    assert.equal(loadPostsSettings().knowledge.judgeSlotId, replacement)
    const kept = rowOf('conn-a', 'conn-a-default')!
    ModelSlotStore.syncConnection('conn-b', ModelSlotStore.ofConnection('conn-b').filter((slot) => slot.id !== replacement).map((slot) => slot.model), kept)
    assert.equal(ChatProfileStore.find(profile.id)!.modelSlotId, kept)
    assert.equal(loadPostsSettings().knowledge.judgeSlotId, kept)
    ExternalApiProvider.create({ provider_name: 'remove-connection', display_name: 'Remove connection', provider_type: 'llm_ollama', base_url: 'http://unused.invalid' })
    const removedConnectionSlot = ModelSlotStore.ensure('remove-connection', 'model')!
    ChatProfileStore.update(profile.id, { modelSlotId: removedConnectionSlot })
    db.transaction(() => {
      deleteModelsOfConnection('remove-connection', kept)
      ExternalApiProvider.delete('remove-connection')
    })()
    assert.equal(ChatProfileStore.find(profile.id)!.modelSlotId, kept)
    ChatProfileStore.delete(profile.id)
    ChatJudgePresetStore.delete(preset.id)
    ChatUserProfileStore.delete(null, user.id)
    updatePostsSettings({ knowledge: { judgeSlotId: null } })
    const latest = loadContentEvaluationSettings()
    updateContentEvaluationSettings({ ...latest, expectedRevision: latest.revision, modelSlotId: null })
    ModelSlotStore.delete(route.id)
  })

  await t.test('syncConnection swaps an in-use model directly onto a newly registered model atomically', async () => {
    const { loadPostsSettings, updatePostsSettings } = await import('../src/services/posts/postsSettings')
    const { loadContentEvaluationSettings, updateContentEvaluationSettings } = await import('../src/services/contentEvaluation/definitionStore')
    const { ChatUserProfileStore } = await import('../src/services/codex-chat/chatUserProfiles')
    const previousChat = ModelSlotStore.defaultTarget()!.id
    const old = ModelSlotStore.ensure('conn-b', 'swap-old')!
    const route = ModelSlotStore.createRoute({ name: 'swap route', targetSlotId: old })!
    const profile = ChatProfileStore.create({ name: 'swap consumer', modelSlotId: old, reactionEnabled: true, reactionSlotId: old })
    const preset = ChatJudgePresetStore.create({ name: 'swap judge', modelSlotId: old, escalationSlotId: old })
    const user = ChatUserProfileStore.create(null, { name: 'swap user', modelSlotId: old })
    updatePostsSettings({ knowledge: { judgeSlotId: old } })
    const evaluation = loadContentEvaluationSettings()
    updateContentEvaluationSettings({ ...evaluation, expectedRevision: evaluation.revision, modelSlotId: old })
    ModelSlotStore.setDefault(old)
    const baseModels = ModelSlotStore.ofConnection('conn-b').filter((slot) => slot.id !== old).map((slot) => slot.model)

    assert.throws(() => ModelSlotStore.syncConnection('conn-b', [...baseModels, 'swap-new'], previousChat, 'swap-new'), /하나만/)
    assert.equal(rowOf('conn-b', 'swap-new'), null)
    assert.throws(() => ModelSlotStore.syncConnection('conn-b', [...baseModels, 'swap-new'], undefined, 'not-checked'), /삭제하지 않는/)
    assert.equal(rowOf('conn-b', 'swap-new'), null)
    assert.throws(() => ModelSlotStore.syncConnection('conn-b', [...baseModels, 'swap-new']), /쓰는 곳이 있어서 뺄 수 없어/)
    assert.equal(rowOf('conn-b', 'swap-new'), null, 'validation failure rolls back the newly inserted model')
    assert.throws(() => ModelSlotStore.syncConnection('conn-b', [...baseModels, 'swap-new'], old), /대체 모델/)
    assert.equal(rowOf('conn-b', 'swap-new'), null)

    db.exec(`CREATE TEMP TRIGGER fail_swap_removal BEFORE DELETE ON llm_model_slots WHEN OLD.id = ${old}
      BEGIN SELECT RAISE(ABORT, 'test swap rollback'); END`)
    assert.throws(() => ModelSlotStore.syncConnection('conn-b', [...baseModels, 'swap-new'], undefined, 'swap-new'), /test swap rollback/)
    db.exec('DROP TRIGGER fail_swap_removal')
    assert.equal(rowOf('conn-b', 'swap-new'), null, 'delete failure rolls back the newly inserted model')
    assert.equal(ModelSlotStore.find(old)?.id, old)
    assert.equal(ChatProfileStore.find(profile.id)!.modelSlotId, old)
    assert.equal(ModelSlotStore.defaultTarget()!.id, old)

    const synced = ModelSlotStore.syncConnection('conn-b', [...baseModels, 'swap-new'], undefined, 'swap-new')
    const swapped = synced.find((slot) => slot.model === 'swap-new')!
    assert.ok(swapped)
    assert.equal(ModelSlotStore.find(old), null)
    assert.equal(ChatProfileStore.find(profile.id)!.modelSlotId, swapped.id)
    assert.equal(ChatProfileStore.find(profile.id)!.reactionSlotId, swapped.id)
    assert.equal(ModelSlotStore.target(route.id)!.id, swapped.id)
    assert.equal(ChatJudgePresetStore.find(preset.id)!.modelSlotId, swapped.id)
    assert.equal(ChatJudgePresetStore.find(preset.id)!.escalationSlotId, swapped.id)
    assert.equal(ChatUserProfileStore.find(null, user.id)!.modelSlotId, swapped.id)
    assert.equal(loadContentEvaluationSettings().modelSlotId, swapped.id)
    assert.equal(loadPostsSettings().knowledge.judgeSlotId, swapped.id)
    assert.equal(ModelSlotStore.defaultTarget()!.id, swapped.id)

    ModelSlotStore.setDefault(previousChat)
    ChatProfileStore.delete(profile.id)
    ChatJudgePresetStore.delete(preset.id)
    ChatUserProfileStore.delete(null, user.id)
    updatePostsSettings({ knowledge: { judgeSlotId: null } })
    const latest = loadContentEvaluationSettings()
    updateContentEvaluationSettings({ ...latest, expectedRevision: latest.revision, modelSlotId: null })
    ModelSlotStore.delete(route.id)
    ModelSlotStore.delete(swapped.id)
  })

  await t.test('replacementCandidateOptions evaluates pendingConnection compatibility for new models and kept slots', () => {
    for (const invalid of ['bad', [], {}, { providerName: '', providerType: 'llm_ollama' }, { providerName: 'conn-b', providerType: '   ' }]) {
      assert.throws(() => ModelSlotStore.replacementCandidateOptions([], invalid), ChatProfileError)
    }
    assert.deepEqual(ModelSlotStore.replacementCandidateOptions([]), { slotIds: [] })
    assert.deepEqual(ModelSlotStore.replacementCandidateOptions([], { providerName: 'conn-b', providerType: 'llm_ollama' }), { slotIds: [], pendingAllowed: true })
    assert.deepEqual(ModelSlotStore.replacementCandidateOptions([], { providerName: 'conn-b', providerType: 'general' }), { slotIds: [], pendingAllowed: false })

    const old = ModelSlotStore.ensure('conn-b', 'pending-old')!
    const kept = ModelSlotStore.ensure('conn-b', 'pending-kept')!
    const keptRoute = ModelSlotStore.createRoute({ name: 'pending kept route', targetSlotId: kept })!
    const otherConnSlot = rowOf('conn-a', 'conn-a-default')!

    const profile = ChatProfileStore.create({ name: 'pending llm consumer', modelSlotId: old })
    const llmPending = ModelSlotStore.replacementCandidateOptions([old], { providerName: 'conn-b', providerType: 'llm_ollama' })
    assert.equal(llmPending.pendingAllowed, true)
    assert.ok(llmPending.slotIds.includes(kept))
    assert.ok(llmPending.slotIds.includes(keptRoute.id))
    assert.ok(llmPending.slotIds.includes(otherConnSlot))

    const typesafeForLlm = ModelSlotStore.replacementCandidateOptions([old], { providerName: 'conn-b', providerType: 'decision_typesafe' })
    assert.equal(typesafeForLlm.pendingAllowed, false)
    assert.ok(!typesafeForLlm.slotIds.includes(kept), 'kept slot on connection switching to TypeSafe cannot take LLM consumers')
    assert.ok(!typesafeForLlm.slotIds.includes(keptRoute.id), 'route reaching kept slot on connection switching to TypeSafe is excluded')
    assert.ok(typesafeForLlm.slotIds.includes(otherConnSlot))
    ChatProfileStore.delete(profile.id)

    const judgePreset = ChatJudgePresetStore.create({ name: 'pending judge only', modelSlotId: old })
    const typesafeForJudge = ModelSlotStore.replacementCandidateOptions([old], { providerName: 'conn-b', providerType: 'decision_typesafe' })
    assert.equal(typesafeForJudge.pendingAllowed, true)
    assert.ok(typesafeForJudge.slotIds.includes(kept))
    assert.ok(typesafeForJudge.slotIds.includes(keptRoute.id))

    const generalForJudge = ModelSlotStore.replacementCandidateOptions([old], { providerName: 'conn-b', providerType: 'general' })
    assert.equal(generalForJudge.pendingAllowed, false)
    assert.ok(!generalForJudge.slotIds.includes(kept))
    assert.ok(!generalForJudge.slotIds.includes(keptRoute.id))

    ChatJudgePresetStore.delete(judgePreset.id)
    ModelSlotStore.delete(keptRoute.id)
    ModelSlotStore.delete(old)
    ModelSlotStore.delete(kept)
  })

  await t.test('blank removal disables affected profile roles and flags them until repaired', async () => {
    const old = ModelSlotStore.ensure('conn-b', 'blank-old')!
    const preset = ChatJudgePresetStore.create({ name: 'blank judge', modelSlotId: old })
    const route = ModelSlotStore.createRoute({ name: 'blank route', targetSlotId: old })!
    const profile = ChatProfileStore.create({ name: 'blank roles', modelSlotId: old, summaryEnabled: true, summarySlotId: old,
      suggestEnabled: true, suggestSlotId: old, reactionEnabled: true, reactionSlotId: old, translationSlotId: old,
      judgePresetId: preset.id, judgeSlotId: old })
    assert.equal(ModelSlotStore.delete(old, null), true)
    const blank = ChatProfileStore.find(profile.id)!
    assert.equal(blank.isEnabled, false)
    assert.equal(blank.summaryEnabled, false)
    assert.equal(blank.suggestEnabled, false)
    assert.equal(blank.reactionEnabled, false)
    assert.equal(blank.judgePresetId, null)
    assert.deepEqual([...blank.removedModelRoles].sort(), ['chat', 'judge', 'reaction', 'suggest', 'summary', 'translation'])
    const unconfigured = ModelSlotStore.list().find((slot) => slot.routeKey === 'judge')!.unconfiguredConsumers!
    assert.ok(unconfigured.judgePresets.some((entry) => entry.id === preset.id))
    assert.ok(unconfigured.routes.some((entry) => entry.id === route.id))
    assert.deepEqual(ChatProfileStore.update(profile.id, { tagline: 'still blank' })!.removedModelRoles, blank.removedModelRoles)
    assert.deepEqual(ChatProfileStore.update(profile.id, { modelSlotId: rowOf('conn-a', 'conn-a-default'), summaryEnabled: true,
      suggestEnabled: true, reactionEnabled: true, translationSlotId: rowOf('conn-a', 'conn-a-default'),
      judgePresetId: preset.id, judgeSlotId: rowOf('conn-a', 'conn-a-default') })!.removedModelRoles, [])
    ChatProfileStore.delete(profile.id)
    ChatJudgePresetStore.delete(preset.id)
    ModelSlotStore.delete(route.id)
  })

  await t.test('profile validation never persists legacy model rows or truncated JSON on failure', () => {
    const before = db.prepare('SELECT * FROM llm_model_slots ORDER BY id').all()
    const oversized = JSON.stringify({ custom: 'x'.repeat(20_000) })
    assert.throws(() => ChatProfileStore.create({ name: 'invalid JSON size', providerName: 'conn-a', model: 'must-not-exist', extraParams: oversized }), /20000/)
    assert.throws(() => ChatProfileStore.create({ name: 'invalid late field', providerName: 'conn-a', model: 'must-not-exist', judgePresetId: 999999 }), /판단 프리셋/)
    assert.deepEqual(db.prepare('SELECT * FROM llm_model_slots ORDER BY id').all(), before)
    const draft = ChatProfileStore.draft({ name: 'draft', providerName: 'conn-a', model: 'draft-only' })
    assert.equal(draft.name, 'draft')
    assert.deepEqual(db.prepare('SELECT * FROM llm_model_slots ORDER BY id').all(), before, 'drafts do not create rows')
    const profile = ChatProfileStore.create({ name: 'atomic profile', providerName: 'conn-a', extraParams: '{"custom":true}' })
    assert.throws(() => ChatProfileStore.update(profile.id, { providerName: 'conn-a', model: 'failed-update', extraParams: oversized }), /20000/)
    assert.equal(ChatProfileStore.find(profile.id)!.extraParams, '{"custom":true}')
    assert.equal(rowOf('conn-a', 'failed-update'), null)
    assert.throws(() => ChatProfileStore.update(profile.id, { temperature: true as never }), /온도.*숫자/)
    assert.throws(() => ChatProfileStore.update(profile.id, { summaryEnabled: 'false' as never }), /요약 사용.*참 또는 거짓/)
    assert.throws(() => ChatProfileStore.update(profile.id, { contextTurns: null as never }), /대화 문맥 턴 수.*숫자/)
    const updated = ChatProfileStore.update(profile.id, { providerName: 'conn-a', model: 'successful-update' })!
    assert.equal(updated.modelSlotId, rowOf('conn-a', 'successful-update'))
    ChatProfileStore.delete(profile.id)
    ModelSlotStore.delete(updated.modelSlotId!)
  })

  await t.test('a connection saved with a default model gets it as its first row and keeps no model key', () => {
    assert.ok(rowOf('conn-a', 'conn-a-default'))
    assert.ok(rowOf('conn-b', 'conn-b-default'))
    assert.throws(() => rowOf('plain', 'plain-default'), /연결을 찾을 수 없어/, 'only model connections hold rows')
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM llm_model_slots WHERE provider_name = 'plain'").get() as { n: number }).n, 0)
    assert.deepEqual(configOf('conn-a'), { request_timeout_ms: 5000 })
    const defaults = ModelSlotStore.list().filter((slot) => slot.isDefault)
    assert.deepEqual(defaults.map((slot) => slot.model), ['conn-a-default'], 'the first LLM row becomes the one default')
    assert.equal(defaults[0].label, '대표 · 대화', 'the default is the chat representative model')
    assert.equal(defaults[0].kind, 'route')
    assert.equal(ModelSlotStore.defaultTarget()?.label, 'Display conn-a · conn-a-default')
    ExternalApiProvider.update('conn-b', { additional_config: { default_model: 'conn-b-second' } })
    assert.ok(rowOf('conn-b', 'conn-b-second'), 'an update with a default model adds it too')
    assert.deepEqual(configOf('conn-b'), {})
    assert.equal(primaryModelOf('conn-b'), 'conn-b-default')
  })

  await t.test('disabled roles release assignments and unconfigured judges cannot be registered', (s) => {
    const model = ModelSlotStore.ensure('conn-b', 'optional-role')!
    const profile = ChatProfileStore.create({
      name: 'optional roles', engine: 'llm', summaryEnabled: true, summarySlotId: model,
      suggestEnabled: true, suggestSlotId: model,
    })
    s.after(() => {
      ChatProfileStore.delete(profile.id)
      ModelSlotStore.delete(model)
    })
    const disabled = ChatProfileStore.update(profile.id, { summaryEnabled: false, suggestEnabled: false })!
    assert.equal(disabled.summarySlotId, null)
    assert.equal(disabled.suggestSlotId, null)
    assert.deepEqual(ModelSlotStore.find(model)!.profiles, [])
    assert.equal(ModelSlotStore.delete(model), true, 'turning roles off releases their model without another confirmation')
    ChatProfileStore.delete(profile.id)

    const emptyJudge = ModelSlotStore.routeId('judge')!
    assert.throws(() => ChatJudgePresetStore.create({ name: 'no judge', items: [] }), /판단 모델/)
    assert.throws(() => ChatJudgePresetStore.create({ name: 'empty route', modelSlotId: emptyJudge }), /모델/)
    assert.throws(() => ChatProfileStore.create({ name: 'empty chat', modelSlotId: emptyJudge }), /모델/)
    const preset = ChatJudgePresetStore.create({ name: 'configured', modelSlotId: rowOf('conn-a', 'conn-a-default') })
    assert.throws(() => ChatJudgePresetStore.update(preset.id, { modelSlotId: null }), /판단 모델/)
    assert.equal(ChatJudgePresetStore.find(preset.id)!.modelSlotId, preset.modelSlotId, 'failed changes preserve the configured model')
    const judged = ChatProfileStore.create({ name: 'judged role', engine: 'codex', judgePresetId: preset.id, judgeSlotId: preset.modelSlotId })
    assert.equal(ChatProfileStore.update(judged.id, { judgePresetId: null })!.judgeSlotId, null)
    ChatProfileStore.delete(judged.id)
    ModelSlotStore.updateRoute(emptyJudge, { targetSlotId: preset.modelSlotId })
    const inherited = ChatJudgePresetStore.create({ name: 'default judge' })
    assert.equal(inherited.modelSlotId, null, 'a configured default can be inherited')
    ModelSlotStore.updateRoute(emptyJudge, { targetSlotId: null })
    assert.throws(() => ChatProfileStore.create({ name: 'unconfigured preset', engine: 'codex', judgePresetId: inherited.id }), /판단 모델/)
    ChatJudgePresetStore.delete(inherited.id)
    ChatJudgePresetStore.delete(preset.id)
  })

  await t.test('untouched legacy values survive partial saves; new oversized text is refused', () => {
    const profile = ChatProfileStore.create({ name: 'legacy text', providerName: 'conn-a', systemPrompt: 'full prompt' })
    const authorNote = 'x'.repeat(5000)
    const extraParams = 'invalid legacy JSON'
    db.prepare('UPDATE llm_chat_profiles SET author_note = ?, extra_params = ? WHERE id = ?').run(authorNote, extraParams, profile.id)
    const updated = ChatProfileStore.update(profile.id, { isEnabled: false })!
    assert.equal(updated.authorNote, authorNote)
    assert.equal(updated.extraParams, extraParams)
    assert.throws(() => ChatProfileStore.update(profile.id, { authorNote }), /작가 노트.*4000/)
    assert.throws(() => ChatProfileStore.draft({ name: '', engine: 'codex' }), /프로필 이름: 비워 둘 수 없어/)
    ChatProfileStore.mapDirectory(() => {
      assert.equal(ChatProfileStore.find(profile.id)!.systemPrompt, 'full prompt', 'directory serialization cannot replace full find() results')
    })
    ChatProfileStore.delete(profile.id)
  })

  await t.test('a pending legacy judge pair cannot replace the required chat model', () => {
    const defaultTarget = t.mock.method(ModelSlotStore, 'defaultTarget', () => null)
    try {
      assert.throws(() => ChatProfileStore.create({ name: 'judge only', judgeProviderName: 'jev', judgeModel: 'pending-judge' }), /모델을 골라줘/)
      assert.equal(rowOf('jev', 'pending-judge'), null)
    } finally { defaultTarget.mock.restore() }
  })

  await t.test('Claude profiles persist their engine without an API connection and use the Claude transport', () => {
    const profile = ChatProfileStore.create({ name: 'Claude', engine: 'claude', model: 'sonnet', providerName: 'conn-a' })
    assert.equal(ChatProfileStore.find(profile.id)?.engine, 'claude')
    assert.equal(profile.modelSlotId, null)
    assert.equal(resolveProfileModel(profile, 'chat')?.providerName, '__conai_claude_code__')
    assert.equal(modelLabelOf(profile), 'Claude Code · sonnet')
    ChatProfileStore.delete(profile.id)
  })

  await t.test('Claude profiles preserve their thinking budget and CLI-only effort levels', () => {
    const profile = ChatProfileStore.create({ name: 'Claude max', engine: 'claude', model: 'opus', reasoningEffort: 'max', reasoningBudgetTokens: 4096 })
    assert.equal(profileGenerationOptions(profile).reasoningEffort, 'max')
    assert.equal(profileGenerationOptions(ChatProfileStore.find(profile.id)!).reasoningBudgetTokens, 4096)
    ChatProfileStore.update(profile.id, { systemPrompt: 'Updated instructions.' })
    assert.equal(ChatProfileStore.find(profile.id)!.reasoningBudgetTokens, 4096)
    ChatProfileStore.update(profile.id, { reasoningBudgetTokens: 8192 })
    assert.equal(profileGenerationOptions(ChatProfileStore.find(profile.id)!).reasoningBudgetTokens, 8192)
    ChatProfileStore.update(profile.id, { reasoningBudgetTokens: null })
    assert.equal(ChatProfileStore.find(profile.id)!.reasoningBudgetTokens, null)
    ChatProfileStore.delete(profile.id)
    assert.throws(() => ChatProfileStore.create({ name: 'Claude none', engine: 'claude', model: 'opus', reasoningEffort: 'none' }), ChatProfileError)
    assert.throws(() => ChatProfileStore.create({ name: 'API xhigh', engine: 'llm', reasoningEffort: 'xhigh' }), ChatProfileError)
  })

  await t.test('a legacy connection + model pair lands on that connection\'s row; a draft never creates one', () => {
    const before = ModelSlotStore.list().length
    const profile = ChatProfileStore.create({ name: 'legacy', engine: 'llm', providerName: 'conn-a', summaryProviderName: 'conn-b', summaryModel: 'small', judgeProviderName: 'jev' })
    assert.equal(profile.modelSlotId, rowOf('conn-a', 'conn-a-default'), 'an empty model is the connection\'s primary model')
    assert.equal(profile.summarySlotId, rowOf('conn-b', 'small'))
    assert.equal(profile.judgeSlotId, rowOf('jev', 'jev-latest'), 'a TypeSafe connection without models asks its default model')
    assert.equal(ModelSlotStore.list().length, before + 2)
    const stored = db.prepare('SELECT provider_name, model, summary_provider_name, judge_provider_name FROM llm_chat_profiles WHERE id = ?').get(profile.id)
    assert.deepEqual(stored, { provider_name: '', model: null, summary_provider_name: null, judge_provider_name: null }, 'the pair columns are cleared')

    const draft = ChatProfileStore.draft({ name: 'draft', engine: 'llm', providerName: 'conn-a', model: 'never-saved' })
    assert.equal(draft.modelSlotId, null)
    assert.equal(rowOf('conn-a', 'never-saved'), null)

    const patched = ChatProfileStore.update(profile.id, { providerName: 'conn-b', model: 'patched' })!
    assert.equal(patched.modelSlotId, rowOf('conn-b', 'patched'), 'a pair in a patch replaces the current row')
    assert.throws(() => ChatProfileStore.create({ name: 'bad', engine: 'llm', providerName: 'nope' }), /연결을 찾을 수 없어/)
    assert.throws(() => ChatProfileStore.create({ name: 'bad', engine: 'llm', providerName: 'plain' }), /연결을 찾을 수 없어/)
    ChatProfileStore.delete(profile.id)
  })

  await t.test('row validation: chat roles take LLM models only, the judge also TypeSafe ones; the default is an LLM model', () => {
    const jevRow = rowOf('jev', 'jev-latest')!
    assert.throws(() => ChatProfileStore.create({ name: 'x', engine: 'llm', modelSlotId: jevRow }), /채팅에 쓸 수 없어/)
    assert.throws(() => ChatProfileStore.create({ name: 'x', engine: 'llm', summarySlotId: jevRow }), /채팅에 쓸 수 없어/)
    assert.throws(() => ChatProfileStore.create({ name: 'x', engine: 'llm', modelSlotId: 99999 }), /모델을 찾을 수 없어/)
    const judged = ChatProfileStore.create({ name: 'judged', engine: 'llm', judgeSlotId: jevRow })
    assert.equal(judged.judgeSlotId, jevRow)
    assert.throws(() => ModelSlotStore.setDefault(jevRow), /LLM 연결의 모델만/)
    assert.throws(() => ChatJudgePresetStore.create({ name: 'p', items: [], escalationSlotId: jevRow }), /판단에 쓸 수 없는|채팅에 쓸 수 없어/)
    ChatProfileStore.delete(judged.id)
    ExternalApiProvider.create({ provider_name: 'gone-connection', display_name: 'Gone', provider_type: 'llm_ollama', base_url: 'http://unused.invalid' })
    const orphan = ModelSlotStore.ensure('gone-connection', 'orphan')!
    ExternalApiProvider.delete('gone-connection')
    assert.throws(() => ChatProfileStore.create({ name: 'x', engine: 'llm', summarySlotId: orphan }), /요약 모델의 AI 연결을 찾을 수 없어/, 'a row whose connection was deleted is no assignment, and the error names the role')
    ModelSlotStore.delete(orphan)
  })

  await t.test('deleting a chat or user profile clears suggestion writer links and the profile\'s token calibration', async () => {
    const { ChatUserProfileStore } = await import('../src/services/codex-chat/chatUserProfiles')
    const model = rowOf('conn-a', 'conn-a-default')!
    const writer = ChatProfileStore.create({ name: 'deleted writer', modelSlotId: model })
    const user = ChatUserProfileStore.create(null, { name: 'deleted user writer', modelSlotId: model })
    const byProfile = ChatProfileStore.create({ name: 'profile-written', modelSlotId: model, suggestEnabled: true, suggestProfileId: writer.id })
    const byUser = ChatProfileStore.create({ name: 'user-written', modelSlotId: model, suggestEnabled: true, suggestUserProfileId: user.id })
    db.prepare("INSERT INTO chat_estimate_ratios (profile_id, model_key, ratio) VALUES (?, 'measured', 1.2)").run(writer.id)
    ChatProfileStore.delete(writer.id)
    ChatUserProfileStore.delete(null, user.id)
    assert.equal(ChatProfileStore.find(byProfile.id)!.suggestProfileId, null)
    assert.equal(ChatProfileStore.find(byUser.id)!.suggestUserProfileId, null)
    assert.equal(db.prepare('SELECT 1 FROM chat_estimate_ratios WHERE profile_id = ?').get(writer.id), undefined)
    ChatProfileStore.delete(byProfile.id)
    ChatProfileStore.delete(byUser.id)
  })

  await t.test('shared route/provider changes preserve chat consumers while judge-only TypeSafe remains valid', () => {
    const model = ModelSlotStore.ensure('conn-b', 'guarded-route')!
    const route = ModelSlotStore.createRoute({ name: 'guarded', targetSlotId: model })!
    const profile = ChatProfileStore.create({ name: 'route consumer', modelSlotId: route.id })
    const typesafe = rowOf('jev', 'jev-latest')!
    assert.throws(() => ModelSlotStore.updateRoute(route.id, { targetSlotId: typesafe }), /route consumer/)
    assert.throws(() => assertConnectionTypeChange('conn-b', 'decision_typesafe'), /route consumer/)
    assert.equal(ModelSlotStore.target(route.id)!.id, model)
    ChatProfileStore.update(profile.id, { modelSlotId: null, judgeSlotId: route.id })
    assert.equal(ModelSlotStore.updateRoute(route.id, { targetSlotId: typesafe })!.model, 'jev-latest')
    ChatProfileStore.delete(profile.id)
    ModelSlotStore.delete(route.id)
    ModelSlotStore.delete(model)
  })

  await t.test('resolution: the role\'s row, else the chat model (summary, suggestions) or nothing (translation); chat falls back to the default', () => {
    const fast = ModelSlotStore.ensure('conn-b', 'fast')!
    const profile = ChatProfileStore.create({ name: 'roles', engine: 'llm', modelSlotId: fast, translationSlotId: fast })
    const chat = resolveProfileModel(profile, 'chat')!
    assert.deepEqual([chat.providerName, chat.model, chat.via, chat.label], ['conn-b', 'fast', 'slot', 'Display conn-b · fast'])
    assert.deepEqual([resolveProfileModel(profile, 'summary')?.model, resolveProfileModel(profile, 'summary')?.via], ['fast', 'inherit'])
    assert.equal(resolveProfileModel(profile, 'suggest')?.via, 'inherit')
    assert.equal(hasTranslation(profile), true)
    assert.equal(hasTranslation({ ...profile, translationSlotId: null }), false)
    const loose = { ...profile, modelSlotId: null }
    assert.deepEqual([resolveProfileModel(loose, 'chat')?.model, resolveProfileModel(loose, 'chat')?.via], ['conn-a-default', 'default'])
    const codex = { ...profile, engine: 'codex' as const, model: 'gpt-5.5', translationSlotId: null }
    assert.equal(resolveProfileModel(codex, 'chat'), null)
    assert.equal(resolveProfileModel(codex, 'summary'), null, 'Codex helpers need a row of their own')
    assert.equal(resolveProfileModel({ ...codex, suggestSlotId: fast }, 'suggest')?.model, 'fast')
    assert.equal(modelLabelOf(codex), 'Codex · gpt-5.5')
    assert.equal(modelLabelOf(profile), 'Display conn-b · fast')
    ChatProfileStore.delete(profile.id)
  })

  await t.test('sync sets a connection\'s models in order, never dropping one in use; changing a row reaches its users', () => {
    const used = ModelSlotStore.ensure('conn-b', 'keep-me')!
    const profile = ChatProfileStore.create({ name: '세라', engine: 'llm', modelSlotId: used })
    assert.throws(() => ModelSlotStore.syncConnection('conn-b', ['conn-b-default']), /쓰는 곳이 있어서 뺄 수 없어: keep-me \(세라\)/)
    const synced = ModelSlotStore.syncConnection('conn-b', ['new-one', 'keep-me'])
    assert.deepEqual(synced.map((slot) => slot.model), ['new-one', 'keep-me'], 'unused rows go, missing ones come, in list order')
    assert.equal(synced.find((slot) => slot.model === 'keep-me')?.id, used, 'a kept model keeps its row')
    assert.deepEqual(synced.find((slot) => slot.id === used)?.profiles, [{ id: profile.id, name: '세라', roles: ['chat'] }])
    assert.throws(() => ModelSlotStore.syncConnection('plain', ['x']), /연결을 찾을 수 없어/)

    ModelSlotStore.update(used, { model: 'renamed' })
    assert.equal(resolveProfileModel(ChatProfileStore.find(profile.id)!, 'chat')?.model, 'renamed')
    assert.throws(() => ModelSlotStore.update(used, { model: 'new-one' }), /같은 모델이 이미 있어/)
    assert.throws(() => ModelSlotStore.delete(used), /쓰는 곳이 있어서 지울 수 없어: 세라/)
    ChatProfileStore.delete(profile.id)
    assert.equal(ModelSlotStore.delete(used), true)
  })

  await t.test('the default moves to another LLM row when its row goes; a connection with used models cannot be deleted', () => {
    const defaultRowId = ModelSlotStore.defaultTarget()!.id
    assert.equal(ModelSlotStore.find(defaultRowId)?.providerName, 'conn-a')
    ModelSlotStore.syncConnection('conn-a', ['conn-a-other'])
    assert.equal(ModelSlotStore.find(defaultRowId), null, 'the chat representative model never holds its row in place')
    const defaults = ModelSlotStore.list().filter((slot) => slot.isDefault)
    assert.equal(defaults.length, 1)
    assert.notEqual(defaults[0].providerType, 'decision_typesafe')
    assert.notEqual(ModelSlotStore.defaultTarget()?.id, defaultRowId, 'it moved to another LLM row')

    const row = rowOf('conn-a', 'conn-a-other')!
    const preset = ChatJudgePresetStore.create({ name: '판정', items: [], modelSlotId: rowOf('jev', 'jev-latest'), escalationSlotId: row })
    assert.match(modelReferencesOfConnection('conn-a').models.join(), /conn-a-other \(판단 프리셋 판정\)/)
    ChatJudgePresetStore.delete(preset.id)
    assert.deepEqual(modelReferencesOfConnection('conn-a'), { models: [] })
    deleteModelsOfConnection('conn-a')
    assert.deepEqual(ModelSlotStore.ofConnection('conn-a'), [])
  })

  await t.test('migration: default models, direct pairs, inherited summary models, judges and duplicate rows land on rows', () => {
    db.prepare("UPDATE external_api_providers SET additional_config = ? WHERE provider_name = 'conn-a'").run(JSON.stringify({ default_model: 'legacy-default', thinking_switch: 'none' }))
    const dupA = Number(db.prepare("INSERT INTO llm_model_slots (name, provider_name, model) VALUES ('대화', 'conn-b', 'dup')").run().lastInsertRowid)
    const dupB = Number(db.prepare("INSERT INTO llm_model_slots (name, provider_name, model, is_default) VALUES ('요약', 'conn-b', 'dup', 0)").run().lastInsertRowid)
    const insert = db.prepare(`
      INSERT INTO llm_chat_profiles (name, engine, provider_name, model, summary_provider_name, summary_model, translation_slot_id, judge_provider_name, judge_model, system_prompt, greeting)
      VALUES (@name, @engine, @provider_name, @model, @summary_provider_name, @summary_model, @translation_slot_id, @judge_provider_name, @judge_model, '', '')
    `)
    const direct = Number(insert.run({ name: 'direct', engine: 'llm', provider_name: 'conn-a', model: '', summary_provider_name: null, summary_model: 'tiny', translation_slot_id: dupB, judge_provider_name: 'jev', judge_model: '' }).lastInsertRowid)
    const codex = Number(insert.run({ name: 'codex', engine: 'codex', provider_name: '', model: 'gpt-5.5', summary_provider_name: 'conn-b', summary_model: 'sum', translation_slot_id: null, judge_provider_name: null, judge_model: null }).lastInsertRowid)
    const preset = Number(db.prepare("INSERT INTO chat_judge_presets (name, provider_name, model, escalation_provider_name, escalation_model) VALUES ('old', 'jev', 'jev-2', 'conn-b', '')").run().lastInsertRowid)

    migrateLlmModelRows(db)
    migrateLlmModelRows(db)

    const rows = ModelSlotStore.list()
    assert.equal(rows.filter((slot) => slot.providerName === 'conn-b' && slot.model === 'dup').length, 1, 'duplicates merged')
    const p = ChatProfileStore.find(direct)!
    assert.equal(p.modelSlotId, rowOf('conn-a', 'legacy-default'))
    assert.equal(p.summarySlotId, rowOf('conn-a', 'tiny'), 'a summary model alone ran on the chat connection')
    assert.equal(p.translationSlotId, dupA, 'references move to the kept duplicate')
    assert.equal(p.judgeSlotId, rowOf('jev', 'jev-latest'))
    const c = ChatProfileStore.find(codex)!
    assert.deepEqual([c.model, c.modelSlotId, c.summarySlotId], ['gpt-5.5', null, rowOf('conn-b', 'sum')])
    const migratedPreset = ChatJudgePresetStore.find(preset)!
    assert.deepEqual([migratedPreset.modelSlotId, migratedPreset.escalationSlotId], [rowOf('jev', 'jev-2'), rowOf('conn-b', 'conn-b-default')])
    assert.deepEqual(configOf('conn-a'), { thinking_switch: 'none' })
    assert.equal(rows.filter((slot) => slot.isDefault).length, 1)
    const cleared = db.prepare('SELECT provider_name, model, summary_model, judge_provider_name FROM llm_chat_profiles WHERE id = ?').get(direct)
    assert.deepEqual(cleared, { provider_name: '', model: null, summary_model: null, judge_provider_name: null })
  })

  await t.test('usage counts saved workflow LLM nodes per row through the profile they chat as', () => {
    let moduleId = (db.prepare("SELECT id FROM module_definitions WHERE internal_fixed_values LIKE '%system.call_llm%' LIMIT 1").get() as { id: number } | undefined)?.id
    if (moduleId === undefined) {
      moduleId = Number(db.prepare(`
        INSERT INTO module_definitions (name, engine_type, authoring_source, template_defaults, exposed_inputs, output_ports, internal_fixed_values)
        VALUES ('test llm', 'system', 'manual', '{}', '[]', '[]', '{"operation_key":"system.call_llm"}')
      `).run().lastInsertRowid)
    }
    const row = ModelSlotStore.ensure('conn-b', 'wf-model')!
    const viaRow = ChatProfileStore.create({ name: 'wf-profile', engine: 'llm', modelSlotId: row })
    const graph = {
      nodes: [
        { id: 'a', module_id: moduleId, input_values: { profile_id: viaRow.id } },
        { id: 'b', module_id: moduleId, input_values: { profile_id: viaRow.id } },
        { id: 'd', module_id: moduleId, input_values: { provider_name: 'conn-b' } },
        { id: 'e', module_id: moduleId + 1000, input_values: { profile_id: viaRow.id } },
      ],
      edges: [],
    }
    db.prepare('INSERT INTO graph_workflows (name, graph_json) VALUES (?, ?)').run('wf test', JSON.stringify(graph))
    assert.deepEqual(buildModelUsage().slots.find((entry) => entry.id === row), { id: row, workflowNodes: 2 })
  })

  await t.test('representative models route to a model row across connections; re-pointing one reaches everything that picked it', async () => {
    const { resolveSummaryPrompt, DEFAULT_CHAT_SUMMARY_PROMPT } = await import('../src/services/codex-chat/chatProfiles')
    const chatRoute = ModelSlotStore.routeId('chat')!
    const summaryRoute = ModelSlotStore.routeId('summary')!
    const judgeRoute = ModelSlotStore.routeId('judge')!
    assert.deepEqual(ModelSlotStore.list().filter((slot) => slot.kind === 'route').map((slot) => slot.routeKey), ['chat', 'summary', 'translation', 'suggest', 'judge'], 'the built-in routes come first, in part order')

    const a = ModelSlotStore.ensure('conn-b', 'route-a')!
    const b = ModelSlotStore.ensure('conn-a', 'route-b')!
    ModelSlotStore.updateRoute(chatRoute, { targetSlotId: a })
    const profile = ChatProfileStore.create({ name: 'routed', engine: 'llm', modelSlotId: chatRoute })
    const chat = resolveProfileModel(profile, 'chat')!
    assert.deepEqual([chat.providerName, chat.model, chat.slotId, chat.routeId], ['conn-b', 'route-a', a, chatRoute])
    assert.deepEqual([resolveProfileModel(profile, 'summary')?.model, resolveProfileModel(profile, 'summary')?.via], ['route-a', 'inherit'], 'the summary route follows the chat model')
    ModelSlotStore.updateRoute(chatRoute, { targetSlotId: b })
    assert.equal(resolveProfileModel(ChatProfileStore.find(profile.id)!, 'chat')?.model, 'route-b', 'the profile follows without being saved again, onto another connection')

    ModelSlotStore.updateRoute(summaryRoute, { targetSlotId: a })
    assert.deepEqual([resolveProfileModel(profile, 'summary')?.model, resolveProfileModel(profile, 'summary')?.via], ['route-a', 'default'], 'a summary route with a target is what an empty summary uses')
    const pinned = { ...profile, summarySlotId: summaryRoute }
    ModelSlotStore.updateRoute(summaryRoute, { targetSlotId: null })
    assert.equal(resolveProfileModel(pinned, 'summary')?.model, 'route-b', 'picking a summary route that follows the chat model follows the profile chat model')

    assert.throws(() => ModelSlotStore.updateRoute(chatRoute, { targetSlotId: null }), /비워둘 수 없어/)
    assert.throws(() => ModelSlotStore.updateRoute(chatRoute, { targetSlotId: rowOf('jev', 'jev-latest') }), /LLM 연결의 모델만/)
    assert.throws(() => ModelSlotStore.updateRoute(chatRoute, { targetSlotId: summaryRoute }), /연결의 모델만/)
    ModelSlotStore.updateRoute(judgeRoute, { targetSlotId: rowOf('jev', 'jev-latest') })
    assert.equal(ModelSlotStore.defaultJudgeTarget()?.model, 'jev-latest')
    assert.throws(() => ModelSlotStore.delete(rowOf('jev', 'jev-latest')!), /대표모델 판단/, 'the judge route holds its row')
    assert.throws(() => ModelSlotStore.delete(judgeRoute), /기본 대표모델은 지울 수 없어/)

    assert.equal(resolveSummaryPrompt(profile), DEFAULT_CHAT_SUMMARY_PROMPT)
    ModelSlotStore.updateRoute(summaryRoute, { prompt: '  짧게 요약해.  ' })
    assert.equal(resolveSummaryPrompt(profile), '짧게 요약해.', 'an empty summary prompt uses the part default')
    assert.equal(resolveSummaryPrompt({ ...profile, summaryPrompt: '내 요약' }), '내 요약', 'the profile own prompt wins')
    ModelSlotStore.updateRoute(summaryRoute, { prompt: '' })

    const fast = ModelSlotStore.createRoute({ name: '빠른 모델', targetSlotId: a })!
    assert.deepEqual([fast.kind, fast.routeKey, fast.label, fast.model], ['route', null, '대표 · 빠른 모델', 'route-a'])
    assert.throws(() => ModelSlotStore.createRoute({ name: '대화', targetSlotId: a }), /같은 이름/)
    assert.throws(() => ModelSlotStore.createRoute({ name: '빈 것' }), /가리킬 모델/)
    const user = ChatProfileStore.create({ name: 'fast-user', engine: 'llm', modelSlotId: fast.id })
    assert.throws(() => ModelSlotStore.delete(a), /대표모델 빠른 모델/, 'a named route holds its row')
    assert.throws(() => ModelSlotStore.delete(fast.id), /쓰는 곳이 있어서 지울 수 없어: fast-user/)
    ChatProfileStore.delete(user.id)
    assert.equal(ModelSlotStore.delete(fast.id), true)
    ChatProfileStore.delete(profile.id)
  })

  await t.test('route migration: the ★ / ⚖ rows a reference held move onto the chat / judge routes, other picks stay', async () => {
    const { migrateLlmModelRoutes } = await import('../src/database/llmModelRoutesMigration')
    const star = ModelSlotStore.ensure('conn-b', 'mig-star')!
    const other = ModelSlotStore.ensure('conn-b', 'mig-other')!
    const judge = rowOf('jev', 'jev-latest')!
    db.prepare('DELETE FROM llm_model_slots WHERE is_route = 1').run()
    db.prepare('UPDATE llm_model_slots SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END, is_default_judge = CASE WHEN id = ? THEN 1 ELSE 0 END').run(star, judge)
    const auto = ChatProfileStore.create({ name: 'auto', engine: 'llm', modelSlotId: star, summarySlotId: other, judgeSlotId: judge })
    const preset = ChatJudgePresetStore.create({ name: 'mig', items: [], modelSlotId: judge, escalationSlotId: star })
    migrateLlmModelRoutes(db)
    const chatRoute = ModelSlotStore.routeId('chat')!
    const judgeRoute = ModelSlotStore.routeId('judge')!
    assert.equal(ModelSlotStore.defaultTarget()?.id, star)
    assert.equal(ModelSlotStore.defaultJudgeTarget()?.id, judge)
    const migrated = ChatProfileStore.find(auto.id)!
    assert.deepEqual([migrated.modelSlotId, migrated.summarySlotId, migrated.judgeSlotId], [chatRoute, other, judgeRoute])
    const migratedPreset = ChatJudgePresetStore.find(preset.id)!
    assert.deepEqual([migratedPreset.modelSlotId, migratedPreset.escalationSlotId], [judgeRoute, chatRoute])
    migrateLlmModelRoutes(db)
    assert.equal(ModelSlotStore.list().filter((slot) => slot.kind === 'route').length, 5, 'runs once')
    ChatJudgePresetStore.delete(preset.id)
    ChatProfileStore.delete(auto.id)
  })
})
