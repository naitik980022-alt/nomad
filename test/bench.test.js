// Nomad benchmark-suite tests — run with `npm test` (node --test).
// Verifies stats math, per-sample error isolation, and that the Chrome
// comparison degrades gracefully when optional tooling is absent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bench, benchCompare, summarize, runBench, formatBench } from '../bench/bench.js';

test('summarize: median/min/max/mean/stddev/p95 on a known dataset', () => {
  const s = summarize([10, 2, 4, 1, 3, 100, 5]);
  assert.equal(s.n, 7);
  assert.equal(s.min, 1);
  assert.equal(s.max, 100);
  assert.equal(s.median, 4);
  assert.ok(Math.abs(s.mean - 125 / 7) < 1e-9);
  assert.ok(s.stddev > 30, 'stddev should reflect the outlier');
  assert.equal(s.p95, 100);
  const empty = summarize([], ['boom']);
  assert.equal(empty.median, null);
  assert.equal(empty.errors, 1);
});

test('bench: samples collected, all samples succeed, machine info present', async () => {
  const r = await bench({ runs: 4, warmup: 1 });
  assert.equal(r.stats.boot.n, 4);
  assert.equal(r.stats.bootParse.n, 4);
  assert.equal(r.stats.boot.errors, 0);
  assert.ok(r.bootParseMs > 0 && r.bootParseMs < 500, `bootParseMs=${r.bootParseMs}`);
  assert.ok(r.machine && r.machine.node && r.machine.cpuCount >= 1);
  assert.match(formatBench(r), /Nomad benchmark/);
});

test('bench: failing fetch samples are isolated and reported, not fatal', async () => {
  // Loopback is blocked by default -> deterministic failure without network.
  const r = await bench({ runs: 2, warmup: 0, url: 'http://127.0.0.1:9/x' });
  assert.equal(r.stats.fetch.n, 0);
  assert.equal(r.stats.fetch.errors, 2);
  assert.equal(r.fetchMs, null);
  assert.ok(r.bootParseMs !== null, 'boot measures must survive fetch failures');
});

test('benchCompare: returns Nomad numbers, and Chrome numbers only if tooling exists', async () => {
  const c = await benchCompare({ runs: 2 });
  assert.ok(c.nomad && typeof c.nomad.median === 'number', 'Nomad side of identical workload must measure');
  if (c.available) {
    assert.ok(c.chrome && c.chrome.median > 0);
    assert.ok(typeof c.ratio === 'number' && c.ratio > 0);
  } else {
    assert.ok(typeof c.reason === 'string' && c.reason.length > 0, 'unavailable must explain itself');
  }
});

test('bench reports memory delta and concurrency throughput when requested', async () => {
  const r = await bench({ runs: 4, warmup: 1, concurrency: 2 });
  assert.ok(r.memory && typeof r.memory.deltaBytes === 'number');
  assert.ok(r.memory.rssAfterBytes >= r.memory.rssBeforeBytes - 50 * 1024 * 1024, 'rss sane');
  assert.ok(r.concurrency && r.concurrency.tasks === 4 && r.concurrency.concurrency === 2);
  assert.ok(r.concurrency.pagesPerSec > 0, `pagesPerSec=${r.concurrency.pagesPerSec}`);
  assert.equal(r.concurrency.errors.length, 0);
  assert.match(formatBench(r), /pages\/s/);
});

test('runBench without compare has no compare section', async () => {
  const r = await runBench({ runs: 2, warmup: 0 });
  assert.equal(r.compare, undefined);
  assert.doesNotMatch(formatBench(r), /identical fixture workload/);
});
