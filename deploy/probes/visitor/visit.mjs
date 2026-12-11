// Visits the lab page with headless Chromium, prints what the page returns (lab-site/lab.js,
// window.visit) and checks it.
//
// The visit has two pages, in two runs of the browser with one profile. The first comes over TCP,
// as that of a new visitor does, and learns that the server speaks HTTP/3 (Alt-Svc). The second
// comes over HTTP/3. Chromium does not follow Alt-Svc to a server whose certificate has no public
// root, as a lab's has none, so it is told to.
//
// Usage: node visit.mjs <origin> <hash of the server's key> <file for the session id>

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [origin, spki, sidFile] = process.argv.slice(2);
const devtools = 'http://127.0.0.1:9222';
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, attempt) {
  for (let i = 0; i < 100; i += 1) {
    try {
      const value = await attempt();
      if (value) return value;
    } catch {
      // not yet
    }
    await pause(200);
  }
  throw new Error(`${what}: not within 20 s`);
}

/** Opens a page in a browser of its own and returns what window.visit resolves to. */
async function open(page, ...flags) {
  const browser = spawn(
    'chromium-browser',
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--disable-background-networking',
      '--user-data-dir=/tmp/profile',
      '--remote-debugging-port=9222',
      `--ignore-certificate-errors-spki-list=${spki}`,
      ...flags,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  const ended = new Promise((resolve) => browser.once('exit', resolve));
  const target = await until('Chromium', async () =>
    (await fetch(`${devtools}/json/new?about:blank`, { method: 'PUT' })).json(),
  );
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const waiting = new Map();
  socket.onmessage = ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    waiting.get(id)?.(error ? { error } : result);
    waiting.delete(id);
  };
  let last = 0;
  const command = (method, params = {}) =>
    new Promise((resolve) => {
      last += 1;
      waiting.set(last, resolve);
      socket.send(JSON.stringify({ id: last, method, params }));
    });
  const evaluate = async (expression) => {
    const answer = await command('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (answer.error || answer.exceptionDetails) {
      throw new Error(
        answer.error?.message ??
          answer.exceptionDetails.exception?.description ??
          answer.exceptionDetails.text,
      );
    }
    return answer.result.value;
  };
  try {
    const { errorText } = await command('Page.navigate', { url: page });
    if (errorText) throw new Error(`${page}: ${errorText}`);
    await until(page, () => evaluate('typeof window.visit !== "undefined"'));
    return await evaluate('window.visit');
  } finally {
    await Promise.race([command('Browser.close'), pause(5000)]); // which keeps the cookies
    await Promise.race([ended, pause(5000)]);
    browser.kill('SIGKILL');
  }
}

const first = await open(`${origin}/?arrive`);
const visit = await open(`${origin}/`, `--origin-to-force-quic-on=${new URL(origin).hostname}:443`);
console.log(JSON.stringify({ first, visit }, null, 2));
writeFileSync(sidFile, visit.sid);

const { dns, webrtc, tls, http2, ip } = visit.network;
const ice = visit.probes.ice ?? { candidates: [], errors: [] };
const checks = {
  'the first page came over TCP, and was offered HTTP/3':
    first.protocol === 'h2' && first.altSvc?.startsWith('h3=":443"'),
  'the second came over HTTP/3, in the same session':
    visit.protocols['/collect'] === 'h3' && visit.sid === first.sid,
  'the plan carries every probe': visit.plan.mediaIce && visit.plan.probes.length === 3,
  'the resolver probe loaded, and the report names the resolver':
    visit.probes.resolver === 'loaded' && dns.status === 'ok',
  'the CSS probe stylesheet loaded': visit.probes.css === 'loaded',
  'the STUN probe saw the address that the report shows':
    webrtc.status === 'ok' && webrtc.value.publicIp === ip.value.address,
  'TURN refused to relay':
    ice.errors.some(({ errorCode }) => errorCode === 486) &&
    !ice.candidates.some((c) => c.includes('typ relay')),
  'the report shows TLS and HTTP/2 over TCP too': tls.status === 'ok' && http2.status === 'ok',
};
for (const [name, pass] of Object.entries(checks)) console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}`);
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
