// node --test .github/release/*.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  bom,
  bundled,
  goModules,
  licenses,
  npmPurl,
  pypiPurl,
  pythonRequirements,
  serialNumber,
  timestamp,
} from './sbom.mjs';
import { manifestVersion, plan } from './versions.mjs';

const FILES = {
  'packages/sdk/package.json': JSON.stringify({ name: '@nunchi/sdk', version: '0.1.0' }),
  'packages/css-probes/package.json': JSON.stringify({ version: '0.0.0' }),
  'packages/extension/package.json': JSON.stringify({ version: '0.2.0' }),
  'analysis/pyproject.toml': [
    '[project]',
    'name = "nunchi-analysis"',
    'version = "0.3.0rc1"',
    '',
    '[tool.example]',
    'version = "9.9.9"',
  ].join('\n'),
};
const read = (path) => FILES[path];

test('a branch or a pull request is a dry run of every component', () => {
  const result = plan({ event: 'push', ref: 'refs/heads/main', sha: 'abcdef0123456789', read });
  assert.equal(result.release, false);
  assert.deepEqual(
    result.npm.map((p) => [p.component, p.version]),
    [
      ['sdk', '0.1.0'],
      ['css-probes', '0.0.0'],
    ],
  );
  assert.equal(result.go, true);
  assert.equal(result.python, true);
  assert.equal(result.extension, true);
  assert.equal(result.serverVersion, '0.0.0-dev+abcdef012345');
  assert.equal(result.pythonVersion, '0.3.0rc1');
});

test('a release tag builds its component only', () => {
  const sdk = plan({ event: 'push', ref: 'refs/tags/sdk-v0.1.0', onMain: true, sha: 'x', read });
  assert.equal(sdk.release, true);
  assert.equal(sdk.component, 'sdk');
  assert.deepEqual(sdk.npm, [{ component: 'sdk', dir: 'packages/sdk', version: '0.1.0' }]);
  assert.equal(sdk.go || sdk.python || sdk.extension, false);

  const server = plan({
    event: 'push',
    ref: 'refs/tags/server/v1.2.3-rc.1',
    onMain: true,
    sha: 'x',
    read,
  });
  assert.equal(server.component, 'server');
  assert.equal(server.serverVersion, '1.2.3-rc.1');
  assert.deepEqual(server.npm, []);
  assert.equal(server.go, true);

  assert.equal(
    plan({ event: 'push', ref: 'refs/tags/analysis-v0.3.0rc1', onMain: true, sha: 'x', read })
      .python,
    true,
  );
  assert.equal(
    plan({ event: 'push', ref: 'refs/tags/extension-v0.2.0', onMain: true, sha: 'x', read })
      .extension,
    true,
  );
});

test('a release tag must name the manifest version, in its ecosystem form', () => {
  assert.throws(
    () => plan({ event: 'push', ref: 'refs/tags/sdk-v0.2.0', onMain: true, read }),
    /holds 0\.1\.0/,
  );
  assert.throws(
    () => plan({ event: 'push', ref: 'refs/tags/analysis-v0.3.0-rc.1', onMain: true, read }),
    /not a valid python/,
  );
  assert.throws(
    () => plan({ event: 'push', ref: 'refs/tags/extension-v0.2.0-beta', onMain: true, read }),
    /not a valid/,
  );
  assert.throws(
    () => plan({ event: 'push', ref: 'refs/tags/server/v1.2', onMain: true, read }),
    /not a valid go/,
  );
  assert.throws(
    () => plan({ event: 'push', ref: 'refs/tags/v0.1.0', onMain: true, read }),
    /names no component/,
  );
});

test('only a pushed tag releases; a manual run or a pull request on a tag is a dry run', () => {
  for (const event of ['workflow_dispatch', 'pull_request', 'schedule']) {
    const result = plan({ event, ref: 'refs/tags/sdk-v9.9.9', sha: 'abc', onMain: true, read });
    assert.equal(result.release, false, event);
    assert.equal(result.tag, '');
    assert.equal(result.go, true);
  }
});

test('a release tag must be on a commit of main', () => {
  assert.throws(
    () => plan({ event: 'push', ref: 'refs/tags/sdk-v0.1.0', sha: 'x', onMain: false, read }),
    /main does not contain/,
  );
  assert.throws(
    () => plan({ event: 'push', ref: 'refs/tags/sdk-v0.1.0', sha: 'x', read }),
    /main does not contain/,
  );
});

