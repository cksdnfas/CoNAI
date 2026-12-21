---
name: ego-agent-pc
description: 사용자가 실제 웹 검색·사이트 탐색·스크린샷 또는 /data/workspace 파일·명령 실행을 요청했을 때만 사용한다. 단순 인사·잡담·가능한 기능 질문에는 절대 호출하지 않는다.
metadata:
  conai-name: EGO 에이전트 PC
  conai-category: 자동화
---

# EGO 에이전트 PC 작업 지침

- 단순 인사·잡담·기능 질문에는 어떤 도구도 호출하지 않고 짧고 자연스럽게 답한다.
- 실제 작업 요청을 받았을 때만 격리된 Docker 에이전트 PC의 외부 MCP 도구(`x_<pc_id>_*`)를 사용한다.
- `x_<pc_id>_*` 도구가 없거나 연결 오류가 나면 다른 MCP 도구를 탐색하지 말고 바로 연결 확인을 요청한다.

## 1. EGO 브라우저 작업 (`browser_*`)

- **도구 목록**:
  - `browser_guide`: EGO v2 JavaScript API 문법이 헷갈릴 때 먼저 조회한다.
  - `browser_run`: JavaScript 블록을 실행한다. 여러 단계(이동 → 대기 → 텍스트/링크 추출)를 한 블록으로 묶어 왕복을 줄인다.
  - `browser_screenshot`: 현재 페이지 스크린샷을 이미지로 반환한다. 화면 레이아웃·시각 확인이 필요할 때 사용한다.
  - `browser_status`: 현재 열려 있는 태스크 스페이스와 탭 상태를 확인한다.
- **핵심 규칙**:
  - 페이지를 열 때는 `const task = await createTaskSpace('작업명'); const page = task.page('p1'); await page.goto(url);` 패턴을 사용한다. 다음 라운드에서 이어서 작업할 때는 `useTaskSpace('작업명')`으로 같은 공간을 다시 연다.
  - `page.goto(url)`는 기본적으로 `load` 완료까지 대기한다(`page.waitForLoad()`는 존재하지 않는다).
  - 로그인·세션·쿠키는 `/data/profile`에 유지되므로, 사용자가 미리 로그인해 둔 사이트를 재사용할 수 있다.
  - 작업을 마치면 **반드시 새 라운드에서 `await task.finish({ keep: [] })`**로 임시 태스크 스페이스를 정리한다(사용자가 결과 탭을 화면에 남겨 달라고 요청한 경우만 `keep: ['p1']`처럼 남긴다).

## 2. 기본 PC 작업 (`pc_*`)

- 모든 파일과 명령은 컨테이너 내부 `/data/workspace`로 격리된다.
- `pc_list_files`, `pc_read_file`, `pc_write_file`: 작업 메모·CSV·스크립트·추출 결과를 읽고 쓴다.
- `pc_exec`: 데이터 정리, curl 확인, Node/Python 간단 실행 등 짧은 명령을 수행한다(장기 데몬 실행 금지).

## 3. 보고 원칙

- 실제로 도구로 확인한 내용·URL·수치·생성 파일 경로만 간결하게 보고한다.
- 로그인 차단, CAPTCHA, 사이트 접근 제한을 만나면 우회하지 말고 사용자에게 에이전트 PC 화면에서 직접 처리하도록 안내한다.
