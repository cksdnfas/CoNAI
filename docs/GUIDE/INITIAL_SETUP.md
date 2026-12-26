# 초기 설정

설치 후 첫 실행 전에 런타임 경로, 네트워크, 계정, 감시 폴더를 정리합니다.

## 1. `.env` 준비

로컬 설치는 루트에서 `npm run setup`으로 `.env`를 준비합니다. Docker는 [컨테이너 환경 변수와 첫 관리자 설정](./DOCKER.md#처음-관리자-계정-만들기)을 따릅니다.

```ini
PORT=1666
BIND_ADDRESS=0.0.0.0
FRONTEND_URL=http://localhost:1677
ENABLE_EXTERNAL_IP=false
RUNTIME_BASE_PATH=./user
```

처음에는 기본값으로 시작해도 됩니다. 데이터 위치를 분리하려면 앱을 많이 쓰기 전에 먼저 경로를 정하세요.

## 2. 네트워크 설정

| 값 | 의미 | 권장 상황 |
| --- | --- | --- |
| `BIND_ADDRESS=localhost` | 같은 PC에서만 접속 | 완전 로컬 사용 |
| `BIND_ADDRESS=0.0.0.0` | 같은 네트워크의 다른 기기에서도 접속 | 내부망 공유 |
| `ENABLE_EXTERNAL_IP=false` | 외부 IP 노출 기능 비활성 | 기본 권장 |

외부 공개, 도메인, 리버스 프록시, HTTPS를 붙일 때는 `TRUST_PROXY`, `PUBLIC_BASE_URL`, `BACKEND_ORIGIN` 같은 값도 함께 검토합니다. 보안/권한 정리 전에는 외부 공개하지 않는 것이 좋습니다.

## 3. 런타임 데이터 위치

기본값은 `./user`입니다.

```text
user/
├─ config/
├─ uploads/
├─ database/
├─ files/
├─ workspaces/
├─ logs/
├─ temp/
├─ models/
└─ RecycleBin/
```

필요하면 개별 경로를 지정할 수 있습니다.

```ini
RUNTIME_UPLOADS_DIR=E:/CoNAI/uploads
RUNTIME_DATABASE_DIR=E:/CoNAI/database
RUNTIME_LOGS_DIR=E:/CoNAI/logs
RUNTIME_TEMP_DIR=E:/CoNAI/temp
RUNTIME_MODELS_DIR=E:/CoNAI/models
RUNTIME_RECYCLE_BIN_DIR=E:/CoNAI/RecycleBin
```

중요: `database`와 `uploads`는 같은 백업 시점으로 관리하세요. DB만 있거나 파일만 있으면 상세/다운로드/유사도 결과가 어긋날 수 있습니다.

## 4. 첫 실행

```bash
npm run start:built
```

브라우저에서 `http://localhost:1666`을 엽니다. [개발 모드](./INSTALLATION.md#개발-서버-실행)에서는 `http://localhost:1677`을 사용합니다.

## 5. 계정 설정

인증이 켜진 상태라면 먼저 관리자 계정을 설정합니다.

**설정 → 계정·권한**에서 다음 항목을 관리합니다.

- 인증 상태
- 첫 계정 또는 현재 계정
- 계정 목록
- 계정 비밀번호
- 권한 그룹
- 페이지별 접근 권한
- 복구 정보

외부 접속을 허용할 계획이면 게스트와 anonymous 권한을 반드시 확인하세요.

## 6. 기본 앱 설정

`/settings`에서 먼저 볼 탭:

| 탭 | 먼저 확인할 값 |
| --- | --- |
| 공용 화면 테마 | 기본 언어, 테마, 상단 고정 페이지 |
| 라이브러리 | 감시 폴더, 메타데이터, 유사도 |
| 미디어 처리 | 업로드·생성 파일 이름과 저장 규칙 |
| 자동 분석 | AI 런타임, 태거, 작가 분석 |
| AI 연결·채팅 | 대화 모델, 외부 MCP와 채팅 사용 여부 |
| 시스템·유지보수 | 삭제 보호, 전체 스캔, 파일 검증 |

공식 플러그인은 **확장 → 플러그인**에서 켭니다. 별도 PC를 사용하려면 [에이전트 PC 설치](./DOCKER.md#실행)와 [연결 설정](./PLUGINS.md#처음-연결하기)을 따르세요.

## 7. 감시 폴더 등록

**설정 → 라이브러리 → 폴더 → 감시 폴더**에서 이미지가 저장되는 폴더를 등록합니다.

등록 전 확인:

- 폴더 경로가 실제로 존재하는지
- CoNAI가 읽을 수 있는 위치인지
- 하위 폴더까지 포함할지
- 제외할 확장자/패턴이 있는지
- watcher를 켤지
- 스캔 주기가 너무 짧지 않은지

## 8. 첫 스캔

감시 폴더 등록 후 전체 스캔을 실행합니다. 스캔이 끝나면 홈에서 이미지가 표시됩니다.

첫 스캔 확인 순서:

1. **설정 → 유지보수**에서 전체 스캔 실행
2. 최근 스캔 로그에서 신규/기존/오류 수 확인
3. 홈에서 이미지 수 확인
4. 이미지 상세에서 원본 경로와 메타데이터 확인
5. 필요하면 프롬프트/그룹/유사도 기능 확인

## 9. 권장 첫 확인

- 홈에서 이미지가 보이는지
- 이미지 상세에서 메타데이터가 보이는지
- 업로드 페이지에서 단일 파일 추출이 되는지
- 최근 스캔 로그가 남는지
- 삭제 보호가 원하는 방식으로 동작하는지
- `/access`에서 현재 계정이 필요한 페이지를 열 수 있는지

다음 문서: [감시 폴더와 백업 소스](./WATCHED_FOLDERS.md)
