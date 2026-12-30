# Contributing to Nomad

Thanks for helping build the browser agents deserve. Nomad's superpower is
how little there is: keep it dependency-free, fast, and honest.

## Setup

```bash
git clone https://github.com/naitik980022-alt/nomad.git
cd nomad
node bin/nomad.js fetch https://example.com --dump markdown
npm test          # node --test — must be green (no network needed)
npm run bench     # report your numbers with performance changes
```

Requirements: Node ≥ 18. No install step — there are zero runtime dependencies.

## Ground rules

- **Zero new runtime dependencies.** If a change needs a package, it needs a
  very good argument in the PR description. Small, auditable code is the product.
- **Tests first for engine changes.** The suite uses local fixture servers only
  (`test/*.test.js` — core, security, compatibility, concurrency, CDP, bench).
  New behaviour gets a test; regressions get a test first. Run
  `npm run check && npm test` before pushing; CI covers Node 18/20/22 plus
  real-client CDP jobs. Releases follow `docs/release.md`.
- **Honest benchmarks.** Report medians + methodology, network time separate
  from boot/parse time. Quote `npm run bench` output on your machine.
- **Style:** ESM, no build step, `node --check` clean. Match the surrounding
  code — modules are single-purpose (`dom`, `net`, `sandbox`, `page`, …).
- **Docs travel with code.** Behaviour changes update `docs/` and, where user-
  facing, `docs.html` in the same PR.

## Where to help most

- CDP coverage (input, interception, more domains) — see `docs/cdp-playwright.md`.
- DOM/selector completeness and parser edge cases.
- Sandbox fidelity for common page scripts (without pretending to be V8).
- Benchmarks on more hardware/OSes — numbers in PRs welcome.

## Pull requests

1. Fork, branch from `main`, keep changes focused.
2. `npm test` green; paste bench output if you touched a hot path.
3. Describe *what* and *why*; call out any speed/compatibility trade-off.

## Security

Never open a public issue for a vulnerability — see [SECURITY.md](SECURITY.md).

## Code of conduct

Be kind, be specific, assume good intent. Full text: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
