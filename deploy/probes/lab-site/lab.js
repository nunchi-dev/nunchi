// The page of the probe lab, served by nunchi-server itself (-site). It is what a page with the
// SDK does, without the SDK: it starts a session, asks for a plan, fires the probes that the plan
// carries, sends a payload and reads the report. visitor/visit.mjs reads window.visit.

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Canonical JSON (RFC 8785) of the values that an environment summary holds. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const members = Object.keys(value).sort();
    return `{${members.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function call(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok)
    throw new Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return response.json();
}

/** The protocol of the last request for a path: h2, or h3 once the browser moved to HTTP/3. */
function protocolOf(path) {
  const entries = performance.getEntriesByName(new URL(path, location.href).href);
  return entries.at(-1)?.nextHopProtocol ?? 'unknown';
}

function environment() {
  return {
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    languages: [...navigator.languages],
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    screen: [screen.width, screen.height, screen.colorDepth],
    devicePixelRatio,
    hardwareConcurrency: navigator.hardwareConcurrency,
  };
}

/** media.ice: the candidates that the plan's ICE servers give. */
async function gather(iceServers) {
  const candidates = [];
  const candidateErrors = [];
  let endOfCandidates = 0;
  const start = performance.now();
  const peer = new RTCPeerConnection({ iceServers });
  peer.createDataChannel('nunchi');
  peer.onicecandidateerror = ({ url, errorCode, errorText }) =>
    candidateErrors.push({ url, errorCode, errorText });
  const complete = new Promise((resolve) => {
    peer.onicecandidate = ({ candidate }) => {
      if (candidate?.candidate) {
        const { candidate: line, address, protocol, port, type } = candidate;
        candidates.push({
          candidate: line,
          address,
          protocol,
          port,
          type,
          atMs: performance.now() - start,
        });
      } else {
        endOfCandidates += 1;
      }
    };
    peer.onicegatheringstatechange = () => peer.iceGatheringState === 'complete' && resolve(true);
  });
  await peer.setLocalDescription(await peer.createOffer());
  const gatheringComplete = await Promise.race([complete, wait(5000).then(() => false)]);
  const { iceGatheringState } = peer;
  peer.close();
  const urls = iceServers.flatMap((server) => server.urls);
  const gatheringMs = performance.now() - start;
  return {
    iceServers: urls,
    candidates,
    candidateErrors,
    endOfCandidates,
    gatheringComplete,
    gatheringMs,
    iceGatheringState,
  };
}

/** The resolver probe: an image of a name that only this page has. */
function resolve(url) {
  return new Promise((done) => {
    const image = new Image();
    image.onload = () => done('loaded');
    image.onerror = () => done('failed');
    image.src = url;
  });
}

/** The CSS probes: the catalog's markup, and the stylesheet whose rules load their URLs. */
async function style(path) {
  const { html } = await (await fetch('/catalog.json')).json();
  const href = new URL(path, new URL('/plan', location.href)).href;
  const escapeHtml = (text) =>
    text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  const loaded = new Promise((done) => {
    link.onload = () => done('loaded');
    link.onerror = () => done('failed');
  });
  document.body.insertAdjacentHTML(
    'beforeend',
    html.replaceAll('{{stylesheet}}', escapeHtml(escapeHtml(href))),
  );
  document.head.append(link);
  const result = await loaded;
  await wait(1500); // for what the rules load
  return result;
}

/** The first page of the visit: it starts the session, and no more. */
async function arrive() {
  const { sid } = await call('POST', '/session');
  const { headers } = await fetch('/healthz');
  return { sid, protocol: protocolOf('/session'), altSvc: headers.get('alt-svc') };
}

async function visit() {
  const session = await call('POST', '/session');
  const env = environment();
  const envDigest = await sha256(canonical(env));
  const sdk = { version: '0.0.0', buildHash: 'lab' };
  const { sid, nonce, registryVersion } = session;
  const plan = await call('POST', '/plan', {
    planRequestVersion: 1,
    sid,
    nonce,
    sdk,
    registryVersion,
    consentLevel: 'T1',
    envDigest,
    env,
  });
  const startedAt = new Date().toISOString();
  const probes = plan.probes ?? {};
  const [ice, resolver, css] = await Promise.all([
    probes.iceServers ? gather(probes.iceServers) : null,
    probes.resolverProbeUrl ? resolve(probes.resolverProbeUrl) : 'not in the plan',
    probes.cssProbeStylesheetUrl ? style(probes.cssProbeStylesheetUrl) : 'not in the plan',
  ]);
  await wait(500); // what the probes received is on its way to the store
  const record = (id, raw) => ({ id, v: 1, ctx: 'window', ok: true, err: null, ms: 0, raw });
  const signals = [
    record('env.navigator', { userAgent: navigator.userAgent, platform: navigator.platform }),
  ];
  if (ice) signals.push(record('media.ice', ice));
  const stored = await call('POST', '/collect', {
    payloadVersion: 1,
    sid,
    nonce,
    payloadId: crypto.randomUUID(),
    attempt: 1,
    mode: 'full',
    planId: plan.planId,
    envDigest,
    sdk,
    registryVersion,
    consentLevel: 'T1',
    startedAt,
    page: { origin: location.origin, path: location.pathname },
    signals,
  });
  const report = await call('GET', '/v1/report');
  return {
    sid,
    protocols: Object.fromEntries(
      ['/session', '/plan', '/collect', '/v1/report'].map((path) => [path, protocolOf(path)]),
    ),
    plan: {
      mode: plan.mode,
      mediaIce: plan.collect.includes('media.ice'),
      probes: Object.keys(probes),
    },
    probes: {
      resolver,
      css,
      ice: ice && {
        candidates: ice.candidates.map((c) => c.candidate),
        errors: ice.candidateErrors,
      },
    },
    stored: stored.status,
    network: report.network,
  };
}

window.visit = location.search === '?arrive' ? arrive() : visit();
window.visit.then(
  (result) => {
    document.getElementById('result').textContent = JSON.stringify(result, null, 2);
  },
  (error) => {
    document.getElementById('result').textContent = String(error);
  },
);
