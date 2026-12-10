#!/usr/bin/env node
// Test server for the Playwright suite. It serves the built SDK and the harness pages, and mocks
// the ingest API (`POST /nunchi/plan`, `POST /nunchi/collect`) from the contracts in schemas/.
// Test-only control endpoints live under /__test/. State is in memory, namespaced by `sid`, so
// tests in different browsers and workers never see each other's requests.
//
//   node test/browser/server.mjs --port 4317

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const PACKAGE = join(HERE, '..', '..');
const DIST = join(PACKAGE, 'dist');
const FIXTURES = join(HERE, 'fixtures');

const portFlag = process.argv.indexOf('--port');
const PORT = Number(portFlag >= 0 ? process.argv[portFlag + 1] : (process.env.PORT ?? 4317));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.txt': 'text/plain; charset=utf-8',
};

/** Client-side signal ids from the generated registry constants (dist/ must be built). */
async function clientSignalIds() {
  try {
    const { SIGNAL_IDS, SIGNALS } = await import(
      new URL('../../dist/generated/signals.js', import.meta.url).href
    );
    return SIGNAL_IDS.filter((id) =>
      SIGNALS[id].contexts.some((c) => c !== 'server' && c !== 'css'),
    );
  } catch {
    return [];
  }
}
const CLIENT_IDS = await clientSignalIds();

/**
 * Per-sid state.
 * config.plan: 'auto' (full on first visit, heartbeat once a payload with signals was stored),
 *   'full', 'error' (HTTP 500), 'timeout' (never answers), 'missing' (404) or an explicit plan.
 * config.collectDelayMs: delay before answering /collect (to keep a fetch in flight).
 * config.sessionFull: /collect answers 413 session-full and stores nothing.
 * config.nextSession: {sid, nonce} that POST /session answers for this session's cookie.
 * fetches: SDK files requested with `?probe=<sid>`, so a test can count how often a worker
 *   script of its own was fetched (each fresh worker instance fetches it again).
 */
const sessions = new Map();
function session(sid) {
  let state = sessions.get(sid);
  if (!state) {
    state = {
      config: { plan: 'auto', collectDelayMs: 0 },
      plans: [],
      collects: [],
      stored: [],
      // Nonce rules of ingest (collect-payload.md "Answer", dedup.md layer 3): a payload
      // consumes its nonce, and the answer to a stored payload hands out the nonce for the
      // page's next payload.
      nonceUse: new Map(),
      followUp: new Map(),
      issued: 0,
      fetches: [],
    };
    sessions.set(sid, state);
  }
  return state;
}

let planCounter = 0;
function makePlan(mode, reason, collect, lockTtlMs) {
  planCounter += 1;
  const issuedAt = new Date();
  const plan = {
    planVersion: 1,
    planId: `p_test_${String(planCounter).padStart(8, '0')}`,
    mode,
    reason,
    collect,
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(issuedAt.getTime() + 5 * 60_000).toISOString(),
  };
  if (lockTtlMs !== undefined) plan.lockTtlMs = lockTtlMs;
  return plan;
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Decodes a request body: gzip is signalled by Content-Encoding, ?encoding=gzip or magic bytes. */
function decodeBody(request, url, bytes) {
  const signalled =
    request.headers['content-encoding'] === 'gzip' || url.searchParams.get('encoding') === 'gzip';
  const magic = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  const gzip = signalled || magic;
  const text = (gzip ? gunzipSync(bytes) : bytes).toString('utf8');
  return { gzip, signalled, text };
}

/** Ingest accepts I-JSON only (RFC 7493): no string or member name with an unpaired surrogate. */
function isIJson(value) {
  if (typeof value === 'string') return value.isWellFormed();
  if (Array.isArray(value)) return value.every(isIJson);
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).every(([key, item]) => key.isWellFormed() && isIJson(item));
  }
  return true;
}

