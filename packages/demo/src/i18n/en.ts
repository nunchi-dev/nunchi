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
    notReady:
      'Not available yet: the server has not produced this part. Reload the page later to see it.',
    notAnalysed:
      'Not analysed yet, so this says nothing about your browser either way. Reload the page later to see it.',
    previousAnalysis:
      'These results come from an earlier analysis of this visit. The next one has not arrived.',
    notArrived: 'This part did not arrive. Reload the page later to see it.',
    notBeforeEnd: 'This part had not arrived when the visit ended.',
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
    statusWaiting: (time: string) =>
      `The server is busy and asked this page to wait. It tries again at ${time}.`,
    statusPartial: (pending: string) => `Some results did not arrive: ${pending}.`,
    statusNotAnalysed: (pending: string) =>
      `Not analysed yet: ${pending}. Reload the page later to see them.`,
    statusPrevious: (layers: string) =>
      `From an earlier analysis of this visit: ${layers}. The next one has not arrived yet. Reload the page later to see it.`,
    statusError: 'The results could not be loaded. Reload the page to try again.',
    statusFailed: 'The server answered with an error. Reload the page to try again.',
    statusOffline:
      'The server could not be reached. Check your connection, then reload the page to try again.',
    statusBusy: (seconds: string) =>
      `The server is busy. Reload the page in ${seconds} seconds to try again.`,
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
    keptBriefly: (time: string) =>
      `To show you these results, the server keeps them until ${time}, for at most one hour. The last raw files leave its disk within about 70 minutes after that.`,
    deletingSoon:
      "This visit's hour is over: the server deletes the results shortly, and the last raw files leave its disk within about 70 minutes.",
    sampleNote: 'Sample mode: these controls are simulated, and nothing leaves your browser.',
    contributing: (date: string) =>
      `You contribute these results to the research dataset until ${date}.`,
    revisitKept: (time: string) => `Your fingerprint is kept until ${time} for the re-visit test.`,
    earlier: (count: number, formatted: string, date: string) =>
      count === 1
        ? `Results you contributed on an earlier visit are in the research dataset until ${date}.`
        : `Results you contributed on ${formatted} earlier visits are in the research dataset until ${date}.`,
    contributingLastListed: (date: string, withdraw: string, del: string) =>
      `The server last said that it keeps these results in the research dataset until ${date}. That may have changed since. “${withdraw}” or “${del}” removes them if this browser's cookies still reach them.`,
    earlierLastListed: (count: number, formatted: string, date: string) =>
      count === 1
        ? `The server last listed results you contributed on an earlier visit, kept in the research dataset until ${date}. That may have changed since.`
        : `The server last listed results you contributed on ${formatted} earlier visits, kept in the research dataset until ${date}. That may have changed since.`,
    withdraw: 'Withdraw all my contributions',
    withdrawn:
      "Withdrawn. Nothing that this browser's cookies reach is in the research dataset any more, earlier visits included. Anything contributed under cookies cleared before stays until its 30 days end.",
    contributeLabel: 'Contribute these results to the research dataset',
    contributeHint:
      'Optional. Your raw results are then kept for 30 days, and a long-lived cookie lets the dataset count your browser once. That cookie is also how this page finds your contributions later: you can withdraw or delete them here at any time while it exists. If you clear this site’s cookies, they stay until their 30 days end.',
    delete: 'Delete my results',
    deleteConfirm: 'Delete now',
    deleteCancel: 'Keep them',
    deleteQuestion:
      "Delete everything this browser's cookies reach on the server: this visit and everything you contributed on earlier visits?",
    deleted:
      "Deleted. What this browser's cookies reached on the server can no longer be read through this page or the API, and the last raw files leave its disk within about 70 minutes. Anything the cookies did not reach, because they had been cleared or were blocked, expires later: a visit when its hour ends, a contribution when its 30 days end.",
    failed: 'That did not work. Please try again.',
    contributeUnconfirmed: (again: boolean, del: string) =>
      `This page got no confirmation that your results were contributed. They may have been, and would then be kept for 30 days. ${again ? 'Try again, or use' : 'Use'} “${del}” to delete what this browser's cookies reach.`,
    withdrawUnconfirmed: (again: boolean, withdraw: string | null, del: string) =>
      `This page got no confirmation that your contributions were withdrawn. They may still be in the research dataset. ${withdraw ? `Try again with “${withdraw}”, or use` : again ? 'Try again, or use' : 'Use'} “${del}” to delete what this browser's cookies reach.`,
    deleteUnconfirmed: (del: string) =>
      `This page got no confirmation that your results were deleted. The server may still keep them. Try again with “${del}” to delete what this browser's cookies reach.`,
    stoppedElsewhere:
      'You asked in another tab to delete this visit, so this page has stopped: it sends nothing more about your browser.',
    ended: 'This visit ended with your deletion. Reload the page to start a new visit.',
    endedUnreached:
      "The server does not find this visit through this browser's cookies. It may have been deleted or have expired; if the cookies were cleared or blocked instead, the visit expires when its hour ends, and contributions when their 30 days end. Reload the page to start a new visit.",
    withdrawUnreached:
      "Nothing could be withdrawn: this browser's cookies no longer lead to anything on the server. If they were cleared, what you contributed under them stays in the research dataset until its 30 days end.",
    source: 'Read the server code',
    noThirdParty: 'No third-party scripts, fonts or analytics run on this page.',
  },
  network: {
    title: 'Network: what your connection gives away',
    lede: 'The server sees this before any JavaScript runs, and no browser setting turns it off.',
    ip: {
      title: 'Address and provider',
      dataBy: 'IP data:',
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
  },
  sent: {
    nav: 'What was sent',
    title: 'What this page sent about your browser',
    lede: 'Everything the script on this page reported to the server, word for word.',
    status: {
      idle: 'Nothing has been sent yet.',
      collecting: 'Your browser is being read. The values go to the server as soon as they are in.',
      waiting: (time: string) =>
        `The server is busy and asked this page to wait. It tries again at ${time}.`,
      sent: 'The server confirmed that it got your browser’s values.',
      known:
        'The server already had your browser’s values from earlier in this visit, so only a short record without them was sent.',
      declined:
        'Too many visits came from your network, so the server asked for no values and none were sent. Reload the page later to send them.',
      'other-tab':
        'Your browser’s values were sent a moment ago, by another tab or by this one before you reloaded it. This page sent none.',
      unconfirmed:
        'The server did not confirm that it got your browser’s values. This tab may send them again when you leave or reload the page. “Delete my results” stops that.',
      refused: 'The server did not take your browser’s values, so they are not in the results.',
      stopped: 'This page has stopped: it sends nothing more about your browser.',
      failed: 'Your browser’s values could not be read or sent. Reload the page to try again.',
      sample:
        'Sample data: nothing was read from your browser and nothing was sent. This is what a page would send for the sample browser.',
    },
    plan: (size: string) => `A summary that asks which values are needed (${size})`,
    payload: (count: number, formatted: string, size: string) =>
      `The values of your browser: ${formatted} ${count === 1 ? 'measurement' : 'measurements'} (${size})`,
    record: (size: string) => `A short record without measurements (${size})`,
    probes: (formatted: string) =>
      `Test connections the server asked for (your browser lists ${formatted})`,
    answer: {
      pending: 'on its way',
      accepted: 'the server took it',
      refused: 'the server did not take it',
      none: 'no answer',
    },
    tests:
      'The server can ask for test connections. Once they have ended, the list has those that your browser tells this page of. They show the server the addresses that you connect from and look up names through. Its test stylesheet makes your browser load one file for each answer it gives, such as a font it lacks, the colour scheme you chose or a CSS feature it supports, and each of those loads tells the server that answer. When the server has another address than this page, some browsers do not list them all.',
    others:
      'The other requests of this page open the visit, ask for these results and do what you ask for with the buttons. They say nothing about your browser beyond what every request shows, which is under Network.',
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
    notChecked: 'None of its rules could be checked, so this says nothing either way.',
    evidenceTitle: 'Evidence',
    severity: { info: 'Note', low: 'Low', medium: 'Medium', high: 'High' },
    privacyNote:
      'Privacy tools are not suspicious. They do, however, make you look different from other visitors.',
    labels: {
      webdriver: 'WebDriver automation',
      'headless-chrome': 'Headless Chrome',
      datacenter: 'Data-centre address',
      'virtual-machine': 'Virtual machine',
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
    tooFew:
      'Not enough contributions yet: there are too few browsers with your operating system in the research dataset to compare yours with.',
    nothingToCompare:
      'Nothing to compare: the results do not have your browser’s values, only your network’s.',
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
    pairOneIn: (n: string) => `1 in ${n} pairs`,
    noPair: (pairs: string) => `No match among ${pairs} pairs`,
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
    layer: { client: 'Browser library', network: 'Network', model: 'Research model' },
    components: (n: string) => `${n} components`,
    missing: (signals: string) => `Not computed: missing ${signals}.`,
    notIssued:
      'It needs the long-lived cookie, which is set only if you contribute to the research dataset.',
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
    savedUntil: (time: string) =>
      `Your fingerprint is kept for this test until ${time}. Starting a new test replaces it, and deleting your results removes it too.`,
    hide: 'Hide the link',
    resultTitle: 'Result of your re-visit test',
    outcome: {
      'same-visitor': 'Recognised: same visitor',
      'probable-link': 'Probably the same visitor',
      'new-visitor': 'Not linked: looks like a new visitor',
    },
    outcomeExplain: {
      'same-visitor':
        'Your browser fingerprint is the same in both visits, so a site can recognise you without any cookie.',
      'probable-link':
        'Your browser fingerprint changed, but your device fingerprint matched, so a site can probably link the two visits.',
      'new-visitor':
        'Neither your browser nor your device fingerprint matched, so the two visits look unrelated.',
    },
    layer: {
      browserFP: 'Browser fingerprint',
      deviceFP: 'Device fingerprint',
      networkFP: 'Network fingerprint',
    },
    match: { same: 'Same', different: 'Different', unknown: 'Could not be compared' },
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
    expiredReload: 'This test has expired. To start a new one, reload the page.',
    notFoundReload: 'This test no longer exists. To start a new one, reload the page.',
    startNotReady:
      'Your fingerprint is not ready yet. Wait until the results above are in, then start the test.',
    checkNotReady:
      "This visit's fingerprint is not ready yet, so it cannot be compared. Reload the page once the results are in.",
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
    noValue: 'No run produced a value within 1 s, so there is nothing to compare.',
    oneValue: (runs: string) =>
      `Only one of the ${runs} runs produced a value within 1 s, so there is nothing to compare it with.`,
    someValues: (count: string, runs: string) =>
      `${count} of the ${runs} runs produced a value within 1 s.`,
    agree: 'All runs produced the same value.',
    agreeSome: 'Those values are the same.',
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
    unix: 'a Unix-like system',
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
  // Evidence explanations keyed by W5's `finding` (unique across rules) or, as a fallback, by
  // `ruleId`. Parameters arrive formatted for the locale; optional ones may be undefined.
  evidence: {
    'ua-os-vs-platform': (p: P) =>
      `The User-Agent claims ${p.uaOs}, but ${p.source ?? 'the platform'} reports ${p.platformOs}.`,
    'chromium-without-grease': (p: P) =>
      `The User-Agent claims ${p.uaBrowser}, but the TLS handshake has none of the GREASE values Chromium always sends.`,
    'ua-newer-than-features': (p: P) =>
      `The User-Agent claims ${p.engine} ${p.uaMajor}, but the browser lacks ${p.absentFeature}, so it is version ${p.maxMajor} at most.`,
    'ua-older-than-features': (p: P) =>
      `The User-Agent claims ${p.engine} ${p.uaMajor}, but the browser has ${p.presentFeature}, which needs version ${p.minMajor} or later.`,
    'pq-key-share-missing': (p: P) =>
      `The User-Agent claims Chrome ${p.uaVersion}, but the TLS handshake offers no post-quantum key share, which Chrome sends by default since version 131.`,
    'h2-pseudo-header-order': (p: P) =>
      `The HTTP/2 pseudo-header order ${p.observed} does not match ${p.engine} (expected ${p.expected}).`,
    'tcp-ttl-mismatch': (p: P) =>
      `The TCP handshake looks like ${p.tcpOs} (initial TTL ${p.initialTtl}, received ${p.ttl}), but the User-Agent claims ${p.uaOs}.`,
    'tunnel-from-hosting': (p: P) =>
      `The maximum segment size ${p.mss} points to a tunnel, and the address belongs to a hosting network${p.asOrg ? ` (${p.asOrg})` : ''}.`,
    'timezone-mismatch': (p: P) =>
      `The countries that use your time zone (${p.timeZone}) are ${p.timeZoneCountries}, but your IP address is in ${p.ipCountry}.`,
    'language-mismatch': (p: P) =>
      `The Accept-Language header prefers ${p.httpPrimary}, but JavaScript reports ${p.jsPrimary}.`,
    'srflx-differs': (p: P) =>
      `WebRTC reveals ${p.srflx}, which differs from the HTTP address ${p.httpIp}: a proxy or VPN carries only part of your traffic.`,
    'dns-country-mismatch': (p: P) =>
      `Your DNS resolver is in ${p.resolverCountry}, but your connection comes from ${p.ipCountry}.`,
    'context-mismatch': (p: P) => `Values of ${p.fields} differ between ${p.contexts}.`,
    'clean-frame-mismatch': (p: P) =>
      `A clean child frame reports other values for ${p.fields}: the page's own values were altered.`,
    'apple-gpu-off-apple': (p: P) =>
      `The graphics renderer is an Apple GPU (${p.renderer}), but the User-Agent claims ${p.uaOs}.`,
    'direct3d-off-windows': (p: P) =>
      `The graphics renderer uses Direct3D, which exists only on Windows, but the User-Agent claims ${p.uaOs}.`,
    'metal-off-apple': (p: P) =>
      `The graphics renderer uses Metal, which exists only on Apple systems, but the User-Agent claims ${p.uaOs}.`,
    'software-renderer': (p: P) =>
      `Graphics are rendered in software (${p.renderer}), typical of servers and automated browsers.`,
    'virtual-gpu': (p: P) =>
      `The graphics adapter is virtual (${p.gpuVendor}): the browser runs in a virtual machine.`,
    'gpu-vendor-mismatch': (p: P) =>
      `WebGL reports a ${p.webglVendor} GPU, but WebGPU reports ${p.webgpuVendors}.`,
    'foreign-fonts': (p: P) =>
      `The fonts do not fit ${p.uaOs}: ${p.missing ?? 'expected fonts'} missing, ${p.unexpected ?? 'other fonts'} present.`,
    'cpu-arch-mismatch': (p: P) =>
      `The browser claims a ${p.claimed} CPU, but its audio and math results come from ${p.measured}.`,
    'math-engine-mismatch': (p: P) =>
      `Math results match ${p.signatureEngines}, not ${p.uaEngine} as the User-Agent claims.`,
    'noise-detected': (p: P) =>
      p.scope === 'per-site'
        ? `Canvas or audio output carries noise that is stable on this site only: ${p.indicators}.`
        : p.scope === 'per-call'
          ? `Canvas or audio output changes on every call: ${p.indicators}.`
          : `Canvas or audio output carries noise: ${p.indicators}.`,
    'screen-geometry-impossible': (p: P) =>
      `The reported screen geometry is impossible: ${p.problems}.`,
    'device-geometry-impossible': (p: P) =>
      `A ${p.model} cannot have a ${p.screen} screen at pixel ratio ${p.pixelRatio}.`,
    'apple-voices': (p: P) =>
      `The speech voices include Apple voices (${p.voices}), but the User-Agent claims ${p.uaOs}.`,
    'windows-voices': (p: P) =>
      `The speech voices include Windows voices (${p.voices}), but the User-Agent claims ${p.uaOs}.`,
    'codec-impossible': (p: P) =>
      `${p.uaOs} cannot play ${p.impossible}, yet the browser reports support.`,
    'automation-detected': (p: P) => `Automation traces: ${p.indicators}.`,
    'bot-behavior': (p: P) =>
      `Input looks automated: ${p.indicators}${p.untrustedEvents ? ` (${p.untrustedEvents} untrusted events)` : ''}.`,
    'css-js-mismatch': (p: P) => `CSS-only probes disagree with JavaScript on ${p.mismatched}.`,
    'hosting-asn': (p: P) =>
      `The address belongs to a hosting network${p.asOrg ? ` (${p.asOrg})` : ''}.`,
    'tor-exit': () => 'The address is a Tor exit node.',
    'vpn-list': () => 'The address is on a list of VPN servers.',
    'proxy-list': () => 'The address is on a list of open proxies.',
    'getters-replaced': (p: P) =>
      `A script replaced functions that come with the browser (${p.tampered}). Privacy extensions do this too.`,
    // rules-v2 (R26–R50, I04–I07).
    'uach-on-non-chromium': (p: P) =>
      `The User-Agent claims ${p.engine}, yet the browser exposes User-Agent Client Hints, which only Chromium has.`,
    'uach-version-mismatch': (p: P) =>
      `The User-Agent claims Chromium ${p.uaMajor}, but the client hints name version ${p.brandMajor}.`,
    'uach-mobile-mismatch': (p: P) =>
      `The User-Agent and the client hints disagree on whether this is a mobile device (User-Agent: ${p.uaMobile}, client hints: ${p.uachMobile}).`,
    'sec-ch-ua-mismatch': (p: P) =>
      `The Sec-CH-UA header and JavaScript name different brands (header only: ${p.headerOnly ?? 'none'}; JavaScript only: ${p.jsOnly ?? 'none'}).`,
    'http-ua-differs': () =>
      'The User-Agent header that reached the server differs from the one JavaScript reports.',
    'vendor-mismatch': (p: P) =>
      `navigator.vendor is “${p.observed}”, but ${p.engine} reports “${p.expected}”.`,
    'product-sub-mismatch': (p: P) =>
      `navigator.productSub is ${p.observed}, but ${p.engine} reports ${p.expected}.`,
    'oscpu-outside-gecko': (p: P) =>
      `navigator.oscpu exists, but only Firefox has it, and the User-Agent claims ${p.engine}.`,
    'oscpu-os-mismatch': (p: P) =>
      `navigator.oscpu names ${p.oscpuOs}, but the User-Agent claims ${p.uaOs}.`,
    'chromium-only-api': (p: P) =>
      `The browser has ${p.apis}, which only Chromium has, but the User-Agent claims ${p.engine}.`,
    'mobile-without-touch': (p: P) =>
      `The User-Agent claims ${p.uaOs}, a phone or tablet, but the browser reports ${p.maxTouchPoints} touch points.`,
    'mobile-with-fine-pointer': (p: P) =>
      `The User-Agent claims ${p.uaOs}, but the main pointer is a mouse, not a finger.`,
    'dpr-resolution-mismatch': (p: P) =>
      `JavaScript reports a pixel ratio of ${p.devicePixelRatio}, but CSS measures ${p.resolutionDppx}.`,
    'color-depth-mismatch': (p: P) =>
      `JavaScript reports ${p.colorDepth}-bit colour, but CSS measures ${p.colorBits} bits per channel.`,
    'headless-brand': (p: P) => `The client hints name a headless browser: ${p.brands}.`,
    'h2-window-mismatch': (p: P) =>
      `The HTTP/2 window update ${p.observed} does not match ${p.engine} (expected ${p.expected}).`,
    'gecko-with-grease': () =>
      'The User-Agent claims Firefox, but the TLS handshake has GREASE values, which Firefox never sends.',
    'sec-fetch-missing': (p: P) =>
      `The request carried no Sec-Fetch headers, which ${p.engine} sends on every request.`,
    'client-hints-missing': (p: P) =>
      `The User-Agent claims Chromium ${p.uaMajor}, but the request carried no Sec-CH-UA header.`,
    'pdf-plugins-mismatch': (p: P) =>
      `Whether the built-in PDF viewer is on (${p.pdfViewerEnabled}) does not fit the ${p.plugins} plugins listed.`,
    'chrome-object-missing': () =>
      'The User-Agent claims desktop Chrome, but the page has no window.chrome object.',
    'touch-pointer-mismatch': (p: P) =>
      `The browser reports ${p.maxTouchPoints} touch points, which does not fit whether CSS finds a touch pointer (${p.anyPointerCoarse}).`,
    'orientation-mismatch': (p: P) =>
      `The screen is ${p.width} × ${p.height}, but its orientation says ${p.orientationType}.`,
    'model-outside-android': (p: P) =>
      `The client hints name a device model, which only Android does, on ${p.platform}.`,
    'unreduced-user-agent': (p: P) =>
      `Chrome ${p.uaMajor} freezes parts of its User-Agent, but these are not frozen: ${p.tokens}.`,
    'tcp-timestamps-on-windows': () =>
      'The TCP handshake carries timestamps, which Windows does not send, but the User-Agent claims Windows.',
    'tcp-timestamps-missing': (p: P) =>
      `The TCP handshake carries no timestamps, which ${p.uaOs} always sends.`,
    'no-grease-brand': (p: P) =>
      `The client hints lack the made-up brand Chromium always adds: ${p.brands}.`,
    'full-version-mismatch': (p: P) =>
      `The full versions in the client hints disagree with the brands for ${p.brands}.`,
    'rfp-standard-values': (p: P) =>
      `The browser shows the fixed values of Firefox resistFingerprinting: ${p.indicators}.`,
    'software-detected': (p: P) => `Installed fonts come with other software: ${p.fonts}.`,
    'virtual-machine': (p: P) => `The graphics adapter is a virtual machine’s (${p.renderer}).`,
    'remote-desktop': (p: P) =>
      `The graphics adapter is a remote desktop’s (${p.renderer}): you may be using this browser through a remote connection.`,
    emulator: (p: P) => `The graphics renderer is a phone emulator’s (${p.renderer}).`,
    'layer-contradictions': (p: P) =>
      `Several layers that an anti-detect browser rewrites contradict each other: ${p.rules}.`,
    // By rule id, for I04's findings that have no message of their own.
    'standardized-values': () =>
      'Fonts and the graphics renderer match the standard values of a fingerprinting protection.',
  },
  indicators: {
    webdriver: 'navigator.webdriver is true',
    'webdriver-redefined': 'navigator.webdriver was redefined',
    'headless-user-agent': 'HeadlessChrome in the User-Agent',
    'automation-globals': 'automation globals in the page',
    'automation-document-markers': 'automation markers on the document',
    'notification-permission-mismatch': 'notification permission contradicts its state',
    'tampered-getters': 'tampered property getters',
    cdcProps: 'ChromeDriver properties',
    'canvas-runs-differ': 'canvas runs differ',
    'canvas-known-answer-deviation': 'canvas deviates from the known answer',
    'canvas-cross-site-differs': 'canvas differs across sites',
    'audio-runs-differ': 'audio runs differ',
    'untrusted-events': 'untrusted events',
    'clicks-without-movement': 'clicks without pointer movement',
    'straight-movement': 'perfectly straight pointer movement',
    'webgl-renderer-mozilla': 'the graphics renderer is “Mozilla”',
    'screen-is-viewport': 'the screen is the size of the window',
    'utc-timezone': 'the time zone is UTC',
    'standard-core-count': 'the standard processor count',
    'no-speech-voices': 'no speech voices',
  } as Record<string, string>,
};

/** Formatted rule parameters; optional ones may be missing. */
type P = Readonly<Record<string, string | undefined>>;

export type Messages = typeof en;
