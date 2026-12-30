// Release-maturity tests — run with `npm test` (node --test).
// Guards the single-source version, changelog, and CI/release automation
// so they cannot silently drift apart.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { NOMAD_VERSION } from '../src/index.js';
import { DEFAULT_USER_AGENT } from '../src/net.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('version is single-sourced: package.json == NOMAD_VERSION == lockfile == UA', () => {
  const pkg = JSON.parse(read('../package.json'));
  assert.equal(pkg.version, NOMAD_VERSION);
  const lock = JSON.parse(read('../package-lock.json'));
  assert.equal(lock.version, NOMAD_VERSION);
  assert.equal(lock.packages[''].version, NOMAD_VERSION);
  assert.ok(DEFAULT_USER_AGENT.includes(`Nomad/${NOMAD_VERSION}`), DEFAULT_USER_AGENT);
  assert.match(NOMAD_VERSION, /^\d+\.\d+\.\d+$/);
});

test('CHANGELOG documents the current version', () => {
  const changelog = read('../CHANGELOG.md');
  assert.ok(changelog.includes(`## [${NOMAD_VERSION}]`), 'changelog must have a section for the current version');
});

test('CI and release workflows exist and run the suite', () => {
  for (const f of ['../.github/workflows/ci.yml', '../.github/workflows/release.yml']) {
    assert.ok(existsSync(new URL(f, import.meta.url)), f);
  }
  const ci = read('../.github/workflows/ci.yml');
  assert.match(ci, /npm test/);
  assert.match(ci, /node-version|node: \[/);
  const release = read('../.github/workflows/release.yml');
  assert.match(release, /tags:/);
  assert.match(release, /npm publish/);
});

test('package scripts expose check + client tests + bench compare', () => {
  const pkg = JSON.parse(read('../package.json'));
  assert.equal(pkg.scripts.check, 'node scripts/check.js');
  assert.match(pkg.scripts.test, /node --test/);
  assert.ok(pkg.scripts['test:clients']?.includes('cdp-clients'));
  assert.ok(pkg.scripts['bench:compare']?.includes('--compare'));
  assert.equal(pkg.dependencies, undefined, 'Nomad must stay zero-dependency');
});

test('TypeScript definitions ship and match the public API surface', () => {
  const pkg = JSON.parse(read('../package.json'));
  assert.equal(pkg.types, 'types/index.d.ts');
  const dts = read('../types/index.d.ts');
  for (const name of ['class Browser', 'class Page', 'class CookieJar', 'function fetchURL', 'interface BrowserOptions', 'scriptIsolation', 'metadata()']) {
    assert.ok(dts.includes(name), `types/index.d.ts must declare ${name}`);
  }
  assert.ok(pkg.files.includes('types'), 'types must be published in the npm package');
});
