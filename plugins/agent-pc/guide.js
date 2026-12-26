import { t } from './conai-plugin.js'

const compose = 'docker compose -f compose.yaml -f compose.agent-pc.yaml'
const build = 'docker build -t conai-agent-pc:latest ./docker/agent-pc'
const run = 'docker run -d --name agent-pc --restart unless-stopped --shm-size=1g --cpus=4 --memory=4g --security-opt no-new-privileges:true -v conai-agent-pc-data:/data'
const image = 'conai-agent-pc:latest'
const credentials = (exec) => [
  { label: t({ ko: 'MCP 토큰', en: 'MCP token' }), code: `${exec}cat /data/secrets/mcp-token` },
  { label: t({ ko: '화면 비밀번호', en: 'Screen password' }), code: `${exec}cat /data/secrets/vnc-password` },
]
const internal = { mcpUrl: 'http://agent-pc:8080/mcp', displayUrl: 'http://agent-pc:6080' }

export const environments = {
  compose: {
    title: 'Docker Compose',
    summary: t({ ko: 'CoNAI와 같은 프로젝트에서 실행', en: 'Runs in the same project as CoNAI' }),
    ...internal,
    steps: [
      {
        title: t({ ko: '실행 중인 CoNAI에 PC 추가', en: 'Add a PC to a running CoNAI project' }),
        text: t({
          ko: '저장소 최상위 폴더에서 기존 Compose 프로젝트 이름과 파일을 유지해. 아래 명령은 PC만 설치하거나 업데이트해. 업데이트 전에 PC에서 작업을 저장해.',
          en: 'Run this in the repository root with the same Compose project name and files. This installs or updates only the PC. Save your work on the PC before updating.',
        }),
        commands: [
          { label: t({ ko: 'PC 설치·업데이트', en: 'Install or update the PC' }), code: `${compose} up -d --build --no-deps agent-pc` },
          { label: t({ ko: '실행 상태 확인', en: 'Check service status' }), code: `${compose} ps agent-pc` },
        ],
      },
      {
        title: t({ ko: '인증 정보 확인', en: 'Look up the credentials' }),
        text: t({
          ko: '상태가 healthy가 되면 자동으로 만든 값을 하나씩 확인해. 화면 사용자는 기본 admin이야. 환경 변수로 지정한 항목은 파일 대신 설정한 값을 써.',
          en: 'Once the PC is healthy, read the generated values one at a time. The default screen user is admin. For any value set in the environment, use that value instead of the file.',
        }),
        commands: credentials(`${compose} exec agent-pc `),
      },
    ],
    alternate: {
      title: t({ ko: '에이전트 PC만 Compose로 실행', en: 'Run only the agent PC with Compose' }),
      text: t({
        ko: 'CoNAI가 다른 프로젝트에서 실행 중이면 두 컨테이너를 같은 네트워크에 연결해. 아래 예시의 네트워크와 컨테이너 이름은 실제 이름으로 바꿔줘. 컨테이너를 다시 만들면 수동 연결도 다시 해야 해.',
        en: 'If CoNAI runs in another project, connect both containers to the same network. Replace the network and container names in the example with your own. After you recreate a container, connect it again.',
      }),
      commands: [
        { label: t({ ko: 'PC만 실행', en: 'Start only the PC' }), code: 'docker compose -f compose.agent-pc.yaml up -d --build agent-pc' },
        { label: t({ ko: '네트워크 연결 예시', en: 'Network connection example' }), code: 'docker network connect --alias agent-pc coolify conai-agent-pc-1' },
        ...credentials('docker compose -f compose.agent-pc.yaml exec agent-pc '),
      ],
    },
  },
  docker: {
    title: t({ ko: '단독 Docker', en: 'Standalone Docker' }),
    summary: t({ ko: 'CoNAI는 호스트에서, PC만 컨테이너에서 실행', en: 'CoNAI runs on the host, only the PC in a container' }),
    mcpUrl: 'http://127.0.0.1:18080/mcp',
    displayUrl: 'http://127.0.0.1:6080',
    steps: [
      {
        title: t({ ko: '이미지 빌드와 실행', en: 'Build and run the image' }),
        text: t({
          ko: 'CoNAI 서버와 같은 컴퓨터에서 진행해. 저장소 최상위 폴더에서 이미지를 빌드한 뒤 컨테이너를 실행해.',
          en: 'Do this on the computer that runs the CoNAI server. In the top folder of the repository, build the image, then start the container.',
        }),
        commands: [
          { label: t({ ko: '이미지 빌드', en: 'Build the image' }), code: build },
          { label: t({ ko: '로컬 포트로 실행', en: 'Run on local ports' }), code: `${run} -p 127.0.0.1:6080:6080 -p 127.0.0.1:18080:8080 ${image}` },
        ],
      },
      {
        title: t({ ko: '인증 정보 확인', en: 'Look up the credentials' }),
        text: t({ ko: '자동으로 만든 값을 확인해. 환경 변수로 지정했다면 그 값을 사용해.', en: 'The values were created automatically. If you set your own in environment variables, use those.' }),
        commands: credentials('docker exec agent-pc '),
      },
    ],
  },
  coolify: {
    title: 'Coolify',
    summary: t({ ko: '같은 네트워크에 별도 서비스로 배포', en: 'A separate service on the same network' }),
    ...internal,
    steps: [
      {
        title: t({ ko: 'Dockerfile 서비스 추가', en: 'Add a Dockerfile service' }),
        text: t({
          ko: 'CoNAI와 같은 네트워크를 선택하고 /data에 영구 저장소를 연결해. 외부 도메인이나 공개 포트는 필요 없어.',
          en: 'Choose the same network as CoNAI and mount persistent storage at /data. You do not need a public domain or port.',
        }),
        fields: [
          ['Base Directory', '/docker/agent-pc'], ['Dockerfile Location', '/Dockerfile'],
          ['Connect To Predefined Network', 'ON (coolify)'], ['Persistent Storage', '/data'],
          ['Custom Docker Options', '--shm-size=1g --network-alias agent-pc'], ['Resource Limits', 'CPU 4 · RAM 4096 MB'],
        ],
      },
      {
        title: t({ ko: '인증 정보 확인', en: 'Look up the credentials' }),
        text: t({
          ko: '배포한 서비스의 터미널에서 실행해. AGENT_PC_MCP_TOKEN과 AGENT_PC_VNC_PASSWORD를 직접 설정했다면 그 값을 사용해.',
          en: 'Run these in the terminal of the deployed service. If you set AGENT_PC_MCP_TOKEN and AGENT_PC_VNC_PASSWORD yourself, use those values.',
        }),
        commands: credentials(''),
      },
    ],
    alternate: {
      title: t({ ko: '대시보드 대신 서버 터미널에서 설치', en: 'Install from the server terminal instead of the dashboard' }),
      text: t({
        ko: 'CoNAI가 coolify 네트워크에 있을 때 사용해. 저장소 최상위 폴더에서 아래 명령을 순서대로 실행해.',
        en: 'Use this when CoNAI is on the coolify network. Run the commands in order in the top folder of the repository.',
      }),
      commands: [
        { label: t({ ko: '이미지 빌드', en: 'Build the image' }), code: build },
        { label: t({ ko: '같은 네트워크에서 실행', en: 'Run on the same network' }), code: `${run} --network coolify --network-alias agent-pc ${image}` },
        ...credentials('docker exec agent-pc '),
      ],
    },
  },
}

