const compose = 'docker compose -f compose.yaml -f compose.agent-pc.yaml'
const build = 'docker build -t conai-agent-pc:latest ./docker/agent-pc'
const run = 'docker run -d --name agent-pc --restart unless-stopped --init --shm-size=1g --cpus=4 --memory=4g --security-opt no-new-privileges:true -v conai-agent-pc-data:/data'
const image = 'conai-agent-pc:latest'
const credentials = (exec) => [
  { label: 'MCP 토큰', code: `${exec}cat /data/secrets/mcp-token` },
  { label: '화면 비밀번호', code: `${exec}cat /data/secrets/vnc-password` },
]
const internal = { mcpUrl: 'http://agent-pc:8080/mcp', displayUrl: 'http://agent-pc:6080' }

export const environments = {
  compose: {
    title: 'Docker Compose',
    summary: 'CoNAI와 같은 프로젝트에서 실행',
    ...internal,
    steps: [
      {
        title: '두 서비스를 함께 실행',
        text: 'CoNAI 저장소의 최상위 폴더에서 실행해. 이미 실행 중인 서비스는 변경 사항에 따라 다시 시작될 수 있어.',
        commands: [
          { label: 'CoNAI와 에이전트 PC', code: `${compose} up -d --build` },
        ],
      },
      {
        title: '인증 정보 확인',
        text: '자동으로 만든 값을 하나씩 확인해. 환경 변수로 지정했다면 그 값을 사용해.',
        commands: credentials(`${compose} exec agent-pc `),
      },
    ],
    alternate: {
      title: '에이전트 PC만 Compose로 실행',
      text: 'CoNAI가 다른 프로젝트에서 실행 중이면 두 컨테이너를 같은 네트워크에 연결해. 아래 예시의 네트워크와 컨테이너 이름은 실제 이름으로 바꿔 줘. 컨테이너를 다시 만들면 수동 연결도 다시 해야 해.',
      commands: [
        { label: 'PC만 실행', code: 'docker compose -f compose.agent-pc.yaml up -d --build' },
        { label: '네트워크 연결 예시', code: 'docker network connect --alias agent-pc coolify conai-agent-pc-1' },
        ...credentials('docker compose -f compose.agent-pc.yaml exec agent-pc '),
      ],
    },
  },
  docker: {
    title: '단독 Docker',
    summary: 'CoNAI는 호스트에서, PC만 컨테이너에서 실행',
    mcpUrl: 'http://127.0.0.1:18080/mcp',
    displayUrl: 'http://127.0.0.1:6080',
    steps: [
      {
        title: '이미지 빌드와 실행',
        text: 'CoNAI 서버와 같은 컴퓨터에서 진행해. 저장소 최상위 폴더에서 이미지를 빌드한 뒤 컨테이너를 실행해.',
        commands: [
          { label: '이미지 빌드', code: build },
          { label: '로컬 포트로 실행', code: `${run} -p 127.0.0.1:6080:6080 -p 127.0.0.1:18080:8080 ${image}` },
        ],
      },
      {
        title: '인증 정보 확인',
        text: '자동으로 만든 값을 확인해. 환경 변수로 지정했다면 그 값을 사용해.',
        commands: credentials('docker exec agent-pc '),
      },
    ],
  },
  coolify: {
    title: 'Coolify',
    summary: '같은 네트워크에 별도 서비스로 배포',
    ...internal,
    steps: [
      {
        title: 'Dockerfile 서비스 추가',
        text: 'CoNAI와 같은 네트워크를 선택하고 /data에 영구 저장소를 연결해. 외부 도메인이나 공개 포트는 필요 없어.',
        fields: [
          ['Base Directory', '/docker/agent-pc'], ['Dockerfile Location', '/Dockerfile'],
          ['Connect To Predefined Network', 'ON (coolify)'], ['Persistent Storage', '/data'],
          ['Custom Docker Options', '--shm-size=1g --network-alias agent-pc'], ['Resource Limits', 'CPU 4 · RAM 4096 MB'],
        ],
      },
      {
        title: '인증 정보 확인',
        text: '배포한 서비스의 터미널에서 실행해. AGENT_PC_MCP_TOKEN과 AGENT_PC_VNC_PASSWORD를 직접 설정했다면 그 값을 사용해.',
        commands: credentials(''),
      },
    ],
    alternate: {
      title: '대시보드 대신 서버 터미널에서 설치',
      text: 'CoNAI가 coolify 네트워크에 있을 때 사용해. 저장소 최상위 폴더에서 아래 명령을 순서대로 실행해.',
      commands: [
        { label: '이미지 빌드', code: build },
        { label: '같은 네트워크에서 실행', code: `${run} --network coolify --network-alias agent-pc ${image}` },
        ...credentials('docker exec agent-pc '),
      ],
    },
  },
}

