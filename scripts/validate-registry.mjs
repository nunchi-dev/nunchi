#!/usr/bin/env node
// Validates the signal registry, the JSON Schemas, their examples and the environment specs.
// Exits with status 1 and prints every problem found.
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020Module from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import {
  CATEGORY_BY_PREFIX,
  expectedCatalogRefs,
  loadRegistry,
  loadRegistrySchema,
  ROOT,
  readJson,
  readYaml,
} from './lib/registry.mjs';

const Ajv2020 = Ajv2020Module.default ?? Ajv2020Module;
const addFormats = addFormatsModule.default ?? addFormatsModule;

const problems = [];
const fail = (message) => problems.push(message);

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
addFormats(ajv);
const SCHEMA_FILES = [
  'schemas/env-spec.schema.json',
  'schemas/collect-payload.schema.json',
  'schemas/evidence-bundle.schema.json',
  'schemas/plan-request.schema.json',
  'schemas/collection-plan.schema.json',
];
for (const file of SCHEMA_FILES) ajv.addSchema(readJson(file));

/** Canonical JSON used for envDigest (docs/specs/dedup.md): sorted keys, no whitespace. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function check(validate, data, label) {
  if (validate(data)) return true;
  for (const error of validate.errors ?? []) {
    fail(`${label}: ${error.instancePath || '/'} ${error.message} ${JSON.stringify(error.params)}`);
  }
  return false;
}

// 1. Registry document against its schema.
const registry = loadRegistry();
check(ajv.compile(loadRegistrySchema()), registry, 'registry/signals.yaml');
const signals = Array.isArray(registry?.signals) ? registry.signals : [];

// 2. Semantic rules the schema cannot express.
const byId = new Map();
const byRef = new Map();
for (const s of signals) {
  if (byId.has(s.id)) fail(`duplicate id ${s.id}`);
  byId.set(s.id, s);
  if (byRef.has(s.catalogRef)) {
    fail(`duplicate catalogRef ${s.catalogRef} (${byRef.get(s.catalogRef)} and ${s.id})`);
  }
  byRef.set(s.catalogRef, s.id);

  const expectedCategory = CATEGORY_BY_PREFIX[s.catalogRef?.[0]];
  if (expectedCategory && s.category !== expectedCategory) {
    fail(
      `${s.id}: catalogRef ${s.catalogRef} implies category ${expectedCategory}, got ${s.category}`,
    );
  }
  const permissions = s.requires?.permission ?? [];
  const gatedTier = s.tier === 'T3' || s.tier === 'T4';
  if (s.tier === 'T3' && permissions.length === 0) {
    fail(`${s.id}: T3 signals must declare requires.permission`);
  }
  if (permissions.length > 0 && !gatedTier) {
    fail(`${s.id}: permission-gated signals must be tier T3 or T4`);
  }
  if (s.sideEffects?.includes('may_prompt') && !gatedTier) {
    fail(`${s.id}: may_prompt is only allowed for tier T3 or T4`);
  }
  if (s.category === 'network' && s.tier === 'T0' && !s.contexts?.includes('server')) {
    fail(`${s.id}: T0 network signals must include the server context`);
  }
  if (s.category === 'audio' && s.contexts?.some((c) => c !== 'window')) {
    fail(`${s.id}: Web Audio is only available in window contexts`);
  }
  if (s.id?.startsWith('audio.live.') && !s.sideEffects?.includes('must_close_context')) {
    fail(`${s.id}: live AudioContext signals must declare must_close_context`);
  }
  if (s.status === 'implemented' && s.timeoutMs === undefined && !s.contexts?.includes('server')) {
    fail(`${s.id}: implemented client signals must declare timeoutMs`);
  }
  if (s.goldenFixture === true && s.repro === 'statistical') {
    fail(`${s.id}: statistical signals cannot be golden fixtures`);
  }
  if (s.goldenFixture !== undefined && s.repro === 'emulator') {
    fail(`${s.id}: goldenFixture is implied for repro emulator; remove the field`);
  }
  if (s.refresh) {
    const everySession = s.refresh.everySession === true;
    const ttl = s.refresh.ttlDays !== undefined;
    if (everySession === ttl) fail(`${s.id}: refresh needs exactly one of everySession or ttlDays`);
    if (everySession && s.refresh.onEnvChange !== undefined) {
      fail(`${s.id}: refresh.onEnvChange only applies together with ttlDays`);
    }
  }
}

const expected = expectedCatalogRefs();
const missing = expected.filter((ref) => !byRef.has(ref));
if (missing.length > 0) fail(`catalog items without a registry entry: ${missing.join(', ')}`);
const unexpected = [...byRef.keys()].filter((ref) => !expected.includes(ref));
if (unexpected.length > 0) fail(`registry entries outside the catalog: ${unexpected.join(', ')}`);

// 3. Schema examples, cross-checked against the registry.
const payload = readJson('schemas/examples/collect-payload.example.json');
check(ajv.getSchema('urn:nunchi:schema:collect-payload:1'), payload, 'collect-payload example');
for (const item of [...(payload.signals ?? []), ...(payload.skipped ?? [])]) {
  if (!byId.has(item.id)) fail(`collect-payload example: unknown signal id ${item.id}`);
}
if (payload.mode === 'heartbeat' && (payload.signals?.length ?? 0) > 0) {
  fail('collect-payload example: heartbeat payloads carry no signals');
}
for (const blob of payload.blobs ?? []) {
  if (blob.ref !== blob.sha256) {
    fail(`collect-payload example: blob ref ${blob.ref} must equal its sha256 (content address)`);
  }
}
const blobRefs = new Set((payload.blobs ?? []).map((b) => b.ref));
for (const result of payload.signals ?? []) {
  for (const ref of result.blobRefs ?? []) {
    if (!blobRefs.has(ref))
      fail(`collect-payload example: ${result.id} references missing blob ${ref}`);
  }
}

const manifest = readJson('schemas/examples/evidence-bundle.manifest.example.json');
check(ajv.getSchema('urn:nunchi:schema:evidence-bundle:1'), manifest, 'evidence-bundle example');
for (const collector of manifest.collectors ?? []) {
  if (!byId.has(collector.id))
    fail(`evidence-bundle example: unknown collector id ${collector.id}`);
}
if (manifest.origin === 'visitor' && !manifest.retainUntil) {
  fail('evidence-bundle example: visitor bundles must declare retainUntil');
}
const segmentIds = (manifest.segments ?? []).map((segment) => segment.payloadId);
if (new Set(segmentIds).size !== segmentIds.length) {
  fail('evidence-bundle example: a payloadId appears in more than one segment');
}
// Payload envelopes (docs/specs/evidence-bundle.md): one client/payloads/<payloadId>.json per
// segment, and no two paths that differ only in letter case.
const manifestPaths = (manifest.files ?? []).map((file) => file.path);
for (const id of segmentIds) {
  if (!manifestPaths.includes(`client/payloads/${id}.json`)) {
    fail(`evidence-bundle example: segment ${id} has no client/payloads/${id}.json`);
  }
}
for (const path of manifestPaths) {
  const envelope = /^client\/payloads\/(.+)\.json$/.exec(path);
  if (envelope && !segmentIds.includes(envelope[1])) {
    fail(`evidence-bundle example: ${path} belongs to no segment`);
  }
}
if (new Set(manifestPaths.map((path) => path.toLowerCase())).size !== manifestPaths.length) {
  fail('evidence-bundle example: two paths differ only in letter case');
}
// payloadId has one spelling, the canonical lowercase UUID: it is compared as a string and names
// a file. `format: uuid` alone would also accept upper case and, in some validators, a URN.
const validatePayload = ajv.getSchema('urn:nunchi:schema:collect-payload:1');
const validateManifest = ajv.getSchema('urn:nunchi:schema:evidence-bundle:1');
const canonicalId = payload.payloadId;
const otherSpellings = [
  canonicalId.toUpperCase(),
  `urn:uuid:${canonicalId}`,
  `{${canonicalId}}`,
  canonicalId.replaceAll('-', ''),
];
for (const spelling of otherSpellings) {
  if (validatePayload({ ...payload, payloadId: spelling })) {
    fail(`collect-payload schema: accepts the non-canonical payloadId ${spelling}`);
  }
  const segments = (manifest.segments ?? []).map((s, i) => (i ? s : { ...s, payloadId: spelling }));
  if (validateManifest({ ...manifest, segments })) {
    fail(`evidence-bundle schema: accepts the non-canonical payloadId ${spelling}`);
  }
}
if (!validatePayload(payload) || !validateManifest(manifest)) {
  fail('payloadId checks: the unmodified examples must stay valid');
}

const planRequest = readJson('schemas/examples/plan-request.example.json');
check(ajv.getSchema('urn:nunchi:schema:plan-request:1'), planRequest, 'plan-request example');
if (planRequest.env && planRequest.envDigest !== sha256Hex(canonicalJson(planRequest.env))) {
  fail('plan-request example: envDigest is not the SHA-256 of the canonical env summary');
}
if (payload.envDigest !== planRequest.envDigest) {
  fail('collect-payload example: envDigest differs from the plan-request example');
}

const plan = readJson('schemas/examples/collection-plan.example.json');
check(ajv.getSchema('urn:nunchi:schema:collection-plan:1'), plan, 'collection-plan example');
for (const id of plan.collect ?? []) {
  if (!byId.has(id)) fail(`collection-plan example: unknown signal id ${id}`);
}
if ((plan.mode === 'heartbeat' || plan.mode === 'none') && (plan.collect?.length ?? 0) > 0) {
  fail('collection-plan example: heartbeat and none plans must not list signals');
}
if ((plan.mode === 'full' || plan.mode === 'delta') && (plan.collect?.length ?? 0) === 0) {
  fail(`collection-plan example: ${plan.mode} plans must list the signals to collect`);
}
if (payload.planId !== undefined && payload.planId !== plan.planId) {
  fail('collect-payload example: planId does not match the collection-plan example');
}

// 4. Canonical JSON test vectors (docs/specs/evidence-bundle.md), shared with the Go and Python
// implementations: this script's canonicalJson is the ECMAScript reference. Bundle JSON is I-JSON
// (RFC 7493), so strings and member names must not hold unpaired UTF-16 surrogates.
function hasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}
function isIJson(value) {
  if (typeof value === 'string') return !hasLoneSurrogate(value);
  if (Array.isArray(value)) return value.every(isIJson);
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).every(([key, item]) => !hasLoneSurrogate(key) && isIJson(item));
  }
  return true;
}
const canonicalDocument = readJson('schemas/examples/canonical-json.vectors.json');
const canonicalVectors = canonicalDocument.vectors ?? [];
if (canonicalVectors.length === 0) fail('canonical-json vectors: no vectors');
for (const entry of canonicalDocument.invalid ?? []) {
  if (isIJson(JSON.parse(entry.json))) {
    fail(`canonical-json invalid "${entry.name}": accepted, but it is not I-JSON`);
  }
}
for (const vector of canonicalVectors) {
  const value = 'json' in vector ? JSON.parse(vector.json) : vector.input;
  if (!isIJson(value)) fail(`canonical-json vector "${vector.name}": not I-JSON`);
  const actual = canonicalJson(value);
  if (actual !== vector.canonical) {
    fail(`canonical-json vector "${vector.name}": expected ${vector.canonical}, got ${actual}`);
  }
  if (vector.sha256 !== undefined && sha256Hex(actual) !== vector.sha256) {
    fail(`canonical-json vector "${vector.name}": sha256 does not match`);
  }
}

// 5. Environment specs used by the reproducibility harness.
const validateEnv = ajv.getSchema('urn:nunchi:schema:env-spec:1');
const envFiles = readdirSync(join(ROOT, 'repro', 'envs')).filter((f) => f.endsWith('.yaml'));
for (const file of envFiles)
  check(validateEnv, readYaml(`repro/envs/${file}`), `repro/envs/${file}`);

if (problems.length > 0) {
  console.error(`registry validation failed with ${problems.length} problem(s):`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

const statusCounts = {};
for (const s of signals) statusCounts[s.status] = (statusCounts[s.status] ?? 0) + 1;
const summary = Object.entries(statusCounts)
  .map(([status, count]) => `${count} ${status}`)
  .join(', ');
console.log(
  `registry ${registry.registryVersion} OK: ${signals.length} signals (${summary}); ` +
    `${SCHEMA_FILES.length} schemas, 4 examples, ${canonicalVectors.length} canonical-JSON ` +
    `vectors, ${envFiles.length} env spec(s) valid`,
);
