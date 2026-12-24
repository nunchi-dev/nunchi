#!/usr/bin/env node
// Validates the signal registry, the JSON Schemas, their examples and the environment specs.
// Exits with status 1 and prints every problem found.
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020Module from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import {
  ADAPTER_REQUIRES_PATH,
  adapterRequiresProblems,
  CATEGORY_BY_PREFIX,
  expectedCatalogRefs,
  loadAdapterRequires,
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
  'schemas/visitor-report.schema.json',
  'schemas/report-stats.schema.json',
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

/** Examples read so far; every file in schemas/examples must be validated. */
const examples = new Set();
function readExample(file) {
  examples.add(file);
  return readJson(`schemas/examples/${file}`);
}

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
  if (s.sideEffects?.includes('plays_sound') && !(s.tier === 'T4' && permissions.length > 0)) {
    fail(`${s.id}: plays_sound is only allowed for tier T4 behind requires.permission`);
  }
  if (s.requires?.consentCall && permissions.length === 0) {
    fail(`${s.id}: requires.consentCall needs requires.permission (the grant of that click)`);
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
const payload = readExample('collect-payload.example.json');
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

const manifest = readExample('evidence-bundle.manifest.example.json');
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

const planRequest = readExample('plan-request.example.json');
check(ajv.getSchema('urn:nunchi:schema:plan-request:1'), planRequest, 'plan-request example');
if (planRequest.env && planRequest.envDigest !== sha256Hex(canonicalJson(planRequest.env))) {
  fail('plan-request example: envDigest is not the SHA-256 of the canonical env summary');
}
if (payload.envDigest !== planRequest.envDigest) {
  fail('collect-payload example: envDigest differs from the plan-request example');
}

const plan = readExample('collection-plan.example.json');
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
const canonicalDocument = readExample('canonical-json.vectors.json');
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

// 5. Read models of the demo API (docs/specs/visitor-report.md, docs/specs/demo-api.md).
const SEVERITY_RANK = { high: 0, medium: 1, low: 2, info: 3 };
const LAYER_RANK = { client: 0, network: 1, model: 2 };
const DAY_MS = 86_400_000;

/** Registry ids a read model names, outside free-form values (params, components). */
function namedSignals(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) namedSignals(item, out);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      if (key === 'params' || key === 'components') continue;
      if (key === 'signal' && typeof inner === 'string') out.push(inner);
      else if (/^(signals|matchedSignals|differingSignals)$/.test(key) && Array.isArray(inner)) {
        // report-stats `signals` holds objects that name their signal.
        for (const item of inner) {
          if (typeof item === 'string') out.push(item);
          else namedSignals(item, out);
        }
      } else namedSignals(inner, out);
    }
  }
  return out;
}
function checkSignals(data, label) {
  for (const id of new Set(namedSignals(data))) {
    if (!byId.has(id)) fail(`${label}: unknown signal id ${id}`);
  }
}
function checkWindow(window, label) {
  if (!window) return;
  const days = (Date.parse(window.to) - Date.parse(window.from)) / DAY_MS + 1;
  if (window.days !== days) fail(`${label}: window.days is not the number of days from..to`);
}
const isSorted = (keys) => keys.every((key, i) => i === 0 || keys[i - 1] <= key);

const report = readExample('visitor-report.example.json');
check(ajv.getSchema('urn:nunchi:schema:visitor-report:1'), report, 'visitor-report example');
checkSignals(report, 'visitor-report example');
for (const [kind, verdict] of Object.entries(report.verdicts ?? {})) {
  const keys = (verdict.evidence ?? []).map((e) => `${SEVERITY_RANK[e.severity]} ${e.ruleId}`);
  if (!isSorted(keys)) fail(`visitor-report example: ${kind} evidence is not ordered by severity`);
}
const uniqueness = report.uniqueness;
if (uniqueness) {
  checkWindow(uniqueness.window, 'visitor-report example');
  if (uniqueness.oneIn !== (uniqueness.sampleSize + 1) / (uniqueness.matches + 1)) {
    fail('visitor-report example: uniqueness.oneIn is not (sampleSize + 1) / (matches + 1)');
  }
}
const storage = report.storage;
if (storage?.retainUntil && Date.parse(storage.retainUntil) <= Date.parse(report.generatedAt)) {
  fail('visitor-report example: storage.retainUntil is not after generatedAt');
}
const revisitTest = storage?.revisitTest;
if (revisitTest && Date.parse(revisitTest.expiresAt) > Date.parse(storage.retainUntil)) {
  fail('visitor-report example: the re-visit test outlives the session data');
}
const earlier = storage?.earlierContributions;
if (earlier && Date.parse(earlier.retainUntil) <= Date.parse(report.generatedAt)) {
  fail('visitor-report example: an earlier contribution is listed past its deletion time');
}
const adapterKeys = (report.adapters ?? []).map((a) => `${LAYER_RANK[a.layer]}${a.fidelity}`);
if (!isSorted(adapterKeys)) {
  fail('visitor-report example: adapters are not ordered client, network, model (B before C)');
}

