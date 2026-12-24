import type { Messages } from './en.js';

// Korean messages. Same keys as en.ts.

export const ko: Messages = {
  meta: {
    title: '사이트가 보는 나 — Nunchi',
    description:
      '웹사이트가 읽을 수 있는 모든 신호를 네트워크 연결부터 글자를 그리는 방식까지 보여 주고, 그 조합이 얼마나 고유한지 알려 줍니다.',
  },
  common: {
    skip: '결과로 건너뛰기',
    brand: 'Nunchi',
    tagline: '모든 계층의 지문을 근거와 함께 보여 주는 오픈소스',
    languageNav: '언어',
    onThisPage: '이 페이지의 내용',
    yes: '예',
    no: '아니요',
    unknown: '알 수 없음',
    none: '없음',
    copy: '복사',
    copied: '복사했습니다',
    source: '출처',
    loading: '불러오는 중…',
    notAvailable: '확인할 수 없음',
    notReady:
      '아직 없습니다. 서버가 이 부분을 만들지 않았으니 나중에 페이지를 새로 고쳐 확인해 주세요.',
    notAnalysed:
      '아직 분석하지 않아 어느 쪽으로도 판단할 수 없습니다. 나중에 페이지를 새로 고쳐 확인해 주세요.',
    previousAnalysis: '이번 방문을 앞서 분석한 결과입니다. 다음 분석 결과는 도착하지 않았습니다.',
    notArrived: '이 부분은 도착하지 않았습니다. 나중에 페이지를 새로 고쳐 확인해 주세요.',
    notBeforeEnd: '이 부분이 도착하기 전에 방문이 끝났습니다.',
    ms: (value: string) => `${value}ms`,
  },
  missing: {
    unsupported: '이 브라우저는 이 측정을 지원하지 않습니다.',
    blocked: '브라우저나 확장 프로그램이 이 측정을 막았습니다.',
    consent: '동의하지 않은 수준의 측정이라 수집하지 않았습니다.',
    unavailable: '이 배포 환경에서는 관측할 수 없습니다.',
    error: '측정에 실패했습니다.',
  },
  intro: {
    title: '사이트가 보는 나',
    lede: '웹사이트를 여는 순간 사이트는 아래 정보를 읽을 수 있습니다. 자바스크립트가 실행되기 전의 네트워크 연결부터 브라우저가 글자를 그리는 방식까지입니다. Nunchi는 이를 공개적으로 수집해 모두 보여 주고, 무엇이 드러나는지 설명합니다.',
    sampleBanner: (persona: string) =>
      `샘플 데이터입니다. 이 페이지는 Nunchi 서버에 연결되어 있지 않아, 아래 값은 내 브라우저가 아니라 샘플 브라우저(${persona})로 만든 것입니다.`,
    samplePicker: '샘플 브라우저',
    statusCollecting: (done: string, pending: string) =>
      `수집 중입니다. 완료: ${done}. 진행 중: ${pending}.`,
    statusDone: '모든 결과가 도착했습니다.',
    statusWaiting: (time: string) =>
      `서버가 바빠 이 페이지에 기다려 달라고 했습니다. ${time}에 다시 시도합니다.`,
    statusPartial: (pending: string) => `일부 결과가 도착하지 않았습니다: ${pending}.`,
    statusNotAnalysed: (pending: string) =>
      `아직 분석하지 않았습니다: ${pending}. 나중에 페이지를 새로 고쳐 확인해 주세요.`,
    statusPrevious: (layers: string) =>
      `이번 방문을 앞서 분석한 결과입니다: ${layers}. 다음 분석 결과는 아직 도착하지 않았습니다. 나중에 페이지를 새로 고쳐 확인해 주세요.`,
    statusError: '결과를 불러오지 못했습니다. 페이지를 새로 고쳐 다시 시도해 주세요.',
    statusFailed: '서버가 오류로 응답했습니다. 페이지를 새로 고쳐 다시 시도해 주세요.',
    statusOffline:
      '서버에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 페이지를 새로 고쳐 다시 시도해 주세요.',
    statusBusy: (seconds: string) =>
      `서버가 바쁩니다. ${seconds}초 뒤에 페이지를 새로 고쳐 다시 시도해 주세요.`,
  },
  personas: {
    'windows-chrome': 'Windows의 Chrome',
    'macos-safari': 'macOS의 Safari',
    'linux-firefox': 'Linux의 Firefox',
    'android-chrome': 'Android의 Chrome',
    'ios-safari': 'iPhone의 Safari',
    'brave-vpn': 'VPN을 쓰는 Windows의 Brave',
    'headless-bot': '서버의 헤드리스 Chrome',
    antidetect: '안티디텍트 브라우저',
  },
  layers: {
    network: '네트워크',
    browser: '브라우저',
    verdicts: '판정',
    uniqueness: '고유성',
    adapters: '서비스별 지문',
  },
  trust: {
    title: '내 데이터',
    keptBriefly: (time: string) =>
      `결과를 보여 드리기 위해 서버에 최대 1시간, ${time}까지 보관합니다. 마지막 원본 파일은 그 뒤 약 70분 안에 디스크에서 지워집니다.`,
    deletingSoon:
      '이 방문을 보관하는 한 시간이 지났습니다. 서버가 곧 결과를 삭제하고, 마지막 원본 파일은 약 70분 안에 디스크에서 지워집니다.',
    sampleNote:
      '샘플 모드에서는 이 설정을 흉내만 내며, 어떤 정보도 브라우저 밖으로 나가지 않습니다.',
    contributing: (date: string) => `${date}까지 이 결과를 연구 데이터셋에 기여합니다.`,
    revisitKept: (time: string) => `재방문 테스트를 위해 ${time}까지 내 지문을 보관합니다.`,
    earlier: (_count: number, formatted: string, date: string) =>
      `이전 방문 ${formatted}회에서 기여한 결과가 ${date}까지 연구 데이터셋에 있습니다.`,
    contributingLastListed: (date: string, withdraw: string, del: string) =>
      `서버가 마지막으로 알려 준 바로는 이 방문의 결과가 ${date}까지 연구 데이터셋에 보관됩니다. 그 뒤로 달라졌을 수 있습니다. 이 브라우저의 쿠키가 아직 닿는다면 ‘${withdraw}’나 ‘${del}’로 없앨 수 있습니다.`,
    earlierLastListed: (_count: number, formatted: string, date: string) =>
      `서버가 마지막으로 알려 준 바로는 이전 방문 ${formatted}회에서 기여한 결과가 ${date}까지 연구 데이터셋에 있습니다. 그 뒤로 달라졌을 수 있습니다.`,
    withdraw: '내 기여 모두 철회',
    withdrawn:
      '철회했습니다. 이 브라우저의 쿠키로 닿는 기여분은 이전 방문을 포함해 연구 데이터셋에 남아 있지 않습니다. 전에 지운 쿠키로 기여한 결과는 30일이 끝날 때까지 남습니다.',
    contributeLabel: '이 결과를 연구 데이터셋에 기여하기',
    contributeHint:
      '선택 사항입니다. 기여하면 원본 결과를 30일 동안 보관하고, 데이터셋이 같은 브라우저를 한 번만 세도록 오래 유지되는 쿠키를 하나 저장합니다. 나중에 이 페이지가 내 기여분을 찾는 데도 이 쿠키를 쓰므로, 쿠키가 있는 동안에는 언제든 여기에서 철회하거나 삭제할 수 있습니다. 이 사이트의 쿠키를 지우면 기여분은 30일이 끝날 때까지 남습니다.',
    delete: '내 결과 삭제',
    deleteConfirm: '지금 삭제',
    deleteCancel: '그대로 두기',
    deleteQuestion:
      '이 브라우저의 쿠키로 닿는 서버의 데이터, 곧 이 방문과 이전 방문에서 기여한 결과를 모두 삭제할까요?',
    deleted:
      '삭제했습니다. 이 브라우저의 쿠키로 닿은 서버의 데이터는 이제 이 페이지로도 API로도 읽을 수 없고, 마지막 원본 파일은 약 70분 안에 디스크에서 지워집니다. 쿠키를 지웠거나 차단해서 닿지 않은 데이터는 나중에 만료됩니다. 방문은 한 시간, 기여분은 30일이 끝날 때입니다.',
    failed: '처리하지 못했습니다. 다시 시도해 주세요.',
    // The particles follow the current labels: ‘내 기여 모두 철회’로, ‘내 결과 삭제’로.
    contributeUnconfirmed: (again: boolean, del: string) =>
      `결과가 기여되었다는 확인을 받지 못했습니다. 기여되었을 수 있으며, 그렇다면 30일 동안 보관됩니다. ${again ? '다시 시도하거나 ' : ''}‘${del}’로 이 브라우저의 쿠키가 닿는 데이터를 삭제할 수 있습니다.`,
    withdrawUnconfirmed: (again: boolean, withdraw: string | null, del: string) =>
      `기여가 철회되었다는 확인을 받지 못했습니다. 기여한 결과가 아직 연구 데이터셋에 남아 있을 수 있습니다. ${withdraw ? `‘${withdraw}’로 다시 시도하거나 ` : again ? '다시 시도하거나 ' : ''}‘${del}’로 이 브라우저의 쿠키가 닿는 데이터를 삭제할 수 있습니다.`,
    deleteUnconfirmed: (del: string) =>
      `결과가 삭제되었다는 확인을 받지 못했습니다. 서버에 아직 남아 있을 수 있습니다. ‘${del}’로 다시 시도해 이 브라우저의 쿠키가 닿는 데이터를 삭제할 수 있습니다.`,
    stoppedElsewhere:
      '다른 탭에서 이 방문의 삭제를 요청해 이 페이지는 멈췄습니다. 내 브라우저에 대해 더는 아무것도 보내지 않습니다.',
    ended: '삭제를 요청해 이 방문이 끝났습니다. 새 방문을 시작하려면 페이지를 새로 고치세요.',
    endedUnreached:
      '이 브라우저의 쿠키로는 서버에서 이 방문을 찾을 수 없습니다. 방문이 삭제되었거나 보관 기간이 끝났을 수 있습니다. 쿠키를 지웠거나 차단한 경우라면 방문은 한 시간, 기여분은 30일이 끝날 때 만료됩니다. 새 방문을 시작하려면 페이지를 새로 고치세요.',
    withdrawUnreached:
      '철회할 수 있는 것이 없습니다. 이 브라우저의 쿠키로는 더 이상 서버의 어떤 데이터에도 닿지 않습니다. 쿠키를 지웠다면 그 쿠키로 기여한 결과는 30일이 끝날 때까지 연구 데이터셋에 남습니다.',
    source: '서버 코드 보기',
    noThirdParty: '이 페이지에서는 제3자 스크립트·폰트·분석 도구가 실행되지 않습니다.',
  },
  network: {
    title: '네트워크: 연결이 드러내는 것',
    lede: '자바스크립트가 실행되기 전에 서버가 보는 정보이며, 브라우저 설정으로 끌 수 없습니다.',
    ip: {
      dataBy: 'IP 데이터:',
      title: '주소와 통신사',
      address: 'IP 주소',
      provider: '네트워크',
      country: '국가',
      connection: '연결 유형',
      reveals: '어디에서, 누구를 거쳐 접속하는지 드러납니다.',
    },
    connection: {
      residential: '가정용 인터넷',
      mobile: '모바일 네트워크',
      business: '기업 네트워크',
      datacenter: '데이터센터·클라우드',
      vpn: 'VPN',
      tor: 'Tor',
      unknown: '알 수 없음',
    },
    tls: {
      title: 'TLS 핸드셰이크 (JA4)',
      version: '제시한 버전',
      offered: '제시한 항목',
      offeredValue: (ciphers: string, extensions: string) =>
        `암호 스위트 ${ciphers}개, 확장 ${extensions}개`,
      alpn: '프로토콜 (ALPN)',
      postQuantum: '양자 내성 키 공유',
      family: '추정',
      reveals:
        '핸드셰이크는 브라우저 네트워크 스택의 서명입니다. User-Agent가 무엇이라 하든 브라우저 계열을 드러냅니다.',
    },
    http2: {
      title: 'HTTP/2 지문',
      settings: 'SETTINGS',
      windowUpdate: 'WINDOW_UPDATE',
      headerOrder: '가상 헤더 순서',
      family: '추정',
      reveals: '브라우저가 HTTP/2 연결을 여는 방식입니다. 값과 순서가 엔진마다 다릅니다.',
    },
    tcp: {
      title: 'TCP: 운영체제 추정',
      guess: '추정',
      ttl: '초기 TTL',
      ttlValue: (initial: string, observed: string, hops: string) =>
        `${initial} (도착 시 ${observed}, 약 ${hops}홉)`,
      mss: '최대 세그먼트 크기',
      window: '윈도 크기',
      p0f: 'p0f 시그니처',
      reveals: '첫 패킷에 운영체제 네트워크 스택의 기본값이 담겨 있습니다.',
    },
    dns: {
      title: 'DNS 리졸버',
      resolver: '리졸버',
      operator: '운영 주체',
      operatorIsp: '통신사 또는 알 수 없는 운영자',
      country: '국가',
      ecs: '내 주소 일부 전달 (ECS)',
      dnssec: 'DNSSEC 검증',
      reveals: '누가 내 대신 도메인을 조회하는지 보여 줍니다. DNS가 새는 VPN은 여기서 드러납니다.',
    },
    webrtc: {
      title: 'WebRTC',
      publicIp: 'WebRTC로 보이는 공인 주소',
      publicIpNone: '수집되지 않음',
      matches: 'HTTP 주소와 같음',
      differs: 'HTTP 주소와 다름',
      local: '로컬 주소',
      localValue: {
        mdns: 'mDNS 이름으로 가려짐',
        'private-ip': '노출됨',
        none: '수집되지 않음',
      },
      reveals: '웹 트래픽이 프록시를 거쳐도 WebRTC는 실제 주소를 드러낼 수 있습니다.',
    },
  },
  browser: {
    title: '브라우저: 어떤 스크립트든 읽는 것',
    lede: '어떤 페이지든 묻지 않고 읽을 수 있습니다. 하나하나는 흔하지만, 합치면 고유한 경우가 많습니다.',
    environment: {
      title: '브라우저와 시스템',
      browser: '브라우저',
      os: '운영체제',
      languages: '언어',
      timeZone: '시간대',
      screen: '화면',
      screenValue: (w: string, h: string, aw: string, ah: string, dpr: string) =>
        `${w} × ${h}, 사용 가능 영역 ${aw} × ${ah}, 픽셀 비율 ${dpr}`,
      cpu: 'CPU 스레드',
      memory: '메모리',
      memoryValue: (gb: string) => `${gb}GB 이상`,
      userAgent: 'User-Agent',
    },
    fonts: {
      title: '설치된 폰트',
      found: (found: string, tested: string) => `확인한 폰트 ${tested}개 중 ${found}개 있음`,
      reveals: '폰트에는 운영체제, 언어 팩, 설치한 소프트웨어가 반영됩니다.',
    },
    gpu: {
      title: '그래픽 (GPU)',
      vendor: 'WebGL 제조사',
      renderer: 'WebGL 렌더러',
      webgpu: 'WebGPU 어댑터',
      webgpuNone: '노출되지 않음',
      software: '소프트웨어 렌더링',
      reveals: '렌더러 문자열에 그래픽카드 모델과 드라이버까지 나오는 경우가 많습니다.',
    },
    canvas: {
      title: '캔버스 그리기',
      hash: '기준 그림의 해시',
      variants: '그린 장면',
      noise: '노이즈',
      noiseValue: {
        none: '없음: 매번 같은 그림',
        'per-call': '호출할 때마다 바뀜',
        'per-site': '이 사이트에서만 일정함',
        unknown: '알 수 없음',
      },
      reveals:
        '글자와 도형은 GPU, 드라이버, 폰트 구성에 따라 조금씩 다르게 그려집니다. 노이즈가 있으면 프라이버시 기능이 작동 중이라는 뜻입니다.',
    },
    audio: {
      title: '오디오 처리',
      sum: '렌더링한 샘플의 합',
      hash: '버퍼 해시',
      cpu: 'CPU 종류',
      cpuValue: {
        'x86-nofma': 'FMA 없는 x86/x64',
        'x64-fma': 'FMA 있는 x64',
        'arm-neon': 'ARM (NEON)',
        unknown: '알 수 없음',
      },
      stable: '두 번 실행한 결과가 같음',
      reveals:
        '짧은 무음 신호를 오프라인으로 렌더링하면 CPU와 브라우저의 부동소수점 처리 특성이 드러납니다. 소리는 나지 않습니다.',
    },
    colors: {
      title: 'CSS 시스템 색상',
      count: (shown: string, tested: string) => `시스템 색상 ${tested}개 중 ${shown}개`,
      reveals: '테마 색과 강조 색은 운영체제 설정에서 옵니다.',
    },
  },
  sent: {
    nav: '보낸 정보',
    title: '이 페이지가 내 브라우저에 대해 보낸 것',
    lede: '이 페이지의 스크립트가 서버에 알린 내용을 빠짐없이 그대로 보여 줍니다.',
    status: {
      idle: '아직 아무것도 보내지 않았습니다.',
      collecting: '브라우저를 읽고 있습니다. 값이 모두 모이면 바로 서버로 보냅니다.',
      waiting: (time: string) =>
        `서버가 바빠 이 페이지에 기다려 달라고 했습니다. ${time}에 다시 시도합니다.`,
      sent: '서버가 내 브라우저의 값을 받았다고 확인했습니다.',
      known: '이번 방문에서 먼저 보낸 값이 서버에 있어, 값 없이 짧은 기록만 보냈습니다.',
      declined:
        '내 네트워크에서 온 방문이 많아 서버가 값을 요청하지 않았고, 값은 보내지 않았습니다. 값을 보내려면 나중에 페이지를 새로 고쳐 주세요.',
      'other-tab':
        '다른 탭이, 또는 새로 고치기 전의 이 탭이 조금 전에 내 브라우저의 값을 보냈습니다. 이 페이지는 보내지 않았습니다.',
      unconfirmed:
        '서버가 내 브라우저의 값을 받았다는 확인을 받지 못했습니다. 페이지를 떠나거나 새로 고칠 때 이 탭이 다시 보낼 수 있습니다. ‘내 결과 삭제’를 누르면 보내지 않습니다.',
      refused: '서버가 내 브라우저의 값을 받지 않아 결과에 들어 있지 않습니다.',
      stopped: '이 페이지는 멈췄습니다. 내 브라우저에 대해 더는 아무것도 보내지 않습니다.',
      failed: '브라우저의 값을 읽거나 보내지 못했습니다. 페이지를 새로 고쳐 다시 시도해 주세요.',
      sample:
        '샘플 데이터입니다. 내 브라우저에서 읽거나 보낸 것은 없습니다. 아래는 샘플 브라우저라면 보냈을 내용입니다.',
    },
    plan: (size: string) => `어떤 값이 필요한지 묻는 요약 (${size})`,
    payload: (_count: number, formatted: string, size: string) =>
      `내 브라우저의 값: 측정 ${formatted}개 (${size})`,
    record: (size: string) => `측정값이 없는 짧은 기록 (${size})`,
    probes: (formatted: string) => `서버가 요청한 시험 연결 (브라우저가 알려 준 것 ${formatted}개)`,
    answer: {
      pending: '보내는 중',
      accepted: '서버가 받음',
      refused: '서버가 받지 않음',
      none: '응답 없음',
    },
    tests:
      '서버는 시험 연결을 요청할 수 있습니다. 시험이 끝나면 브라우저가 이 페이지에 알려 준 것이 목록에 나옵니다. 이 연결로 서버는 내가 접속하는 주소와 이름을 조회하는 서버의 주소를 알게 됩니다. 시험용 스타일시트는 브라우저에 없는 글꼴, 내가 고른 색 구성표, 브라우저가 지원하는 CSS 기능 등 답 하나마다 파일을 하나씩 불러오게 하고, 서버는 그 요청을 보고 답을 알게 됩니다. 서버의 주소가 이 페이지와 다르면 그 요청을 다 알려 주지 않는 브라우저도 있습니다.',
    others:
      '이 페이지의 그 밖의 요청은 방문을 열고, 이 결과를 받아 오고, 버튼으로 요청한 일을 처리합니다. 모든 요청에 드러나는 정보 말고는 브라우저에 대해 아무것도 담지 않으며, 그 정보는 네트워크 항목에 있습니다.',
  },
  verdicts: {
    title: '판정과 근거',
    lede: 'Nunchi는 모든 계층을 서로 대조합니다. 판정마다 작동한 규칙과 비교한 신호를 함께 보여 줍니다.',
    kinds: {
      bot: '봇·자동화',
      spoofing: '위조·안티디텍트 브라우저',
      privacy: '프라이버시 도구',
    },
    outcome: {
      detected: '탐지됨',
      suspected: '의심됨',
      'not-detected': '탐지되지 않음',
      unknown: '알 수 없음',
    },
    confidence: (percent: string) => `신뢰도 ${percent}`,
    noEvidence: '작동한 규칙이 없습니다.',
    notChecked: '확인할 수 있는 규칙이 하나도 없어 어느 쪽으로도 판단할 수 없습니다.',
    evidenceTitle: '근거',
    severity: { info: '참고', low: '낮음', medium: '중간', high: '높음' },
    privacyNote:
      '프라이버시 도구를 쓰는 것 자체는 의심할 일이 아닙니다. 다만 다른 방문자와 달라 보이게 만들기는 합니다.',
    labels: {
      webdriver: 'WebDriver 자동화',
      'headless-chrome': '헤드리스 Chrome',
      datacenter: '데이터센터 주소',
      'virtual-machine': '가상 머신',
      vpn: 'VPN',
      proxy: '프록시',
      tor: 'Tor',
      'brave-farbling': 'Brave 지문 무작위화',
      'firefox-fpp': 'Firefox 지문 보호',
      'firefox-rfp': 'Firefox resistFingerprinting',
      'safari-afp': 'Safari 고급 지문 보호',
      'antidetect-browser': '안티디텍트 브라우저',
    },
  },
  uniqueness: {
    title: '내 브라우저는 얼마나 고유할까?',
    tooFew:
      '아직 기여가 부족합니다. 연구 데이터셋에 같은 운영체제의 브라우저가 너무 적어 내 브라우저와 비교할 수 없습니다.',
    nothingToCompare:
      '비교할 값이 없습니다. 결과에 네트워크 값만 있고 내 브라우저의 값이 없습니다.',
    oneIn: (n: string) => `${n}명 중 1명`,
    matchesNone: (n: string, os: string) =>
      `표본의 ${os} 브라우저 ${n}개 중 내 지문과 똑같은 것은 없습니다.`,
    matchesSome: (n: string, os: string, k: string) =>
      `표본의 ${os} 브라우저 ${n}개 중 ${k}개가 내 지문과 똑같습니다.`,
    sample: (n: string, os: string, label: string, from: string, to: string) =>
      `표본: ${os} 브라우저 ${n}개 (${label}, ${from}~${to}), 브라우저마다 한 번씩 셈.`,
    caveat:
      '표본이 작으면 고유성이 과장됩니다. Firefox 사용자 2,500만 명을 분석한 Mozilla 연구에서도 고유 비율은 약 400만 명을 넘어서야 안정됐습니다.',
    compared: (fingerprint: string, algorithm: string) =>
      `비교 대상: ${fingerprint} 식별자 (${algorithm}).`,
    cohortsTitle: '운영체제별',
    cohortsCaption: '고유성은 운영체제마다 다르므로 따로 측정합니다. 내 운영체제를 표시했습니다.',
    colOs: '운영체제',
    colSample: '표본 브라우저 수',
    colUnique: '고유한 지문 비율',
    colPair: '무작위 두 브라우저가 같을 확률',
    pairOneIn: (n: string) => `${n}쌍 중 1쌍`,
    noPair: (pairs: string) => `${pairs}쌍 중 같은 쌍 없음`,
    you: '나',
    rarestTitle: '나를 드러내는 신호',
    rarestCaption:
      '신호별로 내 값이 내 운영체제 표본에서 얼마나 드문지 보여 줍니다. 막대는 식별 비트(N의 log₂)입니다.',
    bits: (n: string) => `${n}비트`,
    share: {
      title: '카드 공유하기',
      save: '이미지 저장',
      share: '공유',
      copyLink: '링크 복사',
      text: (oneIn: string, os: string) =>
        `내 브라우저 지문은 ${os} 브라우저 ${oneIn}개 중 1개꼴로 드뭅니다. 당신의 브라우저는 무엇을 드러내고 있을까요?`,
      note: '링크와 이미지에는 운영체제와 반올림한 수치만 담기며, 지문은 담기지 않습니다.',
      cta: '사이트가 나에 대해 보는 것 확인하기',
      saved: '이미지를 저장했습니다.',
      failed: '이 브라우저에서는 공유하지 못했습니다.',
    },
  },
  adapters: {
    title: '한 번의 방문, 여러 지문',
    lede: '같은 원시 신호를 다른 라이브러리와 서비스가 쓰는 알고리즘으로 계산한 값입니다.',
    grade: { A: 'A등급', B: 'B등급', C: 'C등급' },
    gradeExplain: {
      A: '정확 재현: 공개 알고리즘을 그대로 구현하고 실제 라이브러리 출력과 대조했습니다.',
      B: '모델: 연구로 공개된 측정 집합의 해시입니다. 벤더의 실제 ID가 아닙니다.',
      C: '모델: 관찰된 벤더의 매칭 동작을 모사했습니다. 벤더의 실제 ID가 아닙니다.',
    },
    disclaimer: {
      B: '공개 연구 기반 측정 집합 모델이며 실제 벤더 ID가 아님',
      C: '공개 연구 기반 매칭 동작 모델이며 실제 벤더 ID가 아님',
    },
    layer: { client: '브라우저 라이브러리', network: '네트워크', model: '연구 모델' },
    components: (n: string) => `구성 요소 ${n}개`,
    missing: (signals: string) => `계산하지 못함: ${signals} 없음.`,
    notIssued: '연구 데이터셋에 기여할 때만 저장하는 장기 쿠키가 필요합니다.',
  },
  revisit: {
    title: '다시 오면 알아볼까?',
    lede: '시크릿 창에서, 또는 VPN을 켠 뒤 이 페이지를 다시 열어 보세요. 쿠키 없이 지문만으로 두 방문이 연결되는지 바로 보여 드립니다.',
    start: '테스트 시작',
    starting: '시작하는 중…',
    explain:
      '시작하면 두 번째 방문과 비교할 수 있도록 지금의 지문을 서버에 15분 동안 보관합니다. 링크에는 어떤 지문과 비교할지 알려 주는 무작위 테스트 번호만 들어 있고, 판정에는 지문만 씁니다.',
    linkLabel: '테스트 링크',
    instructions:
      '링크를 시크릿 창(Ctrl+Shift+N, Mac은 ⌘+Shift+N)에서 열거나, VPN을 켠 뒤 여기에서 열어 보세요.',
    savedUntil: (time: string) =>
      `이 테스트를 위해 ${time}까지 내 지문을 보관합니다. 새 테스트를 시작하면 이 테스트를 대신하고, 내 결과를 삭제하면 함께 지웁니다.`,
    hide: '링크 숨기기',
    resultTitle: '재방문 테스트 결과',
    outcome: {
      'same-visitor': '알아봤습니다: 같은 방문자',
      'probable-link': '같은 방문자일 가능성이 높습니다',
      'new-visitor': '연결되지 않았습니다: 새 방문자로 보입니다',
    },
    outcomeExplain: {
      'same-visitor':
        '두 방문의 브라우저 지문이 같아서, 사이트는 쿠키 없이도 나를 알아볼 수 있습니다.',
      'probable-link':
        '브라우저 지문은 달라졌지만 기기 지문이 같아서, 사이트가 두 방문을 연결할 가능성이 높습니다.',
      'new-visitor': '브라우저 지문도 기기 지문도 일치하지 않아, 두 방문이 서로 무관해 보입니다.',
    },
    layer: {
      browserFP: '브라우저 지문',
      deviceFP: '기기 지문',
      networkFP: '네트워크 지문',
    },
    match: { same: '같음', different: '다름', unknown: '비교할 수 없음' },
    score: (score: string, high: string, low: string) =>
      `일치 점수 ${score}. ${high} 이상이면 사이트는 같은 방문자로, ${low} 미만이면 새 방문자로 봅니다.`,
    elapsed: (seconds: string) => `첫 방문 ${seconds}초 뒤.`,
    changedTitle: '두 방문 사이에 달라진 것',
    changed: {
      ip: 'IP 주소 바뀜',
      ipPrefix: '네트워크 대역(/24) 바뀜',
      storageCleared: '쿠키·저장소가 비어 있었음',
      privateMode: '시크릿 창 감지',
      userAgent: 'User-Agent 바뀜',
    },
    matchedTitle: '일치한 신호',
    differingTitle: '달라진 신호',
    expired: '테스트 시간이 지났습니다. 이 페이지에서 새로 시작해 주세요.',
    notFound: '테스트가 더 이상 없습니다. 이 페이지에서 새로 시작해 주세요.',
    expiredReload: '테스트 시간이 지났습니다. 새로 시작하려면 페이지를 새로 고쳐 주세요.',
    notFoundReload: '테스트가 더 이상 없습니다. 새로 시작하려면 페이지를 새로 고쳐 주세요.',
    startNotReady:
      '아직 지문이 준비되지 않았습니다. 위 결과가 모두 나온 뒤에 테스트를 시작해 주세요.',
    checkNotReady:
      '이번 방문의 지문이 아직 준비되지 않아 비교할 수 없습니다. 결과가 나온 뒤 페이지를 새로 고쳐 주세요.',
    failed: '비교 결과를 불러오지 못했습니다.',
  },
  ali: {
    title: '연구 모드: 무음 오디오 지문',
    tier: 'T4 · 연구 전용',
    lede: '2026년 8월, 한 대형 온라인 쇼핑몰의 사기 방지 스크립트가 무음 오디오로 방문자 지문을 수집한 사실이 드러났습니다. 오디오 컨텍스트를 닫지 않아 블루투스 헤드셋이 컴퓨터에 묶여 있었습니다. 이 재현은 공개된 그래프(톱니파 오실레이터 → 분석기 → 스크립트 프로세서 → 음소거 게인)를 그대로 만들고, 주파수 프레임을 한 번 읽은 뒤 모두 멈추고 닫습니다.',
    sources: '공개된 분석',
    firefox:
      'Firefox에서는 이 값이 CPU 종류별 3가지(FMA 없는 x86/x64, FMA 있는 x64, ARM NEON) 중 하나로 수렴합니다. Firefox 118부터 Web Audio 출력을 상수로 만들었고, Firefox 사용자의 99.24%가 이 세 값 중 하나입니다.',
    youAreOnFirefox: '지금 Firefox를 쓰고 있으니 세 값 중 하나가 나올 것입니다.',
    consent:
      '연구 모드 재현을 실행하겠습니다. 실행마다 최대 1초 동안 live 오디오 컨텍스트를 열고, 들리는 소리는 내지 않으며, 끝나면 바로 닫습니다.',
    run: (runs: string) => `재현 ${runs}번 실행`,
    running: (run: string, runs: string) => `${runs}번 중 ${run}번째 실행 중…`,
    needsConsent: '연구 모드를 쓰려면 위 확인란을 선택하세요.',
    unsupported: '이 브라우저는 재현에 필요한 Web Audio 기능을 지원하지 않습니다.',
    failed: (message: string) => `재현에 실패했습니다: ${message}`,
    colRun: '실행',
    colHash: '주파수 프레임 해시',
    colTime: '첫 프레임까지',
    colRate: '샘플레이트',
    colState: '실행 후 오디오 컨텍스트',
    timedOut: '1초 안에 프레임 없음',
    closed: '닫힘',
    notClosed: '열려 있음',
    noValue: '1초 안에 값을 낸 실행이 없어 비교할 값이 없습니다.',
    oneValue: (runs: string) => `${runs}번 중 한 번만 1초 안에 값을 내서 비교할 값이 없습니다.`,
    someValues: (count: string, runs: string) =>
      `${runs}번 중 ${count}번이 1초 안에 값을 냈습니다.`,
    agree: '모든 실행의 값이 같습니다.',
    agreeSome: '그 값들은 모두 같습니다.',
    disagree:
      '실행마다 값이 다릅니다. 주파수 기반 오디오 값은 많은 브라우저에서 흔들리며, 이 방식이 사람을 잘 식별하지 못하는 이유 중 하나입니다.',
    chartTitle: '마지막 실행의 주파수 프레임',
    chartSummary: (bins: string, peak: string, min: string, max: string) =>
      `주파수 구간 ${bins}개. 가장 강한 곳은 ${peak}Hz, 세기는 ${min}~${max}dB.`,
    chartX: '주파수 (Hz)',
    chartY: '세기 (dB)',
    raw: '마지막 실행의 모든 값 보기',
    latency: (latency: string, state: string) =>
      `baseLatency ${latency}초, 시작 시 상태: ${state}.`,
    local: '이 테스트의 어떤 값도 브라우저 밖으로 나가지 않습니다.',
  },
  footer: {
    license: 'Nunchi는 Apache License 2.0을 따르는 오픈소스입니다.',
    repository: '소스 코드',
    registry: (version: string) => `신호 레지스트리 ${version}`,
    evidence: (files: string) => `파일 ${files}개로 된 증거 번들의 Merkle 루트`,
  },
  os: {
    windows: 'Windows',
    macos: 'macOS',
    linux: 'Linux',
    android: 'Android',
    ios: 'iOS',
    ipados: 'iPadOS',
    chromeos: 'ChromeOS',
    other: '기타',
    unknown: '알 수 없음',
    unix: 'Unix 계열 시스템',
  },
  signals: {
    'net.ip.intel': 'IP 정보',
    'net.tls.clienthello': 'TLS 핸드셰이크',
    'net.http2.frames': 'HTTP/2 프레임',
    'net.tcp.syn': 'TCP 핸드셰이크',
    'net.dns.resolver': 'DNS 리졸버',
    'media.ice': 'WebRTC 후보',
    'env.navigator': 'Navigator',
    'env.intl': '로캘·시간대',
    'env.screen': '화면',
    'env.hardware': '하드웨어 정보',
    'render.fonts': '폰트',
    'render.webgl-params': 'WebGL',
    'render.webgpu': 'WebGPU',
    'render.canvas2d': '캔버스',
    'audio.offline.compressor': '오디오',
    'css.system-colors': '시스템 색상',
    'ext.automation': '자동화 흔적',
    'storage.persistence-audit': '저장된 식별자',
  },
  evidence: {
    'ua-os-vs-platform': (p: P) =>
      `User-Agent는 ${p.uaOs}라고 주장하지만 ${p.source ?? '플랫폼 정보'}는 ${p.platformOs}입니다.`,
    'chromium-without-grease': (p: P) =>
      `User-Agent는 ${p.uaBrowser}라고 주장하지만, Chromium이 항상 보내는 GREASE 값이 TLS 핸드셰이크에 없습니다.`,
    'ua-newer-than-features': (p: P) =>
      `User-Agent는 ${p.engine} ${p.uaMajor} 버전이라고 주장하지만 ${p.absentFeature} 기능이 없어 많아야 ${p.maxMajor} 버전입니다.`,
    'ua-older-than-features': (p: P) =>
      `User-Agent는 ${p.engine} ${p.uaMajor} 버전이라고 주장하지만 ${p.minMajor} 버전 이상에만 있는 ${p.presentFeature} 기능이 있습니다.`,
    'pq-key-share-missing': (p: P) =>
      `User-Agent는 Chrome ${p.uaVersion} 버전이라고 주장하지만, Chrome이 131 버전부터 기본으로 보내는 양자 내성 키 공유가 TLS 핸드셰이크에 없습니다.`,
    'h2-pseudo-header-order': (p: P) =>
      `HTTP/2 가상 헤더 순서(${p.observed})가 ${p.engine} 엔진의 순서와 맞지 않습니다(예상: ${p.expected}).`,
    'tcp-ttl-mismatch': (p: P) =>
      `TCP 핸드셰이크는 ${p.tcpOs}처럼 보이는데(초기 TTL ${p.initialTtl}, 도착 시 ${p.ttl}) User-Agent는 ${p.uaOs}라고 주장합니다.`,
    'tunnel-from-hosting': (p: P) =>
      `최대 세그먼트 크기(${p.mss})로 보아 터널을 거친 연결이며, 주소는 호스팅 네트워크${p.asOrg ? `(${p.asOrg})` : ''} 소유입니다.`,
    'timezone-mismatch': (p: P) =>
      `내 시간대(${p.timeZone})를 쓰는 나라는 ${p.timeZoneCountries}인데, IP 주소는 ${p.ipCountry}에 있습니다.`,
    'language-mismatch': (p: P) =>
      `Accept-Language 헤더가 우선하는 언어는 ${p.httpPrimary}이지만, 자바스크립트가 알려 주는 언어는 ${p.jsPrimary}입니다.`,
    'srflx-differs': (p: P) =>
      `WebRTC로 보이는 주소(${p.srflx})가 HTTP 주소(${p.httpIp})와 다릅니다. 프록시나 VPN이 트래픽 일부만 처리하고 있습니다.`,
    'dns-country-mismatch': (p: P) =>
      `DNS 리졸버는 ${p.resolverCountry}에 있는데 연결은 ${p.ipCountry}에서 들어왔습니다.`,
    'context-mismatch': (p: P) => `${p.fields} 값이 실행 컨텍스트(${p.contexts})마다 다릅니다.`,
    'clean-frame-mismatch': (p: P) =>
      `깨끗한 자식 프레임이 ${p.fields} 값을 다르게 보고합니다. 페이지의 값이 조작됐습니다.`,
    'apple-gpu-off-apple': (p: P) =>
      `그래픽 렌더러는 Apple GPU(${p.renderer})인데 User-Agent는 ${p.uaOs}라고 주장합니다.`,
    'direct3d-off-windows': (p: P) =>
      `그래픽 렌더러가 Windows에만 있는 Direct3D를 쓰는데 User-Agent는 ${p.uaOs}라고 주장합니다.`,
    'metal-off-apple': (p: P) =>
      `그래픽 렌더러가 Apple 시스템에만 있는 Metal을 쓰는데 User-Agent는 ${p.uaOs}라고 주장합니다.`,
    'software-renderer': (p: P) =>
      `그래픽을 소프트웨어(${p.renderer})로 렌더링합니다. 서버나 자동화된 브라우저에서 흔한 모습입니다.`,
    'virtual-gpu': (p: P) =>
      `그래픽 어댑터가 가상 장치(${p.gpuVendor})입니다. 브라우저가 가상 머신에서 실행 중입니다.`,
    'gpu-vendor-mismatch': (p: P) =>
      `WebGL은 ${p.webglVendor} GPU라고 보고하지만 WebGPU는 ${p.webgpuVendors}라고 보고합니다.`,
    'foreign-fonts': (p: P) =>
      `폰트가 ${p.uaOs} 시스템과 맞지 않습니다. 없어야 할 폰트: ${p.unexpected ?? '-'}, 있어야 할 폰트 중 없는 것: ${p.missing ?? '-'}.`,
    'cpu-arch-mismatch': (p: P) =>
      `브라우저는 ${p.claimed} CPU라고 주장하지만 오디오·수학 연산 결과는 ${p.measured}에서 나온 것입니다.`,
    'math-engine-mismatch': (p: P) =>
      `수학 함수 결과가 User-Agent가 주장하는 ${p.uaEngine} 엔진이 아니라 ${p.signatureEngines} 엔진의 결과와 같습니다.`,
    'noise-detected': (p: P) =>
      p.scope === 'per-site'
        ? `캔버스나 오디오 출력에 이 사이트에서만 일정한 노이즈가 섞여 있습니다: ${p.indicators}.`
        : p.scope === 'per-call'
          ? `캔버스나 오디오 출력이 호출할 때마다 바뀝니다: ${p.indicators}.`
          : `캔버스나 오디오 출력에 노이즈가 섞여 있습니다: ${p.indicators}.`,
    'screen-geometry-impossible': (p: P) => `보고된 화면 크기가 불가능한 값입니다: ${p.problems}.`,
    'device-geometry-impossible': (p: P) =>
      `${p.model} 기기는 픽셀 비율 ${p.pixelRatio}에서 ${p.screen} 화면을 가질 수 없습니다.`,
    'apple-voices': (p: P) =>
      `음성 합성 목록에 Apple 음성(${p.voices})이 있는데 User-Agent는 ${p.uaOs}라고 주장합니다.`,
    'windows-voices': (p: P) =>
      `음성 합성 목록에 Windows 음성(${p.voices})이 있는데 User-Agent는 ${p.uaOs}라고 주장합니다.`,
    'codec-impossible': (p: P) =>
      `${p.uaOs}에서는 재생할 수 없는 형식(${p.impossible})을 지원한다고 보고합니다.`,
    'automation-detected': (p: P) => `자동화 흔적이 있습니다: ${p.indicators}.`,
    'bot-behavior': (p: P) =>
      `입력이 자동화된 것으로 보입니다: ${p.indicators}${p.untrustedEvents ? ` (신뢰할 수 없는 이벤트 ${p.untrustedEvents}개)` : ''}.`,
    'css-js-mismatch': (p: P) => `CSS 전용 프로브와 자바스크립트의 값이 다릅니다: ${p.mismatched}.`,
    'hosting-asn': (p: P) => `주소가 호스팅 네트워크${p.asOrg ? `(${p.asOrg})` : ''} 소유입니다.`,
    'tor-exit': () => '주소가 Tor 출구 노드입니다.',
    'vpn-list': () => '주소가 VPN 서버 목록에 있습니다.',
    'proxy-list': () => '주소가 공개 프록시 목록에 있습니다.',
    'getters-replaced': (p: P) =>
      `스크립트가 브라우저에 들어 있는 함수를 바꿨습니다(${p.tampered}). 프라이버시 확장 프로그램도 이렇게 합니다.`,
    // rules-v2 (R26–R50, I04–I07).
    'uach-on-non-chromium': (p: P) =>
      `User-Agent는 ${p.engine}인데, Chromium에만 있는 User-Agent Client Hints가 있습니다.`,
    'uach-version-mismatch': (p: P) =>
      `User-Agent는 Chromium ${p.uaMajor}인데, 클라이언트 힌트는 버전 ${p.brandMajor}입니다.`,
    'uach-mobile-mismatch': (p: P) =>
      `User-Agent와 클라이언트 힌트가 모바일 기기인지를 다르게 알려 줍니다(User-Agent: ${p.uaMobile}, 클라이언트 힌트: ${p.uachMobile}).`,
    'sec-ch-ua-mismatch': (p: P) =>
      `Sec-CH-UA 헤더와 자바스크립트의 브랜드가 다릅니다(헤더에만: ${p.headerOnly ?? '없음'}, 자바스크립트에만: ${p.jsOnly ?? '없음'}).`,
    'http-ua-differs': () => '서버에 온 User-Agent 헤더가 자바스크립트가 알려 주는 값과 다릅니다.',
    'vendor-mismatch': (p: P) =>
      `navigator.vendor가 “${p.observed}”인데, ${p.engine} 엔진의 값은 “${p.expected}”입니다.`,
    'product-sub-mismatch': (p: P) =>
      `navigator.productSub가 ${p.observed}인데, ${p.engine} 엔진의 값은 ${p.expected}입니다.`,
    'oscpu-outside-gecko': (p: P) =>
      `Firefox에만 있는 navigator.oscpu가 있는데, User-Agent는 ${p.engine}입니다.`,
    'oscpu-os-mismatch': (p: P) =>
      `navigator.oscpu는 ${p.oscpuOs}인데, User-Agent는 ${p.uaOs}입니다.`,
    'chromium-only-api': (p: P) =>
      `Chromium에만 있는 API(${p.apis})가 있는데, User-Agent는 ${p.engine}입니다.`,
    'mobile-without-touch': (p: P) =>
      `User-Agent는 휴대폰이나 태블릿(${p.uaOs})인데, 터치 지점이 ${p.maxTouchPoints}개입니다.`,
    'mobile-with-fine-pointer': (p: P) =>
      `User-Agent는 ${p.uaOs}인데, 주 포인터가 손가락이 아니라 마우스입니다.`,
    'dpr-resolution-mismatch': (p: P) =>
      `자바스크립트의 픽셀 비율은 ${p.devicePixelRatio}인데, CSS로 재면 ${p.resolutionDppx}입니다.`,
    'color-depth-mismatch': (p: P) =>
      `자바스크립트의 색 깊이는 ${p.colorDepth}비트인데, CSS로 재면 채널마다 ${p.colorBits}비트입니다.`,
    'headless-brand': (p: P) => `클라이언트 힌트에 헤드리스 브라우저 이름이 있습니다: ${p.brands}.`,
    'h2-window-mismatch': (p: P) =>
      `HTTP/2 창 크기 갱신 값(${p.observed})이 ${p.engine} 엔진의 값과 다릅니다(예상 ${p.expected}).`,
    'gecko-with-grease': () =>
      'User-Agent는 Firefox인데, TLS 핸드셰이크에 Firefox가 보내지 않는 GREASE 값이 있습니다.',
    'sec-fetch-missing': (p: P) =>
      `${p.engine} 엔진은 모든 요청에 Sec-Fetch 헤더를 보내는데, 이 요청에는 없습니다.`,
    'client-hints-missing': (p: P) =>
      `User-Agent는 Chromium ${p.uaMajor}인데, 요청에 Sec-CH-UA 헤더가 없습니다.`,
    'pdf-plugins-mismatch': (p: P) =>
      `내장 PDF 뷰어 사용 여부(${p.pdfViewerEnabled})와 플러그인 수(${p.plugins}개)가 맞지 않습니다.`,
    'chrome-object-missing': () =>
      'User-Agent는 데스크톱 Chrome인데, 페이지에 window.chrome 객체가 없습니다.',
    'touch-pointer-mismatch': (p: P) =>
      `터치 지점 수(${p.maxTouchPoints}개)와 CSS의 터치 포인터 여부(${p.anyPointerCoarse})가 맞지 않습니다.`,
    'orientation-mismatch': (p: P) =>
      `화면은 ${p.width} × ${p.height}인데, 방향은 ${p.orientationType}입니다.`,
    'model-outside-android': (p: P) =>
      `Android만 알려 주는 기기 모델이 ${p.platform}에서 클라이언트 힌트에 있습니다.`,
    'unreduced-user-agent': (p: P) =>
      `Chrome ${p.uaMajor} 버전은 User-Agent 일부를 고정하는데, 고정되지 않은 부분이 있습니다: ${p.tokens}.`,
    'tcp-timestamps-on-windows': () =>
      'User-Agent는 Windows인데, TCP 핸드셰이크에 Windows가 보내지 않는 타임스탬프가 있습니다.',
    'tcp-timestamps-missing': (p: P) =>
      `${p.uaOs} 시스템이 늘 보내는 타임스탬프가 TCP 핸드셰이크에 없습니다.`,
    'no-grease-brand': (p: P) =>
      `클라이언트 힌트에 Chromium이 늘 넣는 가짜 브랜드가 없습니다: ${p.brands}.`,
    'full-version-mismatch': (p: P) =>
      `클라이언트 힌트의 전체 버전이 브랜드와 맞지 않습니다: ${p.brands}.`,
    'rfp-standard-values': (p: P) =>
      `Firefox resistFingerprinting의 고정값이 보입니다: ${p.indicators}.`,
    'software-detected': (p: P) => `다른 프로그램과 함께 설치되는 폰트가 있습니다: ${p.fonts}.`,
    'virtual-machine': (p: P) => `그래픽 어댑터가 가상 머신의 것입니다(${p.renderer}).`,
    'remote-desktop': (p: P) =>
      `그래픽 어댑터가 원격 데스크톱의 것입니다(${p.renderer}). 원격 연결로 이 브라우저를 쓰고 있을 수 있습니다.`,
    emulator: (p: P) => `그래픽 렌더러가 휴대폰 에뮬레이터의 것입니다(${p.renderer}).`,
    'layer-contradictions': (p: P) =>
      `안티디텍트 브라우저가 바꾸는 여러 층이 서로 모순됩니다: ${p.rules}.`,
    // 규칙 id로 찾는 I04 문구(자기 문구가 없는 결과용).
    'standardized-values': () => '폰트와 그래픽 렌더러가 지문 보호 기능의 표준값과 같습니다.',
  },
  indicators: {
    webdriver: 'navigator.webdriver가 true',
    'webdriver-redefined': 'navigator.webdriver가 재정의됨',
    'headless-user-agent': 'User-Agent에 HeadlessChrome',
    'automation-globals': '페이지에 자동화 전역 변수',
    'automation-document-markers': '문서에 자동화 표식',
    'notification-permission-mismatch': '알림 권한이 실제 상태와 모순됨',
    'tampered-getters': '조작된 속성 getter',
    cdcProps: 'ChromeDriver 속성',
    'canvas-runs-differ': '캔버스 실행 결과가 다름',
    'canvas-known-answer-deviation': '캔버스가 기준 그림과 다름',
    'canvas-cross-site-differs': '사이트마다 캔버스가 다름',
    'audio-runs-differ': '오디오 실행 결과가 다름',
    'untrusted-events': '신뢰할 수 없는 이벤트',
    'clicks-without-movement': '포인터 이동 없는 클릭',
    'straight-movement': '완전히 직선인 포인터 이동',
    'webgl-renderer-mozilla': '그래픽 렌더러가 “Mozilla”',
    'screen-is-viewport': '화면이 창 크기와 같음',
    'utc-timezone': '시간대가 UTC',
    'standard-core-count': '표준 프로세서 수',
    'no-speech-voices': '음성 목록이 비어 있음',
  },
};

type P = Readonly<Record<string, string | undefined>>;
