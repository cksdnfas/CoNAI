import { useSearchParams } from 'react-router-dom'
import { useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { pageAction, pageChoice, pageFreeText, pageNumber, pageObject, pageText } from '@/features/codex-chat/page-action-helpers'
import { useI18n } from '@/i18n'
import { createAudioComment, getAudioCandidate, setAudioReview, type AudioFolder, type AudioReview } from '@/lib/api-audio'
import { adoptAudioTake, type AudioBoardProject } from '@/lib/api-audio-board'
import type { AudioBoardView } from './audio-board-toolbar'
import type { AudioDateRange } from './audio-dates'
import { audioPlayer } from './audio-player'
import { boardItems, type AudioBoardActions, type AudioBoardCursor, type useAudioBoard, type useAudioFeed } from './use-audio-board'
import { useAudioTakes } from './use-audio-work'

const ROWS = 40
const chatChoice = (ids: string[]) => ids.length <= 20 ? pageChoice(ids) : pageText(64)

/** The review board as the page assistant sees it: the listed rows and comments, the open task's takes. */
export function useAudioBoardPage({ view, setView, cursor, setCursor, project, projects, setProject, folders, board, pending, completed, canEdit, actions }: {
  view: AudioBoardView
  setView: (change: Partial<AudioBoardView>) => void
  cursor: AudioBoardCursor
  setCursor: (next: AudioBoardCursor) => void
  project: AudioBoardProject | undefined
  projects: AudioBoardProject[]
  setProject: (id: string | null) => void
  folders: AudioFolder[]
  board: ReturnType<typeof useAudioBoard>
  pending: ReturnType<typeof useAudioFeed>
  completed: ReturnType<typeof useAudioFeed>
  canEdit: boolean
  actions: AudioBoardActions
}) {
  const { t } = useI18n()
  const [, setParams] = useSearchParams()
  const inComments = view.segment === 'comments'
  const rows = inComments ? [] : boardItems(board.data).slice(0, ROWS)
  const comments = inComments ? [pending, completed].flatMap((feed) => feed.data?.pages.flatMap((page) => page.items) ?? []).slice(0, ROWS) : []
  const openId = cursor.open?.groupId ?? null
  const openTakes = (useAudioTakes(openId).data?.pages.flatMap((page) => page.items) ?? []).slice(0, ROWS)
  const takes: Array<{ id: string; groupId: string } | { id: string; groupId: string; review: AudioReview; revision: string }> = [
    ...rows.map((row) => ({ ...row.take, groupId: row.group_id })),
    ...comments.flatMap((comment) => comment.candidate ? [{ id: comment.candidate.id, groupId: comment.group_id }] : []),
    ...openTakes.map((take) => ({ ...take, groupId: take.group_id })),
  ]
  const takeIds = [...new Set(takes.map((take) => take.id))]
  const groupIds = [...new Set([...rows.map((row) => row.group_id), ...comments.map((comment) => comment.group_id), ...(openId ? [openId] : [])])]
  const takeChoice = chatChoice(takeIds)
  const groupChoice = chatChoice(groupIds)
  const listedProjects = projects.slice(0, 50)

  useChatPageRegistration({
    kind: 'audio',
    title: t({ ko: '오디오 검수', en: 'Audio review' }),
    resourceId: openId,
    fields: [],
    data: {
      screen: 'review',
      project: project ? { id: project.id, name: project.name } : null,
      projects: listedProjects.map((entry) => ({ id: entry.id, name: entry.name, unconfirmed: entry.unconfirmed, pendingComments: entry.pending_comments })),
      ...(folders.length ? { folders: folders.slice(0, 60).map((entry) => ({ id: entry.id, name: entry.name })) } : {}),
      filter: { list: view.segment, dateBasis: view.basis, range: view.range, from: view.from, to: view.to, folderId: view.folderId, search: pageFreeText(view.search) },
      counts: board.data?.pages[0]?.counts ? { ...board.data.pages[0].counts } : null,
      openGroupId: openId,
      rows: rows.map((row) => ({
        groupId: row.group_id, name: row.group_name, project: row.project_name, folder: row.folder_name, candidateId: row.take.id, review: row.take.review,
        unconfirmed: row.unconfirmed, takes: row.take_count, pendingComments: row.pending_comment_count, duration: row.take.duration, reason: pageFreeText(row.take.review_reason),
      })),
      ...(openTakes.length ? { takes: openTakes.map((take) => ({ id: take.id, name: take.name, review: take.review, duration: take.file.duration, reason: pageFreeText(take.review_reason) })) } : {}),
      ...(comments.length ? { comments: comments.map((comment) => ({
        id: comment.id, groupId: comment.group_id, group: comment.group_name, text: pageFreeText(comment.text), status: comment.status,
        candidateId: comment.candidate_id, positionSeconds: comment.position_seconds, completionNote: pageFreeText(comment.completion_note),
      })) } : {}),
    },
    actions: [
      pageAction('audio.workspace', t({ ko: '오디오 화면 전환', en: 'Switch audio view' }), t({ ko: '작업 목록, 검수 보드, 생성 기록, 연결 폴더로 이동해.', en: 'Open tasks, the review board, order history or connected folders.' }), pageObject({ screen: pageChoice(['work', 'review', 'history', 'library']) }, ['screen'])),
      ...(listedProjects.length ? [pageAction('audio.project', t({ ko: '프로젝트 바꾸기', en: 'Switch project' }), t({ ko: '보드를 한 프로젝트(data.projects)로 좁혀. 빈 값이면 전체.', en: 'Narrow the board to one project (data.projects); empty shows all.' }), pageObject({ projectId: pageChoice(['', ...listedProjects.map((entry) => entry.id)]) }, ['projectId']))] : []),
      pageAction('audio.filter', t({ ko: '검수 목록 바꾸기', en: 'Filter the board' }), t({ ko: '미확인·전체·코멘트 목록, 날짜 기준과 기간, 그룹으로 좁혀. from·to(YYYY-MM-DD)를 주면 직접 선택. 생략한 값은 그대로 둬.', en: 'Choose the unconfirmed, all or comments list, the date basis and period, and the group. from/to (YYYY-MM-DD) pick a custom period. Omitted values stay.' }), pageObject({
        list: pageChoice(['unconfirmed', 'all', 'comments']), dateBasis: pageChoice(['created', 'adopted']), range: pageChoice(['today', 'week', 'month', 'all']), from: pageText(10), to: pageText(10),
        ...(folders.length ? { folderId: pageText(64) } : {}),
      })),
      pageAction('audio.search', t({ ko: '검수 목록 검색', en: 'Search the board' }), t({ ko: '작업명과 코멘트로 찾아. 빈 text면 검색을 지워.', en: 'Search task names and comments; empty text clears it.' }), pageObject({ text: pageText(200) }, ['text'])),
      ...(groupIds.length ? [
        pageAction('audio.queue_take', t({ ko: '행 펼치기', en: 'Expand a row' }), t({ ko: '목록의 작업을 펼쳐서 후보(data.takes)와 코멘트를 보여줘.', en: 'Expand a listed task to show its takes (data.takes) and comments.' }), pageObject({ groupId: groupChoice }, ['groupId'])),
        pageAction('audio.open', t({ ko: '오디오 작업 열기', en: 'Open audio task' }), t({ ko: '목록의 작업을 작업 화면에서 열어.', en: 'Open a listed task on the task screen.' }), pageObject({ groupId: groupChoice }, ['groupId'])),
      ] : []),
      ...(takeIds.length ? [pageAction('audio.listen', t({ ko: '후보 듣기', en: 'Listen to take' }), t({ ko: '목록이나 펼친 작업의 후보를 들려줘. seconds부터 시작할 수 있어.', en: 'Play a listed take, optionally from seconds.' }), pageObject({ candidateId: takeChoice, seconds: pageNumber(0) }, ['candidateId']))] : []),
      ...(takeIds.length && canEdit ? [pageAction('audio.review_candidate', t({ ko: '후보 검수', en: 'Review take' }), t({ ko: '후보를 채택(selected)·보류(rejected)·미검수(pending)로 정해. 채택하면 그 작업의 다른 채택은 보류로 바뀌고, 사람이 확인할 때까지 미확인으로 남아. reason은 사용자에게 보이는 짧은 이유.', en: 'Mark a take adopted (selected), rejected or pending. Adopting it rejects the task\'s other adopted takes, and it stays unconfirmed until a person confirms it. reason is a short why shown to the user.' }), pageObject({ candidateId: takeChoice, review: pageChoice(['selected', 'rejected', 'pending']), reason: pageText(500) }, ['candidateId', 'review']), 'save')] : []),
      ...(groupIds.length && canEdit ? [pageAction('audio.comment', t({ ko: '코멘트 남기기', en: 'Add comment' }), t({ ko: '목록의 작업에 코멘트를 남겨. 후보와 위치(초)를 함께 줄 수 있어.', en: 'Comment on a listed task, optionally on one take at a position in seconds.' }), pageObject({ groupId: groupChoice, text: pageText(4000), candidateId: takeChoice, positionSeconds: pageNumber(0) }, ['groupId', 'text']), 'save')] : []),
    ],
    apply: () => {},
    applyAction: async (id, args, assertCurrent) => {
      assertCurrent()
      const groupId = String(args.groupId ?? '')
      if (args.groupId !== undefined && !groupIds.includes(groupId)) throw new Error('목록에 없는 작업이야.')
      const take = takes.find((entry) => entry.id === args.candidateId)
      if (args.candidateId !== undefined && !take) throw new Error('목록에 없는 후보야.')
      if (id === 'audio.workspace') { setParams(new URLSearchParams({ view: String(args.screen) })); return }
      if (id === 'audio.project') { setProject(String(args.projectId) || null); return }
      if (id === 'audio.search') { setView({ search: String(args.text ?? '').trim() }); return }
      if (id === 'audio.filter') {
        const days = [args.from, args.to].filter(Boolean).map(String)
        if (days.some((day) => !/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day)))) throw new Error('날짜는 YYYY-MM-DD야.')
        if (args.folderId && !folders.some((entry) => entry.id === args.folderId)) throw new Error('이 프로젝트의 그룹이 아니야.')
        setView({
          ...(args.list ? { segment: String(args.list) as AudioBoardView['segment'] } : {}),
          ...(args.dateBasis ? { basis: String(args.dateBasis) as AudioBoardView['basis'] } : {}),
          ...(days.length ? { range: 'custom', from: String(args.from ?? ''), to: String(args.to ?? '') } : args.range ? { range: String(args.range) as AudioDateRange, from: '', to: '' } : {}),
          ...(args.folderId !== undefined ? { folderId: String(args.folderId) } : {}),
        })
        return
      }
      if (id === 'audio.open') { setParams(new URLSearchParams({ group: groupId })); return }
      if (id === 'audio.queue_take') {
        const key = inComments ? comments.find((comment) => comment.group_id === groupId)?.id ?? groupId : groupId
        setCursor({ active: key, open: { key, groupId, item: rows.find((row) => row.group_id === groupId) ?? null } })
        return
      }
      if (id === 'audio.comment') {
        if (args.positionSeconds !== undefined && !take) throw new Error('위치는 후보와 함께 줘.')
        if (take && take.groupId !== groupId) throw new Error('이 작업의 후보가 아니야.')
        await createAudioComment(groupId, {
          text: String(args.text), source: 'assistant',
          ...(take ? { candidate_id: take.id } : {}), ...(args.positionSeconds !== undefined ? { position_seconds: Number(args.positionSeconds) } : {}),
        })
        actions.refresh()
        return
      }
      if (!take) throw new Error('목록에 없는 후보야.')
      if (id === 'audio.listen') { audioPlayer.play(take.id, { start: Number(args.seconds ?? 0) }); return }
      if (id === 'audio.review_candidate') {
        const review = String(args.review) as AudioReview
        const reason = typeof args.reason === 'string' ? { reason: args.reason } : {}
        // The comment list names takes without their review state.
        const state = 'revision' in take ? take : await getAudioCandidate(take.id)
        assertCurrent()
        try {
          if (review === 'selected') {
            const { candidate } = await adoptAudioTake(take.groupId, { candidate_id: take.id, revision: state.revision }, 'assistant')
            // Adopting takes no reason; reviewing the now adopted take again only adds it.
            if (args.reason) await setAudioReview(candidate.id, { review, expected_review: candidate.review, source: 'assistant', ...reason })
          } else await setAudioReview(take.id, { review, expected_review: state.review, source: 'assistant', ...reason })
        } finally { actions.refresh() }
        return
      }
      throw new Error('검수 보드에 없는 작업이야.')
    },
  }, { preserveOnSearchChange: true })
}