const revisit = readExample('revisit-result.example.json');
check(
  ajv.getSchema('urn:nunchi:schema:visitor-report:1#/$defs/revisitResult'),
  revisit,
  'revisit-result example',
);
checkSignals(revisit, 'revisit-result example');
if (revisit.algorithm === 'revisit-layers-v1') {
  const { browserFP, deviceFP } = revisit.layers ?? {};
  const outcome =
    browserFP === 'same' ? 'same-visitor' : deviceFP === 'same' ? 'probable-link' : 'new-visitor';
  if (revisit.outcome !== outcome) {
    fail(`revisit-result example: layers give ${outcome}, not ${revisit.outcome}`);
  }
  if (revisit.score !== null || revisit.thresholds !== null) {
    fail('revisit-result example: revisit-layers-v1 has no score or thresholds');
  }
}

const stats = readExample('report-stats.example.json');
check(ajv.getSchema('urn:nunchi:schema:report-stats:1'), stats, 'report-stats example');
checkSignals(stats, 'report-stats example');
checkWindow(stats.window, 'report-stats example');
const minCount = stats.minCount ?? 10;
const statsRows = [
  ...(stats.cohorts ?? []),
  ...(stats.signals ?? []).flatMap((s) => s.byOs),
  ...(stats.rules ?? []).flatMap((r) => r.byOs),
];
if (statsRows.some((row) => row.sampleSize < minCount)) {
  fail('report-stats example: a per-OS row is below minCount');
}
for (const s of stats.signals ?? []) {
  for (const row of s.byOs) {
    const listed = row.topValues.reduce((sum, v) => sum + v.count, 0);
    if (row.topValues.some((v) => v.count < minCount)) {
      fail(`report-stats example: ${s.signal} lists a value seen fewer than minCount times`);
    }
    if (listed + row.otherCount !== row.sampleSize) {
      fail(`report-stats example: ${s.signal} (${row.os}) values do not add up to sampleSize`);
    }
  }
}
for (const r of stats.rules ?? []) {
  for (const row of r.byOs) {
    if (row.hits > row.evaluated || row.evaluated > row.sampleSize || row.evaluated < minCount) {
      fail(`report-stats example: ${r.ruleId} (${row.os}) needs hits <= evaluated <= sampleSize`);
    }
  }
}

const anomalies = readExample('report-anomalies.example.json');
check(
  ajv.getSchema('urn:nunchi:schema:report-stats:1#/$defs/anomalyPage'),
  anomalies,
  'report-anomalies example',
);
checkSignals(anomalies, 'report-anomalies example');
const observed = (anomalies.items ?? []).map((a) => a.observedAt);
if (!isSorted([...observed].reverse()))
  fail('report-anomalies example: items are not newest first');
const IP_ADDRESS = /^(\d{1,3}(\.\d{1,3}){3}|[0-9a-f]*:[0-9a-f:]*:[0-9a-f]*)$/i;
for (const item of anomalies.items ?? []) {
  for (const value of Object.values(item.params ?? {}).flat()) {
    if (typeof value === 'string' && IP_ADDRESS.test(value)) {
      fail(`report-anomalies example: ${item.ruleId} params carry a full address (${value})`);
    }
  }
}

const exampleFiles = readdirSync(join(ROOT, 'schemas', 'examples')).filter((f) =>
  f.endsWith('.json'),
);
for (const file of exampleFiles) {
  if (!examples.has(file)) fail(`schemas/examples/${file} is not validated`);
}

// 6. Environment specs used by the reproducibility harness.
const validateEnv = ajv.getSchema('urn:nunchi:schema:env-spec:1');
const envFiles = readdirSync(join(ROOT, 'repro', 'envs')).filter((f) => f.endsWith('.yaml'));
for (const file of envFiles)
  check(validateEnv, readYaml(`repro/envs/${file}`), `repro/envs/${file}`);

// 6. Service fingerprint adapters' requirements, from which codegen builds ADAPTERS_BY_SIGNAL.
const adapterRequires = loadAdapterRequires();
if (adapterRequires !== null) {
  for (const problem of adapterRequiresProblems(adapterRequires, new Set(byId.keys()), byId)) {
    fail(`${ADAPTER_REQUIRES_PATH}: ${problem}`);
  }
}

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
    `${SCHEMA_FILES.length} schemas, ${examples.size} examples, ${canonicalVectors.length} ` +
    `canonical-JSON vectors, ${envFiles.length} env spec(s) valid; ` +
    `requires of ${adapterRequires?.adapters.length ?? 0} adapter(s) valid`,
);
