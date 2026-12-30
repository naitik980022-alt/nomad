// Process-isolation tests — run with `npm test` (node --test).
// Verifies default script execution happens in a restricted child process:
// page scripts cannot see host env/secrets, cannot read the host
// filesystem on Node >= 22 (permission model), and the child is cleaned
// up when the page closes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Browser } from '../src/index.js';

const major = Number(process.versions.node.split('.')[0]);

test('default isolation is process; vm is an explicit opt-out', async () => {
  const proc = new Browser();
  assert.equal(proc._scriptIsolation, 'process');
  await proc.close();
  const vm = new Browser({ scriptIsolation: 'vm' });
  assert.equal(vm._scriptIsolation, 'vm');
  await vm.close();
  assert.throws(() => new Browser({ scriptIsolation: 'nope' }), /scriptIsolation/);
});

test('page script vm-escape cannot reach host env/secrets (process boundary)', async () => {
  process.env.NOMAD_TEST_SECRET = 'topsecret-value';
  try {
    const browser = new Browser();
    const page = await browser.newPage();
    const html = `<html><head><title>P</title></head><body><div id="m">pending</div>
    <script>
      const out = [];
      try {
        const F = document.constructor.constructor;
        const p = F('return process')();
        out.push('pid:' + (p.pid === process.pid ? 'PARENT' : 'child'));
        out.push('env:' + (p.env && p.env.NOMAD_TEST_SECRET !== undefined ? 'LEAKED' : 'clean'));
        try {
          const fs = p.mainModule.require('fs');
          fs.readFileSync('/etc/hosts', 'utf8');
          out.push('fs:read');
        } catch (e) { out.push('fs:denied'); }
      } catch (e) { out.push('escape:denied'); }
      document.getElementById('m').textContent = out.join(' ');
    </script></body></html>`;
    await page.goto('data:text/html;base64,' + Buffer.from(html).toString('base64'));
    const marker = page.$('#m').textContent;
    assert.doesNotMatch(marker, /topsecret-value/, 'host secret must never reach page context');
    assert.doesNotMatch(marker, /env:LEAKED|pid:PARENT/, `escape reached host process: ${marker}`);
    assert.match(marker, /env:clean|escape:denied/);
    if (major >= 22) {
      assert.doesNotMatch(marker, /fs:read/, 'Node permission model must deny fs read outside src/');
    }
    await browser.close();
  } finally {
    delete process.env.NOMAD_TEST_SECRET;
  }
});

test('process mode: evaluate, storage and DOM state persist across calls in the child', async () => {
  const browser = new Browser();
  const page = await browser.fetch('data:text/html,<html><head><title>T</title></head><body><h1 id="h">one</h1></body></html>');
  await page.evaluate(() => { localStorage.setItem('k', 'v1'); document.querySelector('h1').textContent = 'two'; });
  // Next evaluate runs in the SAME child: prior DOM/storage writes visible.
  assert.equal(await page.evaluate(() => localStorage.getItem('k')), 'v1');
  assert.equal(await page.evaluate(() => document.querySelector('h1').textContent), 'two');
  assert.equal(page.$('#h').textContent, 'two', 'parent snapshot must reflect child DOM');
  await browser.close();
});

test('process child is killed on page close', async () => {
  const browser = new Browser();
  const page = await browser.fetch('data:text/html,<html><head><title>T</title></head><body><script>window.__x = 1;</script></body></html>');
  assert.ok(page._processSession, 'process session should exist after script run');
  const child = page._processSession.child;
  assert.ok(child && child.pid, 'child process should be alive');
  await page.close();
  assert.equal(page._processSession, null);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(child.killed, true);
});

test('vm opt-out: evaluate still works in-process', async () => {
  const browser = new Browser({ scriptIsolation: 'vm' });
  const page = await browser.fetch('data:text/html,<html><head><title>VM</title></head><body></body></html>');
  assert.equal(await page.evaluate(() => document.title), 'VM');
  await browser.close();
});