test('the Python version is the [project] table', () => {
  assert.equal(manifestVersion('analysis', read), '0.3.0rc1');
  assert.equal(manifestVersion('server', read), undefined);
});

test('purls encode the npm scope and normalize PyPI names', () => {
  assert.equal(npmPurl('@nunchi/sdk', '1.0.0'), 'pkg:npm/%40nunchi/sdk@1.0.0');
  assert.equal(npmPurl('tldts', '7.0.0'), 'pkg:npm/tldts@7.0.0');
  assert.equal(pypiPurl('Foo_Bar.baz', '1.0'), 'pkg:pypi/foo-bar-baz@1.0');
});

test('licences are SPDX expressions where they can be', () => {
  assert.deepEqual(licenses('MIT'), [{ expression: 'MIT' }]);
  assert.deepEqual(licenses('(MIT OR Apache-2.0)'), [{ expression: '(MIT OR Apache-2.0)' }]);
  assert.deepEqual(licenses('see the licence text'), [
    { license: { name: 'see the licence text' } },
  ]);
  assert.equal(licenses(undefined), undefined);
});

test('the serial number is a stable UUID', () => {
  const serial = serialNumber('a.tgz', 'ff');
  assert.equal(serial, serialNumber('a.tgz', 'ff'));
  assert.notEqual(serial, serialNumber('a.tgz', 'fe'));
  assert.match(
    serial,
    /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test('the time stamp is SOURCE_DATE_EPOCH', () => {
  assert.equal(timestamp({ SOURCE_DATE_EPOCH: '1766000000' }), '2025-12-17T19:33:20Z');
  assert.throws(() => timestamp({ SOURCE_DATE_EPOCH: '1.5' }), /whole seconds/);
});

test('Go modules come from the build information, replacements as built', () => {
  const { components, edges } = goModules(
    {
      GoVersion: 'go1.26.3',
      Deps: [
        { Path: 'golang.org/x/net', Version: 'v0.65.0', Sum: 'h1:abc=' },
        {
          Path: 'example.com/a',
          Version: 'v1.0.0',
          Replace: { Path: 'example.com/fork', Version: 'v1.0.1', Sum: 'h1:def=' },
        },
      ],
    },
    'root',
  );
  assert.deepEqual(
    components.map((c) => c.purl),
    [
      'pkg:golang/golang.org/x/net@v0.65.0',
      'pkg:golang/example.com/fork@v1.0.1',
      'pkg:golang/stdlib@1.26.3',
    ],
  );
  assert.deepEqual(components[1].properties, [
    { name: 'nunchi:go:sum', value: 'h1:def=' },
    { name: 'nunchi:go:replaces', value: 'example.com/a@v1.0.0' },
  ]);
  assert.equal(edges.get('root').length, 3);
});

test('Python requirements keep their markers', () => {
  const { components } = pythonRequirements(
    ['# comment', 'Foo-Bar==1.2', 'baz[extra]==3.0 ; python_version < "3.12"', ''].join('\n'),
    'root',
  );
  assert.deepEqual(
    components.map((c) => [c.purl, c.properties?.[0].value]),
    [
      ['pkg:pypi/foo-bar@1.2', undefined],
      ['pkg:pypi/baz@3.0', 'python_version < "3.12"'],
    ],
  );
  assert.throws(() => pythonRequirements('foo>=1', 'root'), /cannot read/);
});

test('the document lists every component once, with its dependencies', () => {
  const { components, edges } = bundled(
    [{ name: 'tldts', version: '7.6.4', license: 'MIT', homepage: 'https://example.com' }],
    'ext',
  );
  const document = bom({
    artifact: 'ext.zip',
    digest: 'ab'.repeat(32),
    root: { type: 'application', 'bom-ref': 'ext', name: 'nunchi-extension', version: '0.1.0' },
    components,
    edges,
    commit: 'c0ffee',
    time: '2026-01-01T00:00:00Z',
  });
  assert.equal(document.specVersion, '1.6');
  assert.deepEqual(document.metadata.component.hashes, [
    { alg: 'SHA-256', content: 'ab'.repeat(32) },
  ]);
  assert.deepEqual(document.dependencies, [
    { ref: 'ext', dependsOn: ['pkg:npm/tldts@7.6.4'] },
    { ref: 'pkg:npm/tldts@7.6.4' },
  ]);
  assert.throws(
    () =>
      bom({
        artifact: 'x',
        digest: '00',
        root: { 'bom-ref': 'a' },
        components: [{ 'bom-ref': 'a' }],
        edges: new Map(),
        time: 't',
      }),
    /duplicate bom-ref/,
  );
});
