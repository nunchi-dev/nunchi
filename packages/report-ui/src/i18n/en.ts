// English messages. The Korean file must provide the same keys (enforced by the Messages type).
// Message functions receive values that are already formatted for the locale.

export const en = {
  meta: {
    title: 'Research dashboard — Nunchi',
    description:
      'How identifying each fingerprinting signal is, per operating system, and which consistency rules fire.',
  },
  common: {
    skip: 'Skip to the dashboard',
    brand: 'Nunchi',
    product: 'Research dashboard',
    languageNav: 'Language',
    loading: 'Loading…',
    error: 'The statistics could not be loaded. Reload the page to try again.',
    relayToken:
      'The dev server has no token that lets it read the statistics. Set NUNCHI_STATS_TOKEN or NUNCHI_ADMIN_TOKEN for it and restart it.',
    sampleBanner:
      'Sample data. This dashboard is not connected to the analysis store, so every figure below comes from a synthetic cohort.',
    snapshotBanner: (taken: string) =>
      `Snapshot of a server's statistics taken ${taken} (UTC). It does not update: every figure and anomaly below is as it was then.`,
    snapshotNoAnomalies: 'The snapshot leaves out the anomaly list.',
    snapshotAnomaliesFrozen:
      'Sessions whose visitors withdrew or deleted them after it was taken are still in its anomaly list.',
    snapshotTruncated: (n: string) => `The snapshot holds only the newest ${n} anomalies.`,
  },
  filters: {
    title: 'Filters',
    os: 'Operating system',
    dataset: (label: string, from: string, to: string, days: string) =>
      `${label}, ${from} to ${to} (${days} days).`,
    unit: 'Each browser instance is counted once.',
    minCount: (k: string) => `Values seen fewer than ${k} times are folded into "other".`,
  },
  overview: {
    title: 'Cohort overview',
    browsers: 'Browsers in sample',
    unique: 'Unique fingerprints',
    pair: 'Two random browsers match',
    entropy: 'Fingerprint entropy',
    oneInPairs: (n: string) => `1 in ${n} pairs`,
    noPair: (pairs: string) => `No match among ${pairs} pairs`,
    noStats:
      'No statistics have been computed yet. They appear once the analysis has run for the first time; the anomaly list below does not depend on them.',
    snapshotNoStats:
      'There were no statistics on the server when this snapshot was taken. The anomaly list below does not depend on them.',
    noCohorts: (k: string) =>
      `No operating system has ${k} or more browsers in this window yet, so there are no cohort figures to show. The anomaly list below does not depend on them.`,
    bits: (n: string) => `${n} bits`,
    fingerprint: (id: string, algorithm: string) => `Fingerprint: ${id} (${algorithm}).`,
    caveat:
      'Uniqueness shrinks as samples grow: in Mozilla’s study of 25 million Firefox users the share of unique browsers only settled above about 4 million. Read every figure with its sample size.',
  },
  signals: {
    title: 'Identifying power per signal',
    lede: 'Entropy and the Simpson index do not predict how much a signal actually matters. Single-measurement removal does: it counts the browsers that stop being unique without the signal.',
    smr: 'Single-measurement removal',
    smrHelp: 'Uniquely identified browsers that are no longer unique without the signal.',
    simpson: 'Simpson index',
    simpsonHelp: 'How rarely two random browsers share a value. Bars show bits (log₂ of N).',
    sortedBy: 'Sorted by single-measurement removal.',
    table: 'Show every metric as a table',
    tableLabel: 'Every metric per signal',
    colSignal: 'Signal',
    colSmr: 'SMR',
    colSimpson: 'Two browsers match',
    colEntropy: 'Entropy',
    colDistinct: 'Distinct values',
    colUnique: 'Unique values',
    colSuccess: 'Collected',
    outsideFingerprint: 'not in the fingerprint',
  },
  distribution: {
    title: 'Value distribution',
    signal: 'Signal',
    caption: (signal: string, os: string, n: string) => `${signal} in ${n} ${os} browsers`,
    distinct: (n: string) => `${n} distinct values`,
    other: 'Other values',
    none: 'No value was seen often enough to list.',
  },
  rules: {
    title: 'Consistency rules',
    lede: 'How often each cross-layer rule (plan §5.7) and indicator fired, among the browsers it could be evaluated on.',
    hits: (hits: string, evaluated: string, rate: string) => `${hits} of ${evaluated} (${rate})`,
  },
  anomalies: {
    title: 'Anomalies',
    lede: 'Sessions where a rule fired, newest first. By default only sessions that contributed to the research dataset; the operator can include every session the server still keeps. Session ids are pseudonyms and addresses are reduced to their network.',
    os: 'Operating system',
    kind: 'Kind',
    severity: 'Severity',
    all: 'All',
    colTime: 'Observed',
    colSession: 'Session',
    colOs: 'Operating system',
    colBrowser: 'Browser',
    colKind: 'Kind',
    colSeverity: 'Severity',
    colRule: 'Rule',
    colEvidence: 'Evidence',
    more: 'Show more',
    none: 'No anomalies match these filters.',
    shown: (n: string) => `${n} shown`,
    tableLabel: 'Anomaly list',
    error: 'The anomaly list could not be loaded. Reload the page to try again.',
    relayToken:
      'The dev server has no token that lets it read the anomaly list. Set NUNCHI_ADMIN_TOKEN for it and restart it; the statistics token reads the statistics only.',
    unshared:
      "The server shares only its statistics with pages on other sites, not the anomaly list. Open the dashboard through the server operator's development relay or a snapshot to see it.",
  },
  token: {
    needed: 'This server asks for a token before it shares its statistics.',
    refused: 'The server did not accept that token.',
    label: 'Access token',
    help: "Use the stats token the server operator gave you (the server's -stats-token-file), not the admin token. It stays in this browser tab and is sent only to the statistics server.",
    submit: 'Load statistics',
  },
  kinds: { bot: 'Bot or automation', spoofing: 'Spoofing', privacy: 'Privacy tool' },
  severity: { info: 'Note', low: 'Low', medium: 'Medium', high: 'High' },
  os: {
    windows: 'Windows',
    macos: 'macOS',
    linux: 'Linux',
    android: 'Android',
    ios: 'iOS',
    ipados: 'iPadOS',
    chromeos: 'ChromeOS',
    other: 'Other',
  },
  signalNames: {
    'render.fonts': 'Fonts',
    'render.webgl-params': 'WebGL renderer',
    'render.canvas2d': 'Canvas',
    'env.intl': 'Time zone',
    'css.system-colors': 'CSS system colours',
    'env.screen': 'Available screen',
    'net.http.headers': 'Accept-Language',
    'env.navigator': 'User-Agent',
    'audio.speech-voices': 'Speech voices',
    'env.hardware': 'CPU threads',
    'render.mathml': 'MathML',
    'env.storage': 'Storage quota',
    'audio.offline.compressor': 'Audio',
    'net.tls.clienthello': 'TLS (JA4)',
    'net.http2.frames': 'HTTP/2',
    'env.network-info': 'Network information',
  } as Record<string, string>,
  footer: {
    license: 'Nunchi is open source under the Apache License 2.0.',
    repository: 'Source code',
    registry: (version: string) => `Signal registry ${version}`,
    noThirdParty: 'No third-party scripts, fonts or analytics run on this page.',
  },
};

export type Messages = typeof en;