function send(response, status, body, headers = {}) {
  const isText = typeof body === 'string';
  response.writeHead(status, {
    'Content-Type': isText ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  response.end(isText ? body : JSON.stringify(body));
}

async function serveFile(response, root, relative) {
  const path = normalize(join(root, relative));
  if (!path.startsWith(root + sep) && path !== root) return send(response, 403, 'forbidden');
  try {
    const data = await readFile(path);
    response.writeHead(200, {
      'Content-Type': MIME[extname(path)] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
      // Sandboxed iframes have an opaque origin, so their module scripts load in CORS mode.
      'Access-Control-Allow-Origin': '*',
    });
    response.end(data);
  } catch {
    send(response, 404, 'not found');
  }
}

async function handlePlan(request, response, url) {
  const raw = await readBody(request);
  let body;
  try {
    body = JSON.parse(decodeBody(request, url, raw).text);
  } catch {
    return send(response, 400, { error: 'invalid json' });
  }
  if (!isIJson(body)) return send(response, 400, { error: 'not-i-json' });
  const state = session(body.sid ?? 'unknown');
  state.plans.push({ at: Date.now(), headers: request.headers, body });
  // As ingest does: a plan is asked for with an open nonce, not one a payload consumed.
  if (state.nonceUse.has(body.nonce)) return send(response, 409, { code: 'nonce-used' });
  const config = state.config.plan;
  if (config === 'timeout') return; // never answer: the SDK must fall back after 1.5 s
  if (config === 'error') return send(response, 500, { error: 'test error' });
  if (config === 'missing') return send(response, 404, 'not found');
  if (typeof config === 'object' && config !== null)
    return send(response, 200, makePlanFrom(config));
  const storedFull = state.stored.some((p) => (p.signals?.length ?? 0) > 0);
  const plan =
    config === 'auto' && storedFull
      ? makePlan('heartbeat', 'fresh', [], state.config.lockTtlMs)
      : makePlan('full', 'new-browser', CLIENT_IDS, state.config.lockTtlMs);
  send(response, 200, plan);
}

function makePlanFrom(config) {
  const plan = makePlan(config.mode, config.reason, config.collect ?? [], config.lockTtlMs);
  return { ...plan, ...config };
}

async function handleCollect(request, response, url) {
  const raw = await readBody(request);
  let decoded;
  let payload;
  try {
    decoded = decodeBody(request, url, raw);
    payload = JSON.parse(decoded.text);
  } catch (error) {
    return send(response, 400, { error: `invalid body: ${error.message}` });
  }
  if (!isIJson(payload)) return send(response, 400, { error: 'not-i-json' });
  const state = session(payload.sid ?? 'unknown');
  const duplicate = state.stored.some((p) => p.payloadId === payload.payloadId);
  const owner = state.nonceUse.get(payload.nonce);
  const reused = !duplicate && owner !== undefined && owner !== payload.payloadId;
  const record = {
    at: Date.now(),
    transport: url.searchParams.get('transport') ?? 'fetch',
    contentType: request.headers['content-type'] ?? null,
    contentEncoding: request.headers['content-encoding'] ?? null,
    gzip: decoded.gzip,
    bytes: raw.length,
    duplicate,
    answered: 200,
    payload,
  };
  state.collects.push(record);
  if (state.config.sessionFull) {
    // A session past its payload limit (server API, "Session limits"): nothing is stored.
    record.answered = 413;
    return send(
      response,
      413,
      { type: 'about:blank', title: 'Session full', status: 413, code: 'session-full' },
      { 'Content-Type': 'application/problem+json' },
    );
  }
  if (reused) {
    record.answered = 409;
    return send(response, 409, { code: 'nonce-reused' });
  }
  if (!duplicate) {
    state.stored.push(payload);
    state.nonceUse.set(payload.nonce, payload.payloadId);
    state.issued += 1;
    state.followUp.set(payload.payloadId, `n_followup_${String(state.issued).padStart(4, '0')}`);
  }
  const delay = state.config.collectDelayMs ?? 0;
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  if (state.config.collectStatus) {
    record.answered = state.config.collectStatus;
    return send(response, state.config.collectStatus, {});
  }
  send(response, 200, {
    status: duplicate ? 'duplicate' : 'stored',
    payloadId: payload.payloadId,
    nonce: state.followUp.get(payload.payloadId),
  });
}

/**
 * POST /session: the session of the `nunchi_sid` cookie. A test names the session the server
 * starts in its place (config.nextSession: {sid, nonce, replaced?}), as ingest does for a full
 * session; `replaced` defaults to the cookie's session.
 */
function handleSession(request, response) {
  const cookie = /(?:^|;s*)nunchi_sid=([^;]+)/.exec(request.headers.cookie ?? '');
  const next = cookie ? session(decodeURIComponent(cookie[1])).config.nextSession : undefined;
  if (!next) return send(response, 404, { code: 'no-session' });
  send(response, 200, {
    sid: next.sid,
    nonce: next.nonce,
    replaced: next.replaced ?? [decodeURIComponent(cookie[1])],
    nonceExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    registryVersion: '0.3.0',
  });
}

async function handleTest(request, response, url) {
  const path = url.pathname.slice('/__test/'.length);
  if (path === 'health') return send(response, 200, 'ok');
  const sid = url.searchParams.get('sid');
  if (path === 'requests' && sid) {
    const state = session(sid);
    return send(response, 200, {
      plans: state.plans,
      collects: state.collects,
      fetches: state.fetches,
    });
  }
  if (path === 'config' && request.method === 'POST') {
    const body = JSON.parse((await readBody(request)).toString('utf8'));
    const state = session(body.sid);
    state.config = { ...state.config, ...body.config };
    return send(response, 200, { ok: true });
  }
  send(response, 404, 'unknown test endpoint');
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', `http://localhost:${PORT}`);
    const { pathname } = url;
    if (pathname.startsWith('/__test/')) return await handleTest(request, response, url);
    if (pathname === '/nunchi/plan' && request.method === 'POST') {
      return await handlePlan(request, response, url);
    }
    if (pathname === '/nunchi/collect' && request.method === 'POST') {
      return await handleCollect(request, response, url);
    }
    if (pathname === '/nunchi/session' && request.method === 'POST') {
      return handleSession(request, response);
    }
    if (pathname.startsWith('/sdk/')) {
      const probe = url.searchParams.get('probe');
      if (probe) session(probe).fetches.push({ at: Date.now(), path: pathname });
      return await serveFile(response, DIST, pathname.slice('/sdk/'.length));
    }
    if (pathname === '/' || pathname === '/harness.html') {
      // ?delay=<ms>: answer as late as a navigation over a network would.
      const delay = Math.min(Number(url.searchParams.get('delay') ?? 0) || 0, 5000);
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      return await serveFile(response, FIXTURES, 'harness.html');
    }
    if (pathname.startsWith('/fixtures/')) {
      return await serveFile(response, FIXTURES, pathname.slice('/fixtures/'.length));
    }
    send(response, 404, 'not found');
  } catch (error) {
    if (!response.headersSent) send(response, 500, { error: String(error) });
  }
});

server.listen(PORT, () => {
  console.log(`nunchi test server on http://localhost:${PORT} (${CLIENT_IDS.length} client ids)`);
});
