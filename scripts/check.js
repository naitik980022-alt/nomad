// Syntax check for every JS file in the repo (used by CI as `npm run check`).
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const roots = ['bin', 'src', 'bench', 'test', 'examples', 'scripts'];
const files = [];
function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const p = path.join(dir, entry);
    if (statSync(p).isDirectory()) walk(p);
    else if (p.endsWith('.js') || p.endsWith('.mjs')) files.push(p);
  }
}
for (const r of roots) {
  try { walk(r); } catch { /* missing dir */ }
}

let failed = 0;
for (const file of files.sort()) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    failed++;
    console.error(`FAIL ${file}: ${err.stderr?.toString() || err.message}`);
  }
}
if (failed) process.exit(1);
console.log(`check: ${files.length} files pass node --check`);
