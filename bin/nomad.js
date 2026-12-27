#!/usr/bin/env node
import { main } from '../src/cli.js';

main().then((code) => {
  if (typeof code === 'number') process.exitCode = code;
}).catch((err) => {
  console.error(`nomad: ${err?.message || err}`);
  process.exitCode = 1;
});
