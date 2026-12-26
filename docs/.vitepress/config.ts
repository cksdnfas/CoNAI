import { defineConfig } from 'vitepress'

const repo = process.env.GITHUB_REPOSITORY || 'cksdnfas/CoNAI'
const repoName = repo.split('/')[1]
const base = process.env.GITHUB_ACTIONS ? `/${repoName}/` : '/'
const github = `https://github.com/${repo}`
const source = `${github}/blob/${process.env.GITHUB_SHA || 'alphatest'}/`
// VitePress decomposes Hangul in generated heading IDs.
const pcGuide = '/GUIDE/PLUGINS#에이전트-pc'.normalize('NFD')

export default defineConfig({
  lang: 'ko-KR',
  title: 'CoNAI Docs',
  description: 'CoNAI 설치와 업데이트, 미디어 관리, AI 생성·채팅, 에이전트 PC와 작업 자동화 가이드',
  base,
  lastUpdated: true,
  cleanUrls: true,
  // Local implementation plans are not part of the public documentation, even in local builds.
  srcExclude: ['Work_Plan/**', 'DEV/**'],
  markdown: {
    config(md) {
      const normalize = md.normalizeLink
      md.normalizeLink = url => {
        if (/^RELEASE_(?:2\.1\.0a|3\.0\.[01])\.md$/.test(url)) {
          return `${github}/blob/26.3.26/docs/RELEASE-MD/${url}`
        }
        const link = url.replace(/^\.\.\/\.\.\//, source).replace(/^\.\.\/DEV\//, `${source}docs/DEV/`)
        return normalize(link.includes('://') ? link : link.replace(/#.*$/, hash => hash.normalize('NFD')))
      }
    },
  },
  themeConfig: {
    nav: [
      { text: '가이드', link: '/GUIDE/' },
      { text: '에이전트 PC', link: pcGuide },
      { text: '릴리즈 노트', link: '/RELEASE-MD/' },
    ],
    sidebar: [
      {
        text: '기능 맵',
        items: [
          { text: '기능 맵 보기', link: '/' },
        ],
      },
      {
        text: '가이드',
        items: [
          { text: '전체 가이드 보기', link: '/GUIDE/' },
          { text: '처음 시작하기', link: '/GUIDE/START_HERE' },
          { text: '설치와 실행', link: '/GUIDE/INSTALLATION' },
          { text: 'Docker로 실행', link: '/GUIDE/DOCKER' },
          { text: '에이전트 PC 설치', link: '/GUIDE/DOCKER#실행'.normalize('NFD') },
          { text: '초기 설정', link: '/GUIDE/INITIAL_SETUP' },
          { text: '데이터 경로와 백업', link: '/GUIDE/DATA_PATHS_AND_BACKUP' },
          { text: '감시 폴더와 백업 소스', link: '/GUIDE/WATCHED_FOLDERS' },
          { text: '홈/이미지 보기', link: '/GUIDE/MEDIA_LIBRARY_BASICS' },
          { text: '업로드와 메타데이터 추출', link: '/GUIDE/UPLOAD_AND_METADATA_EXTRACT' },
          { text: '이미지 상세와 유사도 검사', link: '/GUIDE/IMAGE_DETAIL_AND_SIMILARITY' },
          { text: '이미지 메타데이터 편집', link: '/GUIDE/EDIT_IMAGE_METADATA' },
          { text: '그룹 관리', link: '/GUIDE/GROUPS_GUIDE' },
          { text: '프롬프트 관리', link: '/GUIDE/PROMPTS_GUIDE' },
          { text: '캐릭터 라이브러리', link: '/GUIDE/CHARACTER_LIBRARY' },
          { text: '이미지 생성 개요', link: '/GUIDE/GENERATION_OVERVIEW' },
          { text: 'NAI 생성', link: '/GUIDE/NAI_GENERATION' },
          { text: 'Codex 생성', link: '/GUIDE/CODEX_GENERATION' },
          { text: '채팅', link: '/GUIDE/CHAT' },
          { text: 'ComfyUI 생성', link: '/GUIDE/COMFYUI_GENERATION' },
          { text: '워크플로우 편집', link: '/GUIDE/WORKFLOW_EDITOR' },
          { text: '스프라이트와 원본 정규화', link: '/GUIDE/SPRITE' },
          { text: '파일함', link: '/GUIDE/FILES' },
          { text: '오디오', link: '/GUIDE/AUDIO' },
          { text: '플러그인 관리', link: '/GUIDE/PLUGINS' },
          { text: '에이전트 PC 연결과 사용', link: pcGuide },
          { text: '플러그인 제작', link: '/GUIDE/PLUGIN_DEVELOPMENT' },
          { text: '게시판', link: '/GUIDE/POSTS' },
          { text: '설정 전체 지도', link: '/GUIDE/SETTINGS_OVERVIEW' },
          { text: '보안과 권한', link: '/GUIDE/SECURITY_AND_PERMISSIONS' },
          { text: 'MCP 가이드', link: '/GUIDE/MCP_GUIDE' },
          { text: '문제 해결', link: '/GUIDE/TROUBLESHOOTING' },
        ],
      },
      {
        text: '릴리즈 노트',
        items: [
          { text: '26.12.26 변경 사항', link: '/RELEASE-MD/RELEASE_26.12.26' },
          { text: '전체 릴리즈 보기', link: '/RELEASE-MD/' },
        ],
      },
    ],
    socialLinks: [{ icon: 'github', link: github }],
    search: {
      provider: 'local',
    },
    outline: false,
  },
})