export const topics = {
  ...environments,
  chat: {
    title: '채팅으로 작업 맡기기',
    steps: [
      {
        title: '전용 프로필로 시작',
        text: '왼쪽 위에서 PC를 고르고 원격 화면의 ‘새 채팅’을 눌러. 버튼이 없으면 설정에서 채팅을 켜고 AI 연결에서 대화 모델을 지정한 뒤 이 PC의 연결 설정에서 전용 프로필을 연결해.',
      },
      {
        title: '결과를 받을 곳까지 지정',
        text: '방문할 페이지와 확인할 내용, 결과를 저장할 위치를 적어. 로그인이나 본인 인증이 필요하면 원격 화면에서 직접 진행해.',
        commands: [
          { label: '화면 캡처 예시', code: 'https://example.com을 열고 페이지 제목을 알려 줘. 화면을 shots/home.png로 저장하고 채팅에 이미지로 보여 줘.' },
        ],
      },
      {
        title: '다른 채팅에서 불러오기',
        text: '다른 프로필에서 에이전트 호출을 사용할 수 있다면 PC의 전용 프로필 이름과 함께 작업을 요청해. 반환된 결과는 요청한 대화에서 확인해.',
      },
    ],
  },
  files: {
    title: '파일 주고받기',
    steps: [
      {
        title: 'PC로 보내기',
        text: '파일 올리기로 내 컴퓨터의 파일을 보내거나 라이브러리에서 미디어를 골라. 파일당 최대 50 MiB까지 /data/workspace/inbox/에 저장해. 같은 이름의 파일은 덮어써.',
      },
      {
        title: '작업 폴더에서 찾기',
        text: '폴더 이름을 눌러 열고 위쪽 경로로 돌아가. 검색은 현재 폴더에 불러온 항목만 찾아. 채팅에서 새로 만든 파일은 새로고침을 눌러 확인해.',
        commands: [
          { label: '파일 작업 예시', code: 'inbox/sales.csv를 날짜별로 합산해. 결과를 reports/daily.csv로 저장하고 파일로 보내 줘.' },
        ],
      },
      {
        title: '결과 가져오기',
        text: '다운로드는 내 컴퓨터에, 파일함 저장은 CoNAI 공용 파일함의 에이전트 PC 폴더에 저장해. 이미지와 영상은 라이브러리 저장을 누르면 파일함에도 함께 저장돼. PC에서 삭제한 파일은 복구할 수 없어.',
      },
    ],
  },
  routines: {
    title: '루틴으로 반복하기',
    steps: [
      {
        title: '대상 지정',
        text: '‘루틴 추가’를 누르면 이 PC의 전용 프로필이 선택된 편집기가 열려. 기존 대화를 쓰려면 ‘보낼 곳’에서 ‘고른 방’을 선택해.',
      },
      {
        title: '지시와 일정 설정',
        text: '1회, 반복, 매일 중 하나를 고르고 실행할 시간을 정해. 활성 상태로 저장하면 예약 시각에 저장한 계정으로 실행돼. 모델과 도구 사용료가 발생할 수 있어.',
        commands: [
          { label: '매일 실행할 지시 예시', code: 'inbox 폴더에서 오늘 추가된 파일을 찾아 이름과 크기를 표로 정리해 줘. 새 파일이 없으면 없다고 알려 줘.' },
        ],
      },
      {
        title: '실행 결과 확인',
        text: '이 PC의 전용 방과 같은 프로필의 1:1 채팅 루틴이 보여. 전용 방은 첫 실행 때 만들어져. 결과는 ‘대화 열기’로 확인해. 그룹방 루틴을 관리하거나 일시정지·재개·즉시 실행하려면 ‘전체 루틴’을 열어.',
      },
    ],
  },
  trouble: {
    title: '문제 해결',
    steps: [
      {
        title: '주소를 찾지 못하거나 연결 시간이 초과돼',
        text: '주소는 CoNAI 서버를 기준으로 입력해. 같은 Docker 네트워크라면 agent-pc, 호스트에서 CoNAI를 실행한다면 127.0.0.1을 써. 컨테이너 이름과 포트, 네트워크를 확인해.',
        commands: [{ label: '실행 중인 컨테이너 확인', code: 'docker ps' }],
      },
      {
        title: '화면이 열리지 않아',
        text: '연결 설정에서 저장된 연결 확인을 눌러. 인증 오류라면 화면 사용자 이름과 비밀번호를 다시 입력해. 화면 응답은 정상인데 끊긴다면 프록시의 WebSocket 전달을 확인하고 화면을 다시 연결해.',
      },
      {
        title: '화면은 보이는데 도구나 파일을 쓸 수 없어',
        text: 'MCP 주소가 /mcp로 끝나는지, 토큰이 맞는지 확인해. 외부 MCP 서버 등록·갱신을 켜고 ‘저장하고 연결’을 눌러. ‘접속 정보만 저장’은 토큰과 프로필을 갱신하지 않아. 채팅에서 파일을 전송하려면 ‘설정 포함’ 권한이 필요해.',
      },
      {
        title: '예약한 루틴이 실행되지 않아',
        text: '전체 루틴에서 전체 멈춤과 개별 루틴 상태를 확인해. 오류로 멈췄다면 마지막 대화에서 이미 처리한 작업을 확인한 뒤 설정을 고쳐. 다시 실행하면 같은 작업이 반복될 수 있어.',
      },
    ],
  },
}
