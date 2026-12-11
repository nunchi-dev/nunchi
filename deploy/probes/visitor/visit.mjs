// Visits the lab page twice with headless Chromium, prints what the page returns (lab-site/lab.js,
// window.visit) and checks it.
//
// The first visit is that of a new visitor. It comes over TCP, learns that the server speaks HTTP/3
// (Alt-Svc) and may go on over that. The second one follows at once, without the cookies of the
// first: the browser still has HTTP/3 in mind and starts there, and the server has it come back to
// TCP. The report of either has the evidence of a connection over TCP.
//
// Usage: node visit.mjs <origin> <hash of the server's key> <file for the session ids>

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

/** Calls use with a browser: a page to open, and what window.visit resolves to there. */
async function browse(use) {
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
      // Chromium speaks HTTP/3 only to a server whose certificate has a public root, as a lab's has
      // none, or to a host that this names. It is the port that has to match to make it do so.
      `--origin-to-force-quic-on=${new URL(origin).hostname}:1`,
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
  const open = async (page) => {
    const { errorText } = await command('Page.navigate', { url: page });
    if (errorText) throw new Error(`${page}: ${errorText}`);
    const there = `location.href === ${JSON.stringify(page)} && typeof window.visit !== 'undefined'`;
    await until(page, () => evaluate(there));
    return evaluate('window.visit');
  };
  try {
    return await use({ open, forget: () => command('Network.clearBrowserCookies') });
  } finally {
    await Promise.race([command('Browser.close'), pause(5000)]);
    await Promise.race([ended, pause(5000)]);
    browser.kill('SIGKILL');
  }
}

const [first, second] = await browse(async ({ open, forget }) => {
  const visit = await open(`${origin}/`);
  await forget();
  return [visit, await open(`${origin}/?again`)];
});
console.log(JSON.stringify({ first, second }, null, 2));
writeFileSync(sidFile, `${first.sid}\n${second.sid}\n`);

const offer = `h3=":${new URL(origin).port || 443}"; ma=600`;
const { dns, webrtc, ip } = first.network;
const ice = first.probes.ice ?? { candidates: [], errors: [] };
const overTCP = ({ network: { tls, http2, tcp } }) =>
  tls.status === 'ok' && http2.status === 'ok' && tcp.status === 'ok';
const checks = {
  'the first visit began over TCP, and its page said nothing of HTTP/3':
    first.protocols['/session'] === 'h2' && first.altSvc['/'] === null,
  'its session was offered HTTP/3, and went on over it':
    first.altSvc['/session'] === offer && first.protocols['/collect'] === 'h3',
  'its report shows TLS, HTTP/2 and TCP': overTCP(first),
  'the plan carries every probe': first.plan.mediaIce && first.plan.probes.length === 3,
  'the resolver probe loaded, and the report names the resolver':
    first.probes.resolver === 'loaded' && dns.status === 'ok',
  'the CSS probe stylesheet loaded': first.probes.css === 'loaded',
  'the STUN probe saw the address that the report shows':
    webrtc.status === 'ok' && webrtc.value.publicIp === ip.value.address,
  'TURN refused to relay':
    ice.errors.some(({ errorCode }) => errorCode === 486) &&
    !ice.candidates.some((c) => c.includes('typ relay')),
  'the second visit began over HTTP/3, in a session of its own':
    second.protocols['/session'] === 'h3' && second.sid !== first.sid,
  'its session was sent back to TCP': second.altSvc['/session'] === 'clear',
  'its report shows TLS, HTTP/2 and TCP too': overTCP(second),
};
for (const [name, pass] of Object.entries(checks)) console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}`);
process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
