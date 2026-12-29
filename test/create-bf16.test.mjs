import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseCreateArgs, scaffoldProject } from '../bin/create-bf16.mjs';
import {
  buildTemplateFiles,
  clearCliManifestCache,
  DEFAULT_MODEL,
  fetchCliManifest,
  jsString,
  TEMPLATES,
} from '../src/templates.mjs';

test('parseCreateArgs handles positional dir and --template flags', () => {
  const a = parseCreateArgs(['demo-app', '--template=nextjs', '--force']);
  assert.equal(a.targetDir, 'demo-app');
  assert.equal(a.template, 'nextjs');
  assert.equal(a.force, true);
});

test('scaffoldProject creates valid files for every template and guards non-empty dirs', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'create-bf16-test-'));
  try {
    for (const tpl of TEMPLATES) {
      const dirName = `app-${tpl}`;
      const res = scaffoldProject({ targetDir: dirName, template: tpl, cwd: tmpRoot });
      assert.equal(res.template, tpl);
      const pkg = JSON.parse(
        fs.readFileSync(path.join(res.destDir, 'package.json'), 'utf8')
      );
      assert.equal(pkg.name, dirName);
      assert.equal(fs.existsSync(path.join(res.destDir, '.env.example')), true);
      assert.equal(fs.existsSync(path.join(res.destDir, 'README.md')), true);
    }

    assert.throws(
      () => scaffoldProject({ targetDir: 'app-node', template: 'node', cwd: tmpRoot }),
      /not empty/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('hydrates live flagship model and model comments across all 3 templates from /v1/cli-manifest.json', async () => {
  clearCliManifestCache();
  const futureManifest = {
    schema_version: 1,
    defaults: { flagship: 'acme/future-v9-uncensored' },
    models: [
      {
        id: 'acme/future-v9-uncensored',
        name: 'Acme Future V9',
        is_router: false,
        pricing_per_million: { input: 0.11, cached_input: 0.02, output: 0.44 },
      },
    ],
  };

  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    return { ok: true, status: 200, json: async () => futureManifest };
  };
  const m1 = await fetchCliManifest({ fetchImpl: mockFetch });
  const m2 = await fetchCliManifest({ fetchImpl: mockFetch });
  assert.equal(m1, m2);
  assert.equal(calls, 1);

  for (const tpl of TEMPLATES) {
    const files = buildTemplateFiles({
      projectName: `demo-${tpl}`,
      template: tpl,
      manifest: m1,
    });
    assert.match(files['.env.example'], /BF16_MODEL=acme\/future-v9-uncensored/);
    assert.match(files['.env.example'], /\$0\.11 in \/ \$0\.44 out/);
  }

  clearCliManifestCache();
  const offline = await fetchCliManifest({
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(offline, null);
  const fallbackFiles = buildTemplateFiles({
    projectName: 'demo-offline',
    template: 'ai-sdk',
    manifest: null,
  });
  assert.match(fallbackFiles['.env.example'], new RegExp(`BF16_MODEL=${DEFAULT_MODEL}`));
  clearCliManifestCache();
});

const BAD_MODEL_IDS = [
  "x'; console.log('INJECTED'); '",
  "x'\n+ console.log('INJECTED') + '",
  'x\nINJECTED=1',
  '$(echo INJECTED)',
  'x`echo INJECTED`',
  'x INJECTED',
  '--INJECTED',
  `INJECTED/${'x'.repeat(128)}`,
  ['INJECTED'],
  { a: 'INJECTED' },
  42,
  '',
];

test('model IDs with unexpected characters leave no trace in any template', () => {
  for (const id of BAD_MODEL_IDS) {
    const model = { id, pricing_per_million: { input: 1, output: 2 } };
    const good = { id: 'acme/v9', pricing_per_million: { input: 'INJECTED' } };
    for (const template of TEMPLATES) {
      const build = (manifest) =>
        buildTemplateFiles({ projectName: 'demo', template, manifest });
      const defaults = { flagship: id };
      assert.deepEqual(build({ defaults, models: [model] }), build(null));
      const files = build({ defaults, models: [model, good, null] });
      assert.equal(JSON.stringify(files).includes('INJECTED'), false);
      assert.match(files['.env.example'], /^#   acme\/v9$/m);
      assert.ok(files['.env.example'].includes(`\nBF16_MODEL=${DEFAULT_MODEL}\n`));
    }
  }
});

test('jsString keeps plain IDs as they are and escapes everything else', () => {
  assert.equal(jsString(DEFAULT_MODEL), `'${DEFAULT_MODEL}'`);
  for (const value of ["a'b", 'a"b', 'a\\', "\\'", 'a\nb\r\u2028', '${x}`']) {
    const res = spawnSync(
      process.execPath,
      ['-e', `process.stdout.write(${jsString(value)})`],
      { encoding: 'utf8' }
    );
    assert.equal(res.stdout, value);
  }
});