export const topics = {
  ...environments,
  chat: {
    title: t({ ko: '채팅으로 작업 맡기기', en: 'Give tasks in a chat' }),
    steps: [
      {
        title: t({ ko: '전용 프로필로 시작', en: 'Start with the profile of the PC' }),
        text: t({
          ko: '왼쪽 위에서 PC를 고르고 오른쪽 위 ‘새 채팅’을 눌러. 버튼이 없으면 설정에서 채팅을 켜고 AI 연결에서 대화 모델을 지정한 뒤 이 PC의 연결 설정에서 전용 프로필을 연결해.',
          en: 'Choose the PC at the top left, then press “New chat” at the top right. If the button is missing, turn on chat in Settings, set a chat model in AI connections, and connect a profile in the Connection tab of this PC.',
        }),
      },
      {
        title: t({ ko: '결과를 받을 곳까지 지정', en: 'Say where the result goes' }),
        text: t({
          ko: '방문할 페이지와 확인할 내용, 결과를 저장할 위치를 적어. 로그인이나 본인 인증이 필요하면 원격 화면에서 직접 진행해.',
          en: 'Name the page to visit, what to check and where to save the result. If the page asks for a sign-in or an identity check, do it yourself on the remote screen.',
        }),
        commands: [
          { label: t({ ko: '화면 캡처 예시', en: 'Screenshot example' }), code: t({ ko: 'https://example.com을 열고 페이지 제목을 알려줘. 화면을 shots/home.png로 저장하고 채팅에 이미지로 보여줘.', en: 'Open https://example.com and tell me the page title. Save a screenshot as shots/home.png and show it as an image in the chat.' }) },
        ],
      },
      {
        title: t({ ko: '다른 채팅에서 불러오기', en: 'Call it from another chat' }),
        text: t({
          ko: '다른 프로필에서 에이전트 호출을 사용할 수 있다면 PC의 전용 프로필 이름과 함께 작업을 요청해. 반환된 결과는 요청한 대화에서 확인해.',
          en: 'If another profile can call agents, give it the task and name the profile of this PC. The result comes back in the chat where you asked.',
        }),
      },
    ],
  },
  files: {
    title: t({ ko: '파일 주고받기', en: 'Exchange files' }),
    steps: [
      {
        title: t({ ko: 'PC로 보내기', en: 'Send to the PC' }),
        text: t({
          ko: '파일 올리기나 끌어 놓기로 내 컴퓨터의 파일을 보내거나 라이브러리에서 미디어를 골라. 열려 있는 폴더에 파일당 최대 50 MiB까지 저장해. 같은 이름의 파일을 올리면 덮어쓰기 전에 물어봐.',
          en: 'Upload or drop files from your computer, or choose media from the Library. They are saved in the open folder, up to 50 MiB per file. You are asked before an uploaded file replaces one with the same name.',
        }),
      },
      {
        title: t({ ko: '작업 폴더에서 찾기', en: 'Find files in the workspace' }),
        text: t({
          ko: '폴더와 파일은 더블클릭으로 열어. 휴대폰에서는 한 번 누르면 돼. 위쪽 경로로 돌아가고, 검색은 현재 폴더에 불러온 항목만 찾아. 채팅에서 새로 만든 파일은 새로고침을 눌러 확인해.',
          en: 'Double-click a folder or file to open it, or tap it once on a phone. Use the path at the top to go back. Search finds only the items loaded in the current folder. Press Refresh to see files that a chat has just made.',
        }),
        commands: [
          { label: t({ ko: '파일 작업 예시', en: 'File task example' }), code: t({ ko: 'inbox/sales.csv를 날짜별로 합산해. 결과를 reports/daily.csv로 저장하고 파일로 보내줘.', en: 'Add up inbox/sales.csv by date. Save the result as reports/daily.csv and send it to me as a file.' }) },
        ],
      },
      {
        title: t({ ko: '정리하기', en: 'Organize' }),
        text: t({
          ko: '폴더나 위쪽 경로로 끌어 옮겨. 우클릭하거나 ⋯를 누르면 이름 바꾸기, 다른 폴더로 이동, 삭제가 나와. Ctrl이나 Shift를 누르고 클릭하면 여러 개를 골라. 컨테이너가 이전 버전이면 업데이트해야 정리할 수 있어.',
          en: 'Drag items onto a folder or the path at the top. Right-click or press ⋯ to rename, move to another folder, or delete. Hold Ctrl or Shift and click to select several. An older container has to be updated first.',
        }),
      },
      {
        title: t({ ko: '결과 가져오기', en: 'Get the results' }),
        text: t({
          ko: '‘다운로드’는 내 컴퓨터에, ‘파일함에 저장’은 CoNAI 공용 파일함의 에이전트 PC 폴더에 저장해. 이미지와 영상에서 ‘라이브러리에 저장’을 누르면 파일함에도 함께 저장돼. PC에서 삭제한 파일은 복구할 수 없어.',
          en: '“Download” saves to your computer. “Save to CoNAI Files” saves to the “에이전트 PC” folder of the shared Files. For images and videos, “Save to Library” saves a copy to Files too. A file deleted from the PC cannot be recovered.',
        }),
      },
    ],
  },
  routines: {
    title: t({ ko: '루틴으로 반복하기', en: 'Repeat with routines' }),
    steps: [
      {
        title: t({ ko: '대상 지정', en: 'Choose the target' }),
        text: t({
          ko: '‘루틴 추가’를 누르면 이 PC의 전용 프로필이 선택된 편집기가 열려. 기존 대화를 쓰려면 ‘보낼 곳’에서 ‘고른 방’을 선택해.',
          en: '“Add routine” opens the editor with the profile of this PC selected. To use an existing chat, choose “Picked room” under “Send to”.',
        }),
      },
      {
        title: t({ ko: '지시와 일정 설정', en: 'Set the instruction and schedule' }),
        text: t({
          ko: '1회, 반복, 매일 중 하나를 고르고 실행할 시간을 정해. 활성 상태로 저장하면 예약 시각에 저장한 계정으로 실행돼. 모델과 도구 사용료가 발생할 수 있어.',
          en: 'Choose Once, Repeat or Daily and set the time. A routine saved as active runs at that time as the account that saved it. Models and tools may cost money.',
        }),
        commands: [
          { label: t({ ko: '매일 실행할 지시 예시', en: 'Daily instruction example' }), code: t({ ko: 'inbox 폴더에서 오늘 추가된 파일을 찾아 이름과 크기를 표로 정리해줘. 새 파일이 없으면 없다고 알려줘.', en: 'Find the files added to the inbox folder today and list their names and sizes in a table. If there are none, tell me so.' }) },
        ],
      },
      {
        title: t({ ko: '실행 결과 확인', en: 'Check the results' }),
        text: t({
          ko: '이 PC의 전용 방과 같은 프로필의 1:1 채팅 루틴이 보여. 전용 방은 첫 실행 때 만들어져. 결과는 ‘대화 열기’로 확인해. 그룹방 루틴을 관리하거나 일시정지·재개·즉시 실행하려면 ‘전체 루틴’을 열어.',
          en: 'The list shows the routines of this PC’s own room and of 1:1 chats with the same profile. The own room is created on the first run. Press “Open chat” to see the result. To manage routines of group rooms, or to pause, resume or run one now, open “All routines”.',
        }),
      },
    ],
  },
  trouble: {
    title: t({ ko: '문제 해결', en: 'Troubleshooting' }),
    steps: [
      {
        title: t({ ko: '주소를 찾지 못하거나 연결 시간이 초과돼', en: 'The address is not found or the connection times out' }),
        text: t({
          ko: '주소는 CoNAI 서버를 기준으로 입력해. 같은 Docker 네트워크라면 agent-pc, 호스트에서 CoNAI를 실행한다면 127.0.0.1을 써. 컨테이너 이름과 포트, 네트워크를 확인해.',
          en: 'Enter the address as the CoNAI server sees it: agent-pc on the same Docker network, or 127.0.0.1 if CoNAI runs on the host. Check the container name, the port and the network.',
        }),
        commands: [{ label: t({ ko: '실행 중인 컨테이너 확인', en: 'List running containers' }), code: 'docker ps' }],
      },
      {
        title: t({ ko: '화면이 열리지 않아', en: 'The screen does not open' }),
        text: t({
          ko: '연결 설정에서 저장된 연결 확인을 눌러. 인증 오류라면 화면 사용자 이름과 비밀번호를 다시 입력해. 화면 응답은 정상인데 끊긴다면 프록시의 WebSocket 전달을 확인하고 화면을 다시 연결해.',
          en: 'Press “Check saved connection” in Connection. If the sign-in fails, enter the screen user name and password again. If the screen answers but keeps disconnecting, check that your proxy forwards WebSockets, then reconnect.',
        }),
      },
      {
        title: t({ ko: '화면은 보이는데 도구나 파일을 쓸 수 없어', en: 'The screen works, but tools or files fail' }),
        text: t({
          ko: 'MCP 주소가 /mcp로 끝나는지, 토큰이 맞는지 확인해. 외부 MCP 서버 등록·갱신을 켜고 ‘저장하고 연결’을 눌러. ‘접속 정보만 저장’은 토큰과 프로필을 갱신하지 않아. 채팅에서 파일을 전송하려면 ‘설정 포함’ 권한이 필요해.',
          en: 'Check that the MCP address ends in /mcp and that the token is right. Turn on “Register or update external MCP server” and press “Save and connect”. “Save only” does not update the token or the profile. To send files from a chat, tool access must be “Including settings”.',
        }),
      },
      {
        title: t({ ko: '예약한 루틴이 실행되지 않아', en: 'A scheduled routine does not run' }),
        text: t({
          ko: '전체 루틴에서 전체 멈춤과 개별 루틴 상태를 확인해. 오류로 멈췄다면 마지막 대화에서 이미 처리한 작업을 확인한 뒤 설정을 고쳐. 다시 실행하면 같은 작업이 반복될 수 있어.',
          en: 'Open “All routines” and check “Stop all” and the state of the routine. If it stopped on errors, look in its last chat for work that is already done before you fix the settings. Running it again may repeat that work.',
        }),
      },
    ],
  },
}
