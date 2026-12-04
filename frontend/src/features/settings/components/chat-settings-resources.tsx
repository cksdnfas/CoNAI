import { useRef, useState, type ComponentProps } from 'react'
import { useNavigate } from 'react-router-dom'
import { IMAGE_API_PROVIDER_LABELS } from '@conai/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, BookUser, Copy, Download, FileUp, ImagePlus, LayoutTemplate, Link2, List, Pencil, Plus, Rows3, Trash2, Wrench } from 'lucide-react'
import { ProviderIcon } from '@/components/common/provider-icons'
import { Button } from '@/components/ui/button'
import type { ActionMenuEntry } from '@/components/ui/action-menu'
import { Chip } from '@/components/ui/chip'
import { IconButton } from '@/components/ui/icon-button'
import { ResourceRow, ResourceRowStat, ResourceRowStatus } from '@/components/ui/resource-row'
import { RowGroup } from '@/components/ui/row-group'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import {
  CHAT_ADMIN_PROFILES_QUERY_KEY,
  CHAT_BLOCKS_QUERY_KEY,
  CHAT_GENERATION_PRESETS_QUERY_KEY,
  CHAT_LOREBOOKS_QUERY_KEY,
  CHAT_SKILLS_QUERY_KEY,
  CHAT_TOOL_PRESETS_QUERY_KEY,
  OWN_LOREBOOKS_QUERY_KEY,
  createChatBlock,
  createChatGenerationPreset,
  createChatToolPreset,
  importChatBlocks,
  importChatGenerationPresets,
  importChatLorebook,
  importChatToolPresets,
  listChatBlocks,
  listChatGenerationPresets,
  listChatLorebooks,
  CHAT_GENERATION_PRESET_KIND_SHORT,
  listChatSkills,
  listChatToolPresets,
  listOwnLorebooks,
  type ChatGenerationPreset,
  type ChatLorebook,
  type OwnedChatLorebook,
  type ChatSharedBlock,
  type ChatToolPreset,
} from '@/lib/api-codex-chat'
import { getErrorMessage } from '@/lib/error-message'
import { CHAT_JUDGE_PRESETS_QUERY_KEY, listChatJudgePresets, type ChatJudgePreset } from '@/lib/api-chat-judge'
import { useChatPage, useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { pageAction, pageChoice, pageNumber, pageObject } from '@/features/codex-chat/page-action-helpers'
import { ChatBlockEditorModal } from './chat-block-editor-modal'
import { downloadChatBlockFile, readChatBlockFile } from './chat-block-file'
import { BLOCK_KEY_PATTERN } from './chat-block-editor'
import { ChatGenerationPresetEditorModal } from './chat-generation-preset-editor-modal'
import { ChatJudgePresetGroup } from './chat-judge-preset-group'
import { ChatSkillEditorModal } from './chat-skill-editor-modal'
import { ChatSkillResourceGroup, type ChatSkillEditorTarget } from './chat-skill-resource-group'
import { downloadChatGenerationPresetFile, readChatGenerationPresetFile } from './chat-generation-preset-file'
import { useChatAdminLinks } from '@/features/codex-chat/chat-admin-location'
import { lorebookKey } from './chat-lorebook-editor-modal'
import { downloadChatLorebookFile } from './chat-lorebook-file'
import { ChatToolPresetEditorModal } from './chat-tool-preset-editor-modal'
import { downloadChatToolPresetFile, readChatToolPresetFile } from './chat-tool-preset-file'
import { SettingsEmptyRow, SettingsRowsSkeleton } from './settings-rows'
import { useChatResourceDelete } from './use-chat-resource-actions'

/** Label + icon colour of each kind: the group label and the rows' icons share the hue so a long list reads by colour. */
const KIND_CLASS = {
  tool: 'text-resource-tool',
  generation: 'text-resource-generation',
  block: 'text-resource-block',
  lorebook: 'text-resource-lorebook',
} as const

type Profiles = Array<{ id: number; name: string }>

/** Beside the name: the warning that no profile uses the resource. */
function NotLinked({ profiles }: { profiles: Profiles }) {
  const { t } = useI18n()
  return profiles.length === 0 ? <ResourceRowStatus>{t({ ko: '미연결', en: 'Not linked' })}</ResourceRowStatus> : null
}

/** Row end: one count about the resource, then how many profiles use it (names in the tooltip). */
function ResourceAside({ icon, value, tip, profiles }: { icon: ComponentProps<typeof ResourceRowStat>['icon']; value: ComponentProps<typeof ResourceRowStat>['children']; tip: string; profiles?: Profiles }) {
  return (
    <>
      <ResourceRowStat icon={icon} tip={tip}>{value}</ResourceRowStat>
      {profiles && profiles.length > 0 ? <ResourceRowStat icon={Link2} tip={profiles.map((profile) => profile.name).join(', ')}>{profiles.length}</ResourceRowStat> : null}
    </>
  )
}

/**
 * Tool presets, generation presets, skills, judge presets, display blocks and lorebooks shared by the chat profiles:
 * one kind per tab in the chat workspace (skills with the presets).
 */
export function ChatSettingsResources({ tab = 'presets', active = true }: { tab?: 'presets' | 'blocks' | 'lorebooks'; active?: boolean }) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  // A lorebook opens over this list (?lorebook=…).
  const navigate = useNavigate()
  const links = useChatAdminLinks()
  const shows = (kind: 'presets' | 'blocks' | 'lorebooks') => tab === kind
  const lorebookImportRef = useRef<HTMLInputElement>(null)
  const [blockEditor, setBlockEditor] = useState<{ shared: ChatSharedBlock | null } | null>(null)
  const blockImportRef = useRef<HTMLInputElement>(null)
  const [presetEditor, setPresetEditor] = useState<{ preset: ChatToolPreset | null } | null>(null)
  const presetImportRef = useRef<HTMLInputElement>(null)
  const [generationEditor, setGenerationEditor] = useState<{ preset: ChatGenerationPreset | null } | null>(null)
  const [judgeEditor, setJudgeEditor] = useState<{ preset: ChatJudgePreset | null } | null>(null)
  const [skillEditor, setSkillEditor] = useState<ChatSkillEditorTarget | null>(null)
  const generationImportRef = useRef<HTMLInputElement>(null)
  const deleteMutation = useChatResourceDelete()

  // The assistant can open resources from any tab; otherwise only the visible tab needs its lists.
  const wantsAllResources = useChatPage()?.enabled === true
  const lorebooksQuery = useQuery({ queryKey: CHAT_LOREBOOKS_QUERY_KEY, queryFn: listChatLorebooks, enabled: shows('lorebooks') || wantsAllResources })
  const ownLorebooksQuery = useQuery({ queryKey: OWN_LOREBOOKS_QUERY_KEY, queryFn: listOwnLorebooks, enabled: shows('lorebooks') || wantsAllResources })
  const blocksQuery = useQuery({ queryKey: CHAT_BLOCKS_QUERY_KEY, queryFn: listChatBlocks, enabled: shows('blocks') || wantsAllResources })
  const presetsQuery = useQuery({ queryKey: CHAT_TOOL_PRESETS_QUERY_KEY, queryFn: listChatToolPresets, enabled: shows('presets') || wantsAllResources })
  const generationPresetsQuery = useQuery({ queryKey: CHAT_GENERATION_PRESETS_QUERY_KEY, queryFn: listChatGenerationPresets, enabled: shows('presets') || wantsAllResources })
  const judgePresetsQuery = useQuery({ queryKey: CHAT_JUDGE_PRESETS_QUERY_KEY, queryFn: listChatJudgePresets, enabled: shows('presets') || wantsAllResources })
  const skillsQuery = useQuery({ queryKey: CHAT_SKILLS_QUERY_KEY, queryFn: listChatSkills, enabled: shows('presets') || wantsAllResources })
  const accountLorebooks = (ownLorebooksQuery.data ?? []).filter((book) => book.kind === 'account')

  // A connected chat opens the editors listed here (view); each editor registers what it may fill and save.
  const listed = {
    ...(lorebooksQuery.isSuccess && ownLorebooksQuery.isSuccess ? { lorebook: [...lorebooksQuery.data, ...accountLorebooks].map((book) => ({ id: book.id, name: book.name, kind: book.kind ?? 'global' })) } : {}),
    ...(generationPresetsQuery.isSuccess ? { generation_preset: generationPresetsQuery.data.map((preset) => ({ id: preset.id, name: preset.name, kind: preset.kind })) } : {}),
    ...(judgePresetsQuery.isSuccess ? { judge_preset: judgePresetsQuery.data.map((preset) => ({ id: preset.id, name: preset.name })) } : {}),
    ...(blocksQuery.isSuccess ? { block: blocksQuery.data.map((shared) => ({ id: shared.id, name: shared.name })) } : {}),
    ...(presetsQuery.isSuccess ? { tool_preset: presetsQuery.data.map((preset) => ({ id: preset.id, name: preset.name })) } : {}),
    ...(skillsQuery.isSuccess ? { skill: skillsQuery.data.map((skill) => ({ id: skill.id, name: skill.name })) } : {}),
  }
  useChatPageRegistration(active ? {
    kind: 'settings', title: t({ ko: '채팅 · 자원', en: 'Chat · Resources' }), resourceId: 'chat-resources', priority: 5, fields: [],
    data: { section: 'chat', view: 'resources', ...listed },
    actions: [pageAction('resource.open', t({ ko: '자원 편집기 열기', en: 'Open resource editor' }), t({ ko: '로어북(lorebook)·생성 프리셋(generation_preset)·판단 프리셋(judge_preset)·표시 블록(block)·도구 프리셋(tool_preset)·스킬(skill) 편집기를 열어. id를 빼면 새로 만들기, 있으면 data의 목록 id. 로어북의 lorebookKind는 global 또는 account야.', en: 'Open an editor for a lorebook, generation preset, judge preset, display block, tool preset or skill. Without id: a new one; with id: one from the lists in data. A lorebook’s lorebookKind is global or account.' }), pageObject({ kind: pageChoice(['lorebook', 'generation_preset', 'judge_preset', 'block', 'tool_preset', 'skill']), id: pageNumber(1, undefined, true), lorebookKind: pageChoice(['global', 'account']) }, ['kind']))],
    apply: () => {},
    applyAction: (id, args, assertCurrent) => {
      assertCurrent()
      if (id !== 'resource.open') throw new Error('자원 목록에 없는 작업이야.')
      const kind = String(args.kind) as keyof typeof listed
      const target = args.id === undefined ? null : Number(args.id)
      const find = <T extends { id: number }>(items: T[] | undefined) => {
        if (target === null) return null
        const item = (items ?? []).find((entry) => entry.id === target)
        if (!item) throw new Error('목록에 없는 자원이야.')
        return item
      }
      if (kind === 'lorebook') {
        const books: Array<ChatLorebook | OwnedChatLorebook> = [...(lorebooksQuery.data ?? []), ...accountLorebooks]
        const matching = args.lorebookKind ? books.filter((book) => (book.kind ?? 'global') === args.lorebookKind) : books
        navigate(links.lorebook(lorebookKey(find(matching) ?? (args.lorebookKind === 'account' ? 'new-account' : 'new'))))
      } else if (kind === 'generation_preset') setGenerationEditor({ preset: find(generationPresetsQuery.data) })
      else if (kind === 'judge_preset') setJudgeEditor({ preset: find(judgePresetsQuery.data) })
      else if (kind === 'block') setBlockEditor({ shared: find(blocksQuery.data) })
      else if (kind === 'skill') setSkillEditor({ skillId: find(skillsQuery.data)?.id ?? null })
      else setPresetEditor({ preset: find(presetsQuery.data) })
    },
  } : null, { preserveOnSearchChange: true })

  const onError = (error: unknown) => showSnackbar({ message: getErrorMessage(error, t({ ko: '저장하지 못했어.', en: 'Could not save.' })), tone: 'error' })
  const onDuplicateError = (error: unknown) => showSnackbar({ message: getErrorMessage(error, t({ ko: '복제하지 못했어.', en: 'Could not duplicate.' })), tone: 'error' })

  // A new book from a file (a book's own page updates it from a newer file).
  const lorebookImportMutation = useMutation({
    mutationFn: (file: File) => importChatLorebook(file),
    onSuccess: async (lorebook) => {
      await queryClient.invalidateQueries({ queryKey: CHAT_LOREBOOKS_QUERY_KEY })
      showSnackbar({ message: t({ ko: '{name} 가져왔어. 항목 {count}개.', en: 'Imported {name}: {count} entries.' }, { name: lorebook.name, count: lorebook.entries.length }), tone: 'info' })
    },
    onError,
  })

  const refreshBlocks = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: CHAT_BLOCKS_QUERY_KEY }),
    queryClient.invalidateQueries({ queryKey: CHAT_ADMIN_PROFILES_QUERY_KEY }),
  ])
  const blockImportMutation = useMutation({
    mutationFn: async (file: File) => importChatBlocks(await readChatBlockFile(file)),
    onSuccess: async (created) => {
      await refreshBlocks()
      showSnackbar({ message: t({ ko: '표시 블록 {count}개 가져왔어.', en: 'Imported {count} display blocks.' }, { count: created.length }), tone: 'info' })
    },
    onError: (error) => showSnackbar({ message: error instanceof SyntaxError ? t({ ko: 'JSON 파일을 읽지 못했어.', en: 'Could not read the JSON file.' }) : getErrorMessage(error, t({ ko: '가져오지 못했어.', en: 'Could not import.' })), tone: 'error' }),
  })
  /** A copy next to the original, to change the key or the design without touching the profiles that use it. */
  const blockDuplicateMutation = useMutation({
    mutationFn: (shared: ChatSharedBlock) => createChatBlock({ name: t({ ko: '{name} 복사', en: '{name} copy' }, { name: shared.name }), block: shared.block }),
    onSuccess: async (created) => {
      await refreshBlocks()
      setBlockEditor({ shared: created })
    },
    onError: onDuplicateError,
  })

  const refreshPresets = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: CHAT_TOOL_PRESETS_QUERY_KEY }),
    queryClient.invalidateQueries({ queryKey: CHAT_ADMIN_PROFILES_QUERY_KEY }),
  ])
  const presetImportMutation = useMutation({
    mutationFn: async (file: File) => importChatToolPresets(await readChatToolPresetFile(file)),
    onSuccess: async (created) => {
      await refreshPresets()
      showSnackbar({ message: t({ ko: '도구 프리셋 {count}개 가져왔어.', en: 'Imported {count} tool presets.' }, { count: created.length }), tone: 'info' })
    },
    onError: (error) => showSnackbar({ message: getErrorMessage(error, t({ ko: '도구 프리셋을 가져오지 못했어.', en: 'Could not import the tool presets.' })), tone: 'error' }),
  })
  const presetDuplicateMutation = useMutation({
    mutationFn: (preset: ChatToolPreset) => createChatToolPreset({ name: t({ ko: '{name} 복사', en: '{name} copy' }, { name: preset.name }), scopes: preset.scopes, toolAllowlist: preset.toolAllowlist }),
    onSuccess: async (created) => {
      await refreshPresets()
      setPresetEditor({ preset: created })
    },
    onError: onDuplicateError,
  })

  const refreshGenerationPresets = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: CHAT_GENERATION_PRESETS_QUERY_KEY }),
    queryClient.invalidateQueries({ queryKey: CHAT_ADMIN_PROFILES_QUERY_KEY }),
  ])
  const generationImportMutation = useMutation({
    mutationFn: async (file: File) => importChatGenerationPresets(await readChatGenerationPresetFile(file)),
    onSuccess: async (created) => {
      await refreshGenerationPresets()
      showSnackbar({ message: t({ ko: '생성 프리셋 {count}개 가져왔어.', en: 'Imported {count} generation presets.' }, { count: created.length }), tone: 'info' })
    },
    onError: (error) => showSnackbar({ message: getErrorMessage(error, t({ ko: '생성 프리셋을 가져오지 못했어.', en: 'Could not import the generation presets.' })), tone: 'error' }),
  })
  const generationDuplicateMutation = useMutation({
    mutationFn: (preset: ChatGenerationPreset) => createChatGenerationPreset({ name: t({ ko: '{name} 복사', en: '{name} copy' }, { name: preset.name }), instruction: preset.instruction, kind: preset.kind, nai: preset.nai, comfyui: preset.comfyui, codex: preset.codex, imageApi: preset.imageApi, graph: preset.graph }),
    onSuccess: async (created) => {
      await refreshGenerationPresets()
      setGenerationEditor({ preset: created })
    },
    onError: onDuplicateError,
  })

  const lorebooks = lorebooksQuery.data ?? []
  // The account's own books are folders under 로어북/; chat books are managed from each chat.
  const blocks = blocksQuery.data ?? []
  const presets = presetsQuery.data ?? []
  const generationPresets = generationPresetsQuery.data ?? []

  const toolPresetsLabel = t({ ko: '도구 프리셋', en: 'Tool presets' })
  const generationPresetsLabel = t({ ko: '생성 프리셋', en: 'Generation presets' })
  const blocksLabel = t({ ko: '표시 블록', en: 'Display blocks' })
  const lorebooksLabel = t({ ko: '로어북', en: 'Lorebooks' })
  // The account's own books may be denied (no chat permission); the shared list still gets a count.
  const lorebookCount = lorebooksQuery.isSuccess ? lorebooks.length + accountLorebooks.length : undefined

  const lorebookMenu = (lorebook: ChatLorebook): ActionMenuEntry[] => [
    { key: 'open', label: t({ ko: '열기', en: 'Open' }), icon: Pencil, onSelect: () => navigate(links.lorebook(lorebookKey(lorebook))) },
    { key: 'export', label: t({ ko: '내보내기', en: 'Export' }), icon: Download, onSelect: () => downloadChatLorebookFile(lorebook.name, lorebook.entries) },
    '-',
    { key: 'delete', label: t({ ko: '삭제', en: 'Delete' }), icon: Trash2, destructive: true, disabled: deleteMutation.isPending, onSelect: () => deleteMutation.mutate({ kind: 'lorebook', resource: lorebook }) },
  ]

  return (
    <div className="space-y-8">
      {shows('presets') ? <div className="scroll-mt-36 space-y-8" data-settings-group="presets" data-setting-id="chat.presets">
      <RowGroup
        headingClassName={KIND_CLASS.tool}
        heading={toolPresetsLabel}
        count={presetsQuery.isSuccess ? presets.length : undefined}
        actions={(
          <div className="flex items-center gap-1">
            <input ref={presetImportRef} type="file" accept=".json,application/json" className="hidden" aria-label={t({ ko: '도구 프리셋 파일', en: 'Tool preset file' })} onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) presetImportMutation.mutate(file)
            }} />
            <IconButton size="icon-sm" variant="ghost" disabled={presetImportMutation.isPending} onClick={() => presetImportRef.current?.click()} label={t({ ko: 'JSON에서 가져오기', en: 'Import from JSON' })}><FileUp /></IconButton>
            <Button size="compact" variant="ghost" onClick={() => setPresetEditor({ preset: null })} aria-label={t({ ko: '도구 프리셋 추가', en: 'Add tool preset' })}><Plus />{t({ ko: '추가', en: 'Add' })}</Button>
          </div>
        )}
      >
        {presetsQuery.isLoading ? <SettingsRowsSkeleton rows={1} /> : null}
        {presetsQuery.isSuccess && presets.length === 0 ? <SettingsEmptyRow>{t({ ko: '아직 도구 프리셋이 없어', en: 'No tool presets yet' })}</SettingsEmptyRow> : null}
        {presets.map((preset) => (
          <ResourceRow
            key={preset.id}
            leading={<Wrench className={KIND_CLASS.tool} />}
            name={preset.name}
            aside={preset.toolAllowlist === null
              ? <ResourceAside icon={Wrench} value={t({ ko: '전체', en: 'All' })} tip={t({ ko: '모든 도구', en: 'Every tool' })} />
              : <ResourceAside icon={Wrench} value={preset.toolAllowlist.length} tip={t({ ko: '도구 {count}', en: '{count} tools' }, { count: preset.toolAllowlist.length })} />}
            onOpen={() => setPresetEditor({ preset })}
            menu={[
              { key: 'open', label: t({ ko: '열기', en: 'Open' }), icon: Pencil, onSelect: () => setPresetEditor({ preset }) },
              { key: 'duplicate', label: t({ ko: '복제', en: 'Duplicate' }), icon: Copy, disabled: presetDuplicateMutation.isPending, onSelect: () => presetDuplicateMutation.mutate(preset) },
              { key: 'export', label: t({ ko: 'JSON으로 내보내기', en: 'Export as JSON' }), icon: Download, disabled: !preset.name.trim(), onSelect: () => downloadChatToolPresetFile(preset) },
              '-',
              { key: 'delete', label: t({ ko: '삭제', en: 'Delete' }), icon: Trash2, destructive: true, disabled: deleteMutation.isPending, onSelect: () => deleteMutation.mutate({ kind: 'tool', resource: preset }) },
            ]}
          />
        ))}
        {presetsQuery.isError ? <p className="py-3 text-sm text-destructive">{getErrorMessage(presetsQuery.error, t({ ko: '도구 프리셋을 불러오지 못했어.', en: 'Could not load tool presets.' }))}</p> : null}
      </RowGroup>

      <RowGroup
        headingClassName={KIND_CLASS.generation}
        heading={generationPresetsLabel}
        count={generationPresetsQuery.isSuccess ? generationPresets.length : undefined}
        actions={(
          <div className="flex items-center gap-1">
            <input ref={generationImportRef} type="file" accept=".json,application/json" className="hidden" aria-label={t({ ko: '생성 프리셋 파일', en: 'Generation preset file' })} onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) generationImportMutation.mutate(file)
            }} />
            <IconButton size="icon-sm" variant="ghost" disabled={generationImportMutation.isPending} onClick={() => generationImportRef.current?.click()} label={t({ ko: 'JSON에서 가져오기', en: 'Import from JSON' })}><FileUp /></IconButton>
            <Button size="compact" variant="ghost" onClick={() => setGenerationEditor({ preset: null })} aria-label={t({ ko: '생성 프리셋 추가', en: 'Add generation preset' })}><Plus />{t({ ko: '추가', en: 'Add' })}</Button>
          </div>
        )}
      >
        {generationPresetsQuery.isLoading ? <SettingsRowsSkeleton rows={1} /> : null}
        {generationPresetsQuery.isSuccess && generationPresets.length === 0 ? <SettingsEmptyRow>{t({ ko: '아직 생성 프리셋이 없어', en: 'No generation presets yet' })}</SettingsEmptyRow> : null}
        {generationPresets.map((preset) => (
          <ResourceRow
            key={preset.id}
            leading={<ImagePlus className={KIND_CLASS.generation} />}
            name={preset.name}
            extra={(
              <>
                <Tip content={[CHAT_GENERATION_PRESET_KIND_SHORT[preset.kind], preset.kind === 'nai' ? preset.nai?.model : preset.kind === 'codex' ? preset.codex?.model : preset.kind === 'image_api' && preset.imageApi ? `${IMAGE_API_PROVIDER_LABELS[preset.imageApi.provider]} · ${preset.imageApi.model || 'default'}` : null].filter(Boolean).join(' · ')}><span className="inline-flex"><Chip size="sm" tone="muted"><ProviderIcon provider={preset.kind} label={CHAT_GENERATION_PRESET_KIND_SHORT[preset.kind]} className="size-3.5" /></Chip></span></Tip>
                {preset.problem ? <Tip content={preset.problem}><span className="inline-flex"><Chip size="sm" tone="warning">{t({ ko: '확인 필요', en: 'Needs attention' })}</Chip></span></Tip> : null}
                <NotLinked profiles={preset.profiles} />
              </>
            )}
            aside={preset.profiles.length > 0 ? <ResourceRowStat icon={Link2} tip={preset.profiles.map((profile) => profile.name).join(', ')}>{preset.profiles.length}</ResourceRowStat> : null}
            onOpen={() => setGenerationEditor({ preset })}
            menu={[
              { key: 'open', label: t({ ko: '열기', en: 'Open' }), icon: Pencil, onSelect: () => setGenerationEditor({ preset }) },
              { key: 'duplicate', label: t({ ko: '복제', en: 'Duplicate' }), icon: Copy, disabled: generationDuplicateMutation.isPending, onSelect: () => generationDuplicateMutation.mutate(preset) },
              { key: 'export', label: t({ ko: 'JSON으로 내보내기', en: 'Export as JSON' }), icon: Download, disabled: !preset.name.trim(), onSelect: () => downloadChatGenerationPresetFile(preset) },
              '-',
              { key: 'delete', label: t({ ko: '삭제', en: 'Delete' }), icon: Trash2, destructive: true, disabled: deleteMutation.isPending, onSelect: () => deleteMutation.mutate({ kind: 'generation', resource: preset }) },
            ]}
          />
        ))}
        {generationPresetsQuery.isError ? <p className="py-3 text-sm text-destructive">{getErrorMessage(generationPresetsQuery.error, t({ ko: '생성 프리셋을 불러오지 못했어.', en: 'Could not load generation presets.' }))}</p> : null}
      </RowGroup>

      <ChatSkillResourceGroup query={skillsQuery} onOpen={setSkillEditor} />

      </div> : null}
      <ChatJudgePresetGroup editor={judgeEditor} setEditor={setJudgeEditor} visible={shows('presets')} />

      {shows('blocks') ? <div data-settings-group="blocks" data-setting-id="chat.blocks" className="scroll-mt-36">
      <RowGroup
        headingClassName={KIND_CLASS.block}
        heading={blocksLabel}
        count={blocksQuery.isSuccess ? blocks.length : undefined}
        actions={(
          <div className="flex items-center gap-1">
            <input ref={blockImportRef} type="file" accept=".json,application/json" className="hidden" aria-label={t({ ko: '표시 블록 파일', en: 'Display block file' })} onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) blockImportMutation.mutate(file)
            }} />
            <IconButton size="icon-sm" variant="ghost" disabled={blockImportMutation.isPending} onClick={() => blockImportRef.current?.click()} label={t({ ko: 'JSON에서 가져오기', en: 'Import from JSON' })}><FileUp /></IconButton>
            <Button size="compact" variant="ghost" onClick={() => setBlockEditor({ shared: null })} aria-label={t({ ko: '표시 블록 추가', en: 'Add display block' })}><Plus />{t({ ko: '추가', en: 'Add' })}</Button>
          </div>
        )}
      >
        {blocksQuery.isLoading ? <SettingsRowsSkeleton rows={1} /> : null}
        {blocksQuery.isSuccess && blocks.length === 0 ? <SettingsEmptyRow>{t({ ko: '아직 표시 블록이 없어', en: 'No display blocks yet' })}</SettingsEmptyRow> : null}
        {blocks.map((shared) => (
          <ResourceRow
            key={shared.id}
            leading={<LayoutTemplate className={KIND_CLASS.block} />}
            name={shared.name}
            extra={(
              <>
                <span className="truncate font-mono text-xs text-muted-foreground">{shared.block.key}</span>
                <NotLinked profiles={shared.profiles} />
              </>
            )}
            aside={<ResourceAside icon={Rows3} value={shared.block.fields.length} tip={t({ ko: '필드 {count}', en: '{count} fields' }, { count: shared.block.fields.length })} profiles={shared.profiles} />}
            onOpen={() => setBlockEditor({ shared })}
            menu={[
              { key: 'open', label: t({ ko: '열기', en: 'Open' }), icon: Pencil, onSelect: () => setBlockEditor({ shared }) },
              { key: 'duplicate', label: t({ ko: '복제', en: 'Duplicate' }), icon: Copy, disabled: blockDuplicateMutation.isPending, onSelect: () => blockDuplicateMutation.mutate(shared) },
              { key: 'export', label: t({ ko: 'JSON으로 내보내기', en: 'Export as JSON' }), icon: Download, disabled: !BLOCK_KEY_PATTERN.test(shared.block.key), onSelect: () => downloadChatBlockFile(shared.name.trim() || shared.block.key, shared.block) },
              '-',
              { key: 'delete', label: t({ ko: '삭제', en: 'Delete' }), icon: Trash2, destructive: true, disabled: deleteMutation.isPending, onSelect: () => deleteMutation.mutate({ kind: 'block', resource: shared }) },
            ]}
          />
        ))}
        {blocksQuery.isError ? <p className="py-3 text-sm text-destructive">{getErrorMessage(blocksQuery.error, t({ ko: '표시 블록을 불러오지 못했어.', en: 'Could not load display blocks.' }))}</p> : null}
      </RowGroup>

      </div> : null}
      {shows('lorebooks') ? <div data-settings-group="lorebooks" data-setting-id="chat.lorebooks" className="scroll-mt-36">
      <RowGroup
        headingClassName={KIND_CLASS.lorebook}
        heading={lorebooksLabel}
        count={lorebookCount}
        actions={(
          <div className="flex items-center gap-1">
            <input ref={lorebookImportRef} type="file" accept=".json,.lorebook,.png,application/json,image/png" className="hidden" aria-label={t({ ko: '로어북 파일', en: 'Lorebook file' })} onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) lorebookImportMutation.mutate(file)
            }} />
            <IconButton size="icon-sm" variant="ghost" disabled={lorebookImportMutation.isPending} onClick={() => lorebookImportRef.current?.click()} label={t({ ko: '로어북 가져오기', en: 'Import lorebook' })}><FileUp /></IconButton>
            <IconButton size="icon-sm" variant="ghost" onClick={() => navigate(links.lorebook(lorebookKey('new-account')))} label={t({ ko: '계정 로어북 추가', en: 'Add account lorebook' })}><BookUser /></IconButton>
            <Button size="compact" variant="ghost" onClick={() => navigate(links.lorebook(lorebookKey('new')))} aria-label={t({ ko: '로어북 추가', en: 'Add lorebook' })}><Plus />{t({ ko: '추가', en: 'Add' })}</Button>
          </div>
        )}
      >
        {lorebooksQuery.isLoading ? <SettingsRowsSkeleton rows={1} /> : null}
        {lorebooksQuery.isSuccess && lorebooks.length === 0 && accountLorebooks.length === 0 ? <SettingsEmptyRow>{t({ ko: '아직 로어북이 없어', en: 'No lorebooks yet' })}</SettingsEmptyRow> : null}
        {lorebooks.map((lorebook) => (
          <ResourceRow
            key={lorebook.id}
            leading={<BookOpen className={KIND_CLASS.lorebook} />}
            name={lorebook.name}
            extra={(
              <>
                <Chip size="sm" tone="muted">{t({ ko: '글로벌', en: 'Global' })}</Chip>
                <NotLinked profiles={lorebook.profiles} />
              </>
            )}
            aside={<ResourceAside icon={List} value={lorebook.entries.length} tip={t({ ko: '항목 {count}', en: '{count} entries' }, { count: lorebook.entries.length })} profiles={lorebook.profiles} />}
            onOpen={() => navigate(links.lorebook(lorebookKey(lorebook)))}
            menu={lorebookMenu(lorebook)}
          />
        ))}
        {accountLorebooks.map((lorebook) => (
          <ResourceRow
            key={lorebook.id}
            leading={<BookUser className={KIND_CLASS.lorebook} />}
            name={lorebook.name}
            extra={(
              <>
                <Chip size="sm" tone="muted">{t({ ko: '계정', en: 'Account' })}</Chip>
                <NotLinked profiles={lorebook.profiles} />
              </>
            )}
            aside={<ResourceAside icon={List} value={lorebook.entries.length} tip={t({ ko: '항목 {count}', en: '{count} entries' }, { count: lorebook.entries.length })} profiles={lorebook.profiles} />}
            onOpen={() => navigate(links.lorebook(lorebookKey(lorebook)))}
            menu={lorebookMenu(lorebook)}
          />
        ))}
        {lorebooksQuery.isError ? <p className="py-3 text-sm text-destructive">{getErrorMessage(lorebooksQuery.error, t({ ko: '로어북을 불러오지 못했어.', en: 'Could not load lorebooks.' }))}</p> : null}
      </RowGroup>

      </div> : null}

      <ChatBlockEditorModal
        open={blockEditor !== null}
        shared={blockEditor?.shared ?? null}
        onClose={() => setBlockEditor(null)}
        onDuplicate={(shared) => blockDuplicateMutation.mutate(shared)}
        duplicating={blockDuplicateMutation.isPending}
      />
      <ChatToolPresetEditorModal
        open={presetEditor !== null}
        preset={presetEditor?.preset ?? null}
        onClose={() => setPresetEditor(null)}
        onDuplicate={(preset) => presetDuplicateMutation.mutate(preset)}
        duplicating={presetDuplicateMutation.isPending}
      />
      <ChatSkillEditorModal
        open={skillEditor !== null}
        skillId={skillEditor?.skillId ?? null}
        initial={skillEditor?.initial}
        imported={skillEditor?.imported}
        onClose={() => setSkillEditor(null)}
      />
      <ChatGenerationPresetEditorModal
        open={generationEditor !== null}
        preset={generationEditor?.preset ?? null}
        onClose={() => setGenerationEditor(null)}
        onDuplicate={(preset) => generationDuplicateMutation.mutate(preset)}
        duplicating={generationDuplicateMutation.isPending}
      />
    </div>
  )
}
