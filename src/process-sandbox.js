// Nomad process sandbox — runs page scripts in a restricted child process
// (src/script-worker.js) instead of in-process via node:vm.
//
// Why: node:vm is explicitly not a security boundary (Node docs). A page
// script that escapes its vm context in-process gets the host process —
// filesystem, environment, credentials, network. In a child process with
// an empty environment, a tmpdir cwd, the Node permission model (≥22) and
// parent-mediated network fetch, the same escape is contained to a
// disposable process that holds nothing of value and is SIGKILLed on page
// close.
//
// One child process per Page (spawned lazily, reused across navigations
// and evaluate calls) so listeners/timers/DOM state persist in the child
// across jobs, as in a real page. The parent keeps a serialized snapshot
// of the document/storage for its synchronous read APIs.

import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { fetchURL } from './net.js';
import { serializeNode } from './dom.js';

const WORKER_PATH = fileURLToPath(new URL('./script-worker.js', import.meta.url));
const SRC_DIR = path.dirname(WORKER_PATH);

function permissionExecArgv() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 22) {
    // fs read limited to src/ (module loading), no fs write, no child_process.
    return ['--no-warnings', '--experimental-permission', `--allow-fs-read=${SRC_DIR}`];
  }
  return ['--no-warnings'];
}

export function serializeDocument(page) {
  const doc = page._document;
  return doc.documentElement ? serializeNode(doc.documentElement) : doc.outerHTML;
}

export class ScriptProcessSession {
  constructor(page) {
    this.page = page;
    this.child = null;
    this.seq = 0;
    this.pending = new Map(); // jobId -> {resolve, reject, timer}
    this._stderrTail = '';
  }

  _spawn() {
    if (this.child) return;
    const child = fork(WORKER_PATH, [], {
      env: {},
      cwd: os.tmpdir(),
      silent: true,
      execArgv: permissionExecArgv(),
    });
    this.child = child;
    if (child.stdout) child.stdout.on('data', (d) => process.stderr.write(d));
    if (child.stderr) {
      child.stderr.on('data', (d) => {
        this._stderrTail = (this._stderrTail + d.toString()).slice(-2000);
        process.stderr.write(d);
      });
    }
    child.on('message', async (m) => {
      if (!m || typeof m !== 'object') return;
      if (m.type === 'fetch') {
        const browser = this.page._browser;
        try {
          const res = await fetchURL(m.url, {
            userAgent: browser._userAgent,
            jar: browser._jar,
            blockTrackers: browser._blockTrackers,
            timeoutMs: browser._timeoutMs,
            allowPrivateHosts: browser._allowPrivateHosts,
            allowFileAccess: browser._allowFileAccess,
            maxResponseBytes: browser._maxResponseBytes,
            extraHeaders: browser._extraHeaders,
            signal: this.page._navAbort?.signal,
          });
          child.send({ type: 'fetch-result', id: m.id, status: res.status, body: res.body, headers: Object.fromEntries(res.headers.entries()) });
        } catch (err) {
          try { child.send({ type: 'fetch-result', id: m.id, error: String(err?.message || err) }); } catch { /* child gone */ }
        }
      } else if (m.type === 'job-done') {
        const entry = this.pending.get(m.jobId);
        if (!entry) return;
        this.pending.delete(m.jobId);
        clearTimeout(entry.timer);
        entry.resolve(m);
      }
    });
    const onGone = (err) => {
      this.child = null;
      for (const [jobId, entry] of this.pending) {
        this.pending.delete(jobId);
        clearTimeout(entry.timer);
        entry.reject(err);
      }
    };
    child.on('error', (err) => onGone(err));
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = null;
      if (this.pending.size) {
        onGone(new Error(`Script process exited (code=${code} signal=${signal})${this._stderrTail ? `: ${this._stderrTail.trim().slice(-300)}` : ''}`));
      }
    });
  }

  async run({ mode, scripts = [], expression = null, action = null, settleMs = 500 } = {}) {
    this._spawn();
    const child = this.child;
    const page = this.page;
    const browser = page._browser;
    const jobId = ++this.seq;
    const deadlineMs = settleMs + 15000;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(jobId);
        this.close();
        reject(new Error(`Script process job timed out after ${deadlineMs}ms`));
      }, deadlineMs);
      timer.unref?.();
      this.pending.set(jobId, { resolve, reject, timer });
    });
    try {
      child.send({
        type: 'job',
        jobId,
        mode,
        scripts,
        expression,
        action,
        html: serializeDocument(page),
        url: page._url,
        storage: { local: [...browser._localStorage.entries()], session: [...browser._sessionStorage.entries()] },
        cookies: browser._jar.all(),
        settings: {
          userAgent: browser._userAgent,
          blockTrackers: browser._blockTrackers,
          timeoutMs: browser._timeoutMs,
          allowPrivateHosts: browser._allowPrivateHosts,
          allowFileAccess: browser._allowFileAccess,
          maxResponseBytes: browser._maxResponseBytes,
            extraHeaders: browser._extraHeaders,
        },
        settleMs,
      });
    } catch (err) {
      this.pending.delete(jobId);
      throw err;
    }
    return promise;
  }

  close() {
    for (const [jobId, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Script process session closed'));
    }
    this.pending.clear();
    if (this.child) {
      const child = this.child;
      this.child = null;
      try { child.disconnect(); } catch { /* ignore */ }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }
}

/** One-off job in a throwaway child (kept for simple callers/tests). */
export async function runInScriptProcess(page, opts = {}) {
  const session = new ScriptProcessSession(page);
  try {
    return await session.run(opts);
  } finally {
    session.close();
  }
}
