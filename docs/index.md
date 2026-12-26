# CoNAI 기능 맵

CoNAI는 이미지·영상·오디오를 관리하고 AI로 콘텐츠를 만드는 자체 호스팅 앱입니다. 채팅에서 현재 화면의 작업을 요청하거나, 게시글과 파일을 지식으로 연결하고, 반복할 일을 루틴으로 예약할 수 있습니다.

**26.12.26** · [변경 사항](./RELEASE-MD/RELEASE_26.12.26.md) · [업데이트 전 백업](./RELEASE-MD/RELEASE_26.12.26.md#업그레이드-전-확인) · [최신 공개 버전 다운로드](https://github.com/cksdnfas/CoNAI/releases/latest)

| 하고 싶은 일 | 시작할 곳 |
| --- | --- |
| 내 환경에서 실행하기 | [Windows와 Node.js](./GUIDE/INSTALLATION.md) · [Docker](./GUIDE/DOCKER.md) · [초기 설정](./GUIDE/INITIAL_SETUP.md) |
| 에이전트에게 별도 PC 맡기기 | [PC 컨테이너 설치](./GUIDE/DOCKER.md#실행) · [공식 플러그인 연결과 사용](./GUIDE/PLUGINS.md#에이전트-pc) |
| 미디어 관리와 생성 | [갤러리](./GUIDE/MEDIA_LIBRARY_BASICS.md) · [파일함](./GUIDE/FILES.md) · [오디오](./GUIDE/AUDIO.md) · [이미지 생성](./GUIDE/GENERATION_OVERVIEW.md) |
| 작업 자동화 | [채팅과 루틴](./GUIDE/CHAT.md) · [워크플로우](./GUIDE/WORKFLOW_EDITOR.md) · [MCP](./GUIDE/MCP_GUIDE.md) |

[전체 사용자 가이드](./GUIDE/) · [버전별 릴리즈 노트](./RELEASE-MD/)

<div class="feature-sections">
  <section class="feature-section">
    <div id="assistant" class="section-anchor"></div>
    <h2>채팅과 어시스턴트</h2>
    <p class="section-note">대화, 페이지 연결, 자동화</p>
    <ul class="feature-list dense">
      <li>Codex·Claude Code·API LLM 채팅</li>
      <li>페이지 어시스턴트로 화면 조회·입력·실행</li>
      <li>입력 카드와 답변 안 표시 카드</li>
      <li>모듈 그래프·이미지 API 생성 프리셋</li>
      <li>게시글·로어북 지식 참조</li>
      <li>전용 채팅 프로필과 예약 루틴</li>
      <li>MCP 도구로 외부 에이전트 연동</li>
    </ul>
  </section>

  <section class="feature-section">
    <div id="library-search" class="section-anchor"></div>
    <h2>라이브러리 탐색과 검색</h2>
    <p class="section-note">찾기, 비교, 확인</p>
    <ul class="feature-list dense">
      <li>전체 이미지·영상 라이브러리 탐색</li>
      <li>프롬프트 · 모델 · 평가 탭 검색</li>
      <li>단부루 사전 한국어 이름·설명 검색</li>
      <li>태그와 메타데이터 기반 필터링</li>
      <li>이미지 상세 정보 확인</li>
      <li>생성 기록과 연결 정보 확인</li>
    </ul>
  </section>

  <section class="feature-section">
    <div id="collections" class="section-anchor"></div>
    <h2>컬렉션 정리</h2>
    <p class="section-note">그룹, 분류, 재사용</p>
    <ul class="feature-list dense">
      <li>커스텀 그룹으로 이미지 묶기</li>
      <li>폴더 구조 기반 자동 그룹 정리</li>
      <li>프롬프트 그룹 저장과 재사용</li>
      <li>캐릭터·그림 스타일·RefMod 관리</li>
      <li>그룹 단위 탐색과 다운로드</li>
    </ul>
  </section>

  <section class="feature-section">
    <div id="analysis" class="section-anchor"></div>
    <h2>이미지 분석과 자동 분류</h2>
    <p class="section-note">태깅, 추출, 추정</p>
    <ul class="feature-list dense">
      <li>이미지 메타데이터 추출</li>
      <li>Haruka Base·WD v3·PixAI 자동 태깅</li>
      <li>프롬프트와 생성 설정값 정리</li>
      <li>작가·스타일 추정 지원</li>
      <li>분석 결과를 라이브러리 검색에 반영</li>
    </ul>
  </section>

  <section class="feature-section">
    <div id="generation" class="section-anchor"></div>
    <h2>AI 생성과 워크플로우</h2>
    <p class="section-note">생성, 이력, 실행</p>
    <ul class="feature-list dense">
      <li>NAI · Codex · API · ComfyUI를 한 생성 탭에서</li>
      <li>이미지 API: OpenAI·Gemini 나노바나나</li>
      <li>NAI V5 정밀 참조, SnapRef 참조 그리드</li>
      <li>생성 로그 탭과 실패 단계 기록</li>
      <li>모듈 그래프 워크플로 실행과 공용 페이지</li>
      <li>와일드카드 조합과 예약 큐 관리</li>
    </ul>
  </section>

  <section class="feature-section">
    <div id="files-audio" class="section-anchor"></div>
    <h2>파일함과 오디오</h2>
    <p class="section-note">보관, 재생, 복원</p>
    <ul class="feature-list dense">
      <li>공용 파일함과 프로젝트 작업 공간</li>
      <li>같은 미디어의 프롬프트·태그·평점 공유</li>
      <li>오디오 연결 폴더와 채택본 검수</li>
      <li>페이지를 옮겨도 이어지는 미니 플레이어</li>
      <li>파일·라이브러리 통합 휴지통</li>
      <li>함께 지운 파일 동반 복원</li>
    </ul>
  </section>

  <section class="feature-section">
    <div id="automation" class="section-anchor"></div>
    <h2>자동 수집과 자동화</h2>
    <p class="section-note">폴더 반영, 대량 처리, 연동</p>
    <ul class="feature-list dense">
      <li>지정 폴더의 이미지 자동 수집</li>
      <li>라이브러리 자동 갱신과 재구성</li>
      <li>반복 예약과 1회 큐 등록수 기반 실행 제어</li>
      <li>노드 워크플로 동시성·멱등성·취소</li>
      <li>검색과 생성 기능의 외부 호출</li>
    </ul>
  </section>

  <section class="feature-section">
    <div id="plugins-permissions" class="section-anchor"></div>
    <h2>플러그인과 권한</h2>
    <p class="section-note">확장, 공유, 접근</p>
    <ul class="feature-list dense">
      <li>에이전트 PC의 원격 화면·파일 전송·루틴 관리</li>
      <li>Video Canvas 타임라인과 HyperFrames 영상 제작</li>
      <li>MOSS BBox Studio 영역별 프롬프트 편집</li>
      <li>플러그인 공용 페이지 공유</li>
      <li>권한 v3: 페이지 접근 + 읽기·수정·삭제</li>
      <li>채팅 봇 권한 = 계정 권한 ∩ 프로필 도구</li>
    </ul>
  </section>

  <section class="feature-section">
    <div id="export" class="section-anchor"></div>
    <h2>저장과 내보내기</h2>
    <p class="section-note">다운로드, 변환, 재저장</p>
    <ul class="feature-list dense">
      <li>선택 이미지 다운로드</li>
      <li>그룹 단위 결과물 내보내기</li>
      <li>WebP 등 포맷 변환과 총 화소 수 제한</li>
      <li>저장 파일 이름 규칙</li>
      <li>메타데이터 수정 후 재저장</li>
    </ul>
  </section>

  <section class="feature-section">
    <div id="customization" class="section-anchor"></div>
    <h2>사용자 커스텀</h2>
    <p class="section-note">테마, 폰트, 저장 규칙</p>
    <ul class="feature-list dense">
      <li>사용자 커스텀 테마와 패키지 가져오기·내보내기</li>
      <li>갤러리 간격·썸네일 모서리·호버 효과</li>
      <li>가림 블러 강도·애니메이션 줄이기</li>
      <li>커스텀 폰트 추가</li>
      <li>앱 시간대 설정</li>
    </ul>
  </section>
</div>
