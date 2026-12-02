// English messages. The Korean file must provide the same keys (enforced by the Messages type).
// Message functions receive values that are already formatted for the locale.

export const en = {
  meta: {
    title: 'What sites see — Nunchi',
    description:
      'See every signal a website can read about you, from your network connection to how your browser draws text, and how unique the combination is.',
  },
  common: {
    skip: 'Skip to the results',
    brand: 'Nunchi',
    tagline: 'Open-source fingerprinting, every layer, with the evidence',
    languageNav: 'Language',
    onThisPage: 'On this page',
    yes: 'Yes',
    no: 'No',
    unknown: 'Unknown',
    none: 'None',
    copy: 'Copy',
    copied: 'Copied',
    source: 'Source',
    loading: 'Loading…',
    notAvailable: 'Not available',
    ms: (value: string) => `${value} ms`,
  },
  missing: {
    unsupported: 'Your browser does not support this measurement.',
    blocked: 'Your browser or an extension blocked this measurement.',
    consent: 'Not measured: it needs a consent level you have not given.',
    unavailable: 'This deployment cannot observe it.',
    error: 'The measurement failed.',
  },
  intro: {
    title: 'What sites see when you visit',
    lede: 'Every site you open can read what follows, from your network connection before any JavaScript runs to the way your browser draws text. Nunchi collects it openly, shows you all of it and explains what it reveals.',
    sampleBanner: (persona: string) =>
      `Sample data. This page is not connected to a Nunchi server, so the values below were generated for a sample browser (${persona}), not read from yours.`,
    samplePicker: 'Sample browser',
    statusCollecting: (done: string, pending: string) =>
      `Collecting. Ready: ${done}. Still working on: ${pending}.`,
    statusDone: 'All results are in.',
    statusPartial: (pending: string) => `Some results did not arrive: ${pending}.`,
    statusError: 'The results could not be loaded. Reload the page to try again.',
  },
  personas: {
    'windows-chrome': 'Chrome on Windows',
    'macos-safari': 'Safari on macOS',
    'linux-firefox': 'Firefox on Linux',
    'android-chrome': 'Chrome on Android',
    'ios-safari': 'Safari on iPhone',
    'brave-vpn': 'Brave on Windows over a VPN',
    'headless-bot': 'Headless Chrome on a server',
    antidetect: 'Anti-detect browser',
  },
  layers: {
    network: 'Network',
    browser: 'Browser',
    verdicts: 'Verdicts',
    uniqueness: 'Uniqueness',
    adapters: 'Fingerprints',
  },
  trust: {
    title: 'Your data',
    nothingStored:
      'Nothing is stored. Your results live in this page and are gone when you close it.',
    contributing: (date: string) =>
      `You contribute these results to the research dataset until ${date}.`,
    revisitKept: (time: string) => `Your fingerprint is kept until ${time} for the re-visit test.`,
    contributeLabel: 'Contribute these results to the research dataset',
    contributeHint:
      'Optional. Raw results are kept for at most 30 days and you can delete them at any time.',
    delete: 'Delete my results',
    deleteConfirm: 'Delete now',
    deleteCancel: 'Keep them',
    deleteQuestion: 'Delete everything kept about this visit on the server?',
    deleted: 'Deleted. Nothing about this visit is kept on the server.',
    failed: 'That did not work. Please try again.',
    source: 'Read the server code',
    noThirdParty: 'No third-party scripts, fonts or analytics run on this page.',
  },
  network: {
    title: 'Network: what your connection gives away',
    lede: 'The server sees this before any JavaScript runs, and no browser setting turns it off.',
    ip: {
      title: 'Address and provider',
      address: 'IP address',
      provider: 'Network',
      country: 'Country',
      connection: 'Connection',
      reveals: 'Where you connect from, and through whom.',
    },
    connection: {
      residential: 'Home broadband',
      mobile: 'Mobile network',
      business: 'Business network',
      datacenter: 'Data centre or cloud',
      vpn: 'VPN',
      tor: 'Tor',
      unknown: 'Unknown',
    },
    tls: {
      title: 'TLS handshake (JA4)',
      version: 'Version offered',
      offered: 'Offered',
      offeredValue: (ciphers: string, extensions: string) =>
        `${ciphers} cipher suites, ${extensions} extensions`,
      alpn: 'Protocols (ALPN)',
      postQuantum: 'Post-quantum key share',
      family: 'Looks like',
      reveals:
        'The handshake is a signature of your browser’s network stack. It names the browser family whatever the User-Agent says.',
    },
    http2: {
      title: 'HTTP/2 fingerprint',
      settings: 'SETTINGS',
      windowUpdate: 'WINDOW_UPDATE',
      headerOrder: 'Pseudo-header order',
      family: 'Looks like',
      reveals: 'How your browser opens an HTTP/2 connection: values and order differ per engine.',
    },
    tcp: {
      title: 'TCP: operating system guess',
      guess: 'Looks like',
      ttl: 'Initial TTL',
      ttlValue: (initial: string, observed: string, hops: string) =>
        `${initial} (arrived as ${observed}, about ${hops} hops)`,
      mss: 'Maximum segment size',
      window: 'Window size',
      p0f: 'p0f signature',
      reveals: 'Your first packet carries the defaults of your operating system’s network stack.',
    },
    dns: {
      title: 'DNS resolver',
      resolver: 'Resolver',
      operator: 'Operated by',
      operatorIsp: 'Your provider or an unknown operator',
      country: 'Country',
      ecs: 'Shares part of your address (ECS)',
      dnssec: 'Validates DNSSEC',
      reveals: 'Who looks up names for you. A VPN that leaks DNS shows up here.',
    },
    webrtc: {
      title: 'WebRTC',
      publicIp: 'Public address seen through WebRTC',
      publicIpNone: 'None gathered',
      matches: 'Same as the HTTP address',
      differs: 'Differs from the HTTP address',
      local: 'Local addresses',
      localValue: {
        mdns: 'Hidden behind mDNS names',
        'private-ip': 'Exposed',
        none: 'None gathered',
      },
      reveals: 'WebRTC can reveal your address even when a proxy carries your web traffic.',
    },
  },
  browser: {
    title: 'Browser: what any script can read',
    lede: 'Any page can read this without asking. Each item alone is common; together they are often unique.',
    environment: {
      title: 'Browser and system',
      browser: 'Browser',
      os: 'Operating system',
      languages: 'Languages',
      timeZone: 'Time zone',
      screen: 'Screen',
      screenValue: (w: string, h: string, aw: string, ah: string, dpr: string) =>
        `${w} × ${h}, ${aw} × ${ah} available, pixel ratio ${dpr}`,
      cpu: 'CPU threads',
      memory: 'Memory',
      memoryValue: (gb: string) => `${gb} GB or more`,
      userAgent: 'User-Agent',
    },
    fonts: {
      title: 'Installed fonts',
      found: (found: string, tested: string) => `${found} of ${tested} probed fonts found`,
      reveals: 'Fonts reflect your operating system, language packs and installed software.',
    },
    gpu: {
      title: 'Graphics (GPU)',
      vendor: 'WebGL vendor',
      renderer: 'WebGL renderer',
      webgpu: 'WebGPU adapter',
      webgpuNone: 'Not exposed',
      software: 'Software rendering',
      reveals: 'The renderer string often names the exact graphics card and driver.',
    },
    canvas: {
      title: 'Canvas drawing',
      hash: 'Hash of the reference drawing',
      variants: 'Scenes drawn',
      noise: 'Noise',
      noiseValue: {
        none: 'None: the same drawing every time',
        'per-call': 'Changes on every call',
        'per-site': 'Stable on this site only',
        unknown: 'Unknown',
      },
      reveals:
        'Text and shapes render slightly differently per GPU, driver and font stack. Noise means a privacy feature is at work.',
    },
    audio: {
      title: 'Audio processing',
      sum: 'Sum of rendered samples',
      hash: 'Buffer hash',
      cpu: 'CPU class',
      cpuValue: {
        'x86-nofma': 'x86/x64 without FMA',
        'x64-fma': 'x64 with FMA',
        'arm-neon': 'ARM (NEON)',
        unknown: 'Unknown',
      },
      stable: 'Same result on both runs',
      reveals:
        'Rendering a short silent signal offline exposes floating-point details of your CPU and browser. No sound is played.',
    },
    colors: {
      title: 'CSS system colours',
      count: (shown: string, tested: string) => `${shown} of ${tested} system colours`,
      reveals: 'Theme and accent colours come from your operating system settings.',
    },
    raw: 'Show the raw values your browser reported',
    rawNote: 'This is the payload the SDK sends to the server, exactly as collected.',
    rawNone: 'The raw payload is not available.',
  },
  verdicts: {
    title: 'Verdicts and their evidence',
    lede: 'Nunchi checks every layer against the others. Each verdict lists the rules that fired and the signals they compared.',
    kinds: {
      bot: 'Bot or automation',
      spoofing: 'Spoofing or anti-detect browser',
      privacy: 'Privacy tools',
    },
    outcome: {
      detected: 'Detected',
      suspected: 'Suspected',
      'not-detected': 'Not detected',
      unknown: 'Unknown',
    },
    confidence: (percent: string) => `Confidence ${percent}`,
    noEvidence: 'No rule fired.',
    evidenceTitle: 'Evidence',
    severity: { info: 'Note', low: 'Low', medium: 'Medium', high: 'High' },
    privacyNote:
      'Privacy tools are not suspicious. They do, however, make you look different from other visitors.',
    labels: {
      webdriver: 'WebDriver automation',
      'headless-chrome': 'Headless Chrome',
      datacenter: 'Data-centre address',
      vpn: 'VPN',
      proxy: 'Proxy',
      tor: 'Tor',
      'brave-farbling': 'Brave fingerprint randomisation',
      'firefox-fpp': 'Firefox fingerprinting protection',
      'firefox-rfp': 'Firefox resistFingerprinting',
      'safari-afp': 'Safari Advanced Fingerprinting Protection',
      'antidetect-browser': 'Anti-detect browser',
    } as Record<string, string>,
  },
  uniqueness: {
    title: 'How unique is your browser?',
    oneIn: (n: string) => `1 in ${n}`,
    matchesNone: (n: string, os: string) =>
      `None of the ${n} ${os} browsers in the sample has exactly your fingerprint.`,
    matchesSome: (n: string, os: string, k: string) =>
      `${k} of the ${n} ${os} browsers in the sample have exactly your fingerprint.`,
    sample: (n: string, os: string, label: string, from: string, to: string) =>
      `Sample: ${n} ${os} browsers (${label}, ${from} to ${to}), each counted once.`,
    caveat:
      'Small samples overstate uniqueness. In Mozilla’s study of 25 million Firefox users, the share of unique browsers only settled above about 4 million.',
    compared: (fingerprint: string, algorithm: string) =>
      `Compared: the ${fingerprint} identifier (${algorithm}).`,
    cohortsTitle: 'By operating system',
    cohortsCaption:
      'Uniqueness differs by operating system, so each is measured on its own. Your cohort is marked.',
    colOs: 'Operating system',
    colSample: 'Browsers in sample',
    colUnique: 'Unique fingerprints',
    colPair: 'Two random browsers match',
    you: 'you',
    rarestTitle: 'What sets you apart',
    rarestCaption:
      'How rare your value of each signal is in your cohort. Bars show identifying bits (log₂ of N).',
    bits: (n: string) => `${n} bits`,
    share: {
      title: 'Share your card',
      save: 'Save image',
      share: 'Share',
      copyLink: 'Copy link',
      text: (oneIn: string, os: string) =>
        `My browser is 1 in ${oneIn} among ${os} browsers. What does your browser give away?`,
      note: 'The link and image show only your operating system and a rounded figure, never your fingerprint.',
      cta: 'See what sites see about you',
      saved: 'Image saved.',
      failed: 'Sharing did not work in this browser.',
    },
  },
  adapters: {
    title: 'One visit, many fingerprints',
    lede: 'The same raw signals, run through the algorithms that other libraries and services use.',
    grade: { A: 'Grade A', B: 'Grade B', C: 'Grade C' },
    gradeExplain: {
      A: 'Exact: the public algorithm, reproduced and checked against the real library.',
      B: 'Model: a hash of the measurement set published by research. Not the vendor’s real ID.',
      C: 'Model: the vendor’s observed matching behaviour. Not the vendor’s real ID.',
    },
    disclaimer: {
      B: 'Research-based measurement-set model, not the vendor’s actual ID',
      C: 'Research-based matching-behaviour model, not the vendor’s actual ID',
    },
    layer: { client: 'Browser', network: 'Network' },
    components: (n: string) => `${n} components`,
    missing: (signals: string) => `Not computed: missing ${signals}.`,
  },
  revisit: {
    title: 'Would a site recognise you again?',
    lede: 'Open this page again in a private window, or after switching on a VPN, and see right away whether your fingerprint alone links the two visits.',
    start: 'Start the test',
    starting: 'Starting…',
    explain:
      'Starting saves your current fingerprint on the server for 15 minutes so that the second visit can be compared. The link carries only a random test number that tells the server which saved fingerprint to compare with; the verdict itself uses the fingerprint alone.',
    linkLabel: 'Test link',
    instructions:
      'Open the link in a private window (Ctrl+Shift+N, or ⌘+Shift+N on a Mac), or switch on your VPN and open it here.',
    savedUntil: (time: string) => `Your fingerprint is kept until ${time}.`,
    cancel: 'Cancel the test',
    resultTitle: 'Result of your re-visit test',
    outcome: {
      'same-visitor': 'Recognised: same visitor',
      'probable-link': 'Probably the same visitor',
      'new-visitor': 'Not linked: looks like a new visitor',
    },
    score: (score: string, high: string, low: string) =>
      `Match score ${score}. At ${high} or more a site would treat you as the same visitor; below ${low} as a new one.`,
    elapsed: (seconds: string) => `${seconds} seconds after the first visit.`,
    changedTitle: 'What changed between the visits',
    changed: {
      ip: 'IP address changed',
      ipPrefix: 'Network prefix (/24) changed',
      storageCleared: 'Cookies and storage were empty',
      privateMode: 'Private window detected',
      userAgent: 'User-Agent changed',
    },
    matchedTitle: 'Signals that matched',
    differingTitle: 'Signals that differed',
    expired: 'This test has expired. Start a new one on this page.',
    notFound: 'This test no longer exists. Start a new one on this page.',
    failed: 'The comparison could not be loaded.',
  },
  ali: {
    title: 'Research mode: the silent-audio fingerprint',
    tier: 'T4 · research only',
    lede: 'In August 2026 an anti-fraud script on a large online marketplace was found fingerprinting visitors with silent audio. It never closed its audio context, which kept Bluetooth headsets locked to the computer. This replica rebuilds the published graph (a sawtooth oscillator into an analyser, a script processor and a muted gain node), reads one frequency frame, and then stops and closes everything.',
    sources: 'Published analyses',
    firefox:
      'On Firefox the value collapses to one of three, one per CPU type (x86/x64 without FMA, x64 with FMA, ARM NEON): Firefox 118 made Web Audio output constant, and 99.24% of Firefox users get one of those three values.',
    youAreOnFirefox: 'You are using Firefox, so expect one of those three values.',
    consent:
      'I want to run the research-mode replica. It opens a live audio context for at most one second per run, plays nothing audible, and closes it right after.',
    run: (runs: string) => `Run the replica ${runs} times`,
    running: (run: string, runs: string) => `Running ${run} of ${runs}…`,
    needsConsent: 'Tick the box above to enable research mode.',
    unsupported: 'Your browser does not support the Web Audio features this replica needs.',
    failed: (message: string) => `The replica failed: ${message}`,
    colRun: 'Run',
    colHash: 'Frequency-frame hash',
    colTime: 'First frame after',
    colRate: 'Sample rate',
    colState: 'Audio context afterwards',
    timedOut: 'No frame within 1 s',
    closed: 'Closed',
    notClosed: 'Still open',
    agree: 'All runs produced the same value.',
    disagree:
      'The runs disagree. Frequency-based audio values are unstable in many browsers, which is one reason this method identifies people poorly.',
    chartTitle: 'Frequency frame of the last run',
    chartSummary: (bins: string, peak: string, min: string, max: string) =>
      `${bins} frequency bins; strongest at ${peak} Hz; levels from ${min} to ${max} dB.`,
    chartX: 'Frequency (Hz)',
    chartY: 'Level (dB)',
    raw: 'Show all values of the last run',
    latency: (latency: string, state: string) =>
      `baseLatency ${latency} s, state when started: ${state}.`,
    local: 'Nothing from this test leaves your browser.',
  },
  footer: {
    license: 'Nunchi is open source under the Apache License 2.0.',
    repository: 'Source code',
    registry: (version: string) => `Signal registry ${version}`,
    evidence: (files: string) => `Evidence bundle of ${files} files, Merkle root`,
  },
  os: {
    windows: 'Windows',
    macos: 'macOS',
    linux: 'Linux',
    android: 'Android',
    ios: 'iOS',
    ipados: 'iPadOS',
    chromeos: 'ChromeOS',
    other: 'other',
    unknown: 'unknown',
  },
  signals: {
    'net.ip.intel': 'IP intelligence',
    'net.tls.clienthello': 'TLS handshake',
    'net.http2.frames': 'HTTP/2 frames',
    'net.tcp.syn': 'TCP handshake',
    'net.dns.resolver': 'DNS resolver',
    'media.ice': 'WebRTC candidates',
    'env.navigator': 'Navigator',
    'env.intl': 'Locale and time zone',
    'env.screen': 'Screen',
    'env.hardware': 'Hardware hints',
    'render.fonts': 'Fonts',
    'render.webgl-params': 'WebGL',
    'render.webgpu': 'WebGPU',
    'render.canvas2d': 'Canvas',
    'audio.offline.compressor': 'Audio',
    'css.system-colors': 'System colours',
    'ext.automation': 'Automation traces',
    'storage.persistence-audit': 'Stored identifiers',
  } as Record<string, string>,
  rules: {
    'render-noise': (p: { scope: string }): string =>
      p.scope === 'per-site'
        ? 'Canvas or audio output carries noise that is stable on this site only.'
        : 'Canvas or audio output changed between two identical runs: noise is added on every call.',
    'standardized-values': () =>
      'Fonts and the graphics renderer match the standard values of a fingerprinting protection.',
    'timezone-vs-geoip': (p: { timeZone: string; ipCountry: string }) =>
      `Your time zone is ${p.timeZone}, but your IP address is located in ${p.ipCountry}.`,
    'dns-country-vs-ip': (p: { resolverCountry: string; ipCountry: string }) =>
      `Your DNS resolver is in ${p.resolverCountry}, but your connection comes from ${p.ipCountry}.`,
    'small-mss-datacenter': (p: { mss: string; asOrg: string }) =>
      `The maximum segment size ${p.mss} suggests a tunnel, and the address belongs to ${p.asOrg}.`,
    'tcp-ttl-os-vs-ua': (p: { tcpOs: string; ttl: string; uaOs: string }) =>
      `The TCP handshake looks like ${p.tcpOs} (initial TTL ${p.ttl}), but the User-Agent claims ${p.uaOs}.`,
    'automation-traces': (p: { trace: string }) => `Automation trace found: ${p.trace}.`,
    'headless-user-agent': (p: { token: string }) => `The User-Agent contains “${p.token}”.`,
    'software-renderer': (p: { renderer: string }) =>
      `Graphics are rendered in software (${p.renderer}), typical of servers and headless browsers.`,
    'datacenter-ip': (p: { asOrg: string }) =>
      `The address belongs to a hosting provider (${p.asOrg}).`,
    'ua-chrome-without-pq': (p: { uaVersion: string }) =>
      `The User-Agent claims Chrome ${p.uaVersion}, but the TLS handshake offers no post-quantum key share, which Chrome sends by default since version 131.`,
    'webgl-renderer-vs-ua': (p: { renderer: string; uaOs: string }) =>
      `The graphics renderer is ${p.renderer}, which does not fit the claimed ${p.uaOs}.`,
    'fonts-vs-os': (p: { missing: string; unexpected: string; uaOs: string }) =>
      `The fonts do not fit ${p.uaOs}: ${p.missing} is missing and ${p.unexpected} is present.`,
    'webrtc-ip-vs-http-ip': () =>
      'The public address seen through WebRTC differs from the HTTP address: a proxy is in the path.',
  },
};

export type Messages = typeof en;
