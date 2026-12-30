# Release & compatibility policy

## Versioning

Nomad follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
with the usual 0.x caveat: while `major == 0`, minor releases may include
changes that would be breaking in 1.x — in practice, tightening of security
defaults (e.g. 0.2.0 blocking private hosts by default) and removal of
undocumented behaviour. The single source of truth for the version is
`src/version.js`; `package.json` must match (enforced by tests and by the
release workflow).

## Compatibility guarantees

Within a minor version line, Nomad maintains compatibility for:

- **CLI**: subcommands (`fetch`, `serve`, `mcp`, `bench`), flags documented
  in `docs/cli-reference.md`, stdout/stderr separation, and exit codes
  (`0` success, `1` fetch/HTTP error, `2` usage).
- **Library API**: `Browser`, `Page` methods (`goto`, `evaluate`, `click`,
  `fill`, `waitForSelector`, `text`, `markdown`, `links`, …) and options
  documented in `docs/quickstart.md`, including `allowPrivateHosts`,
  `maxPages`, and `maxConcurrentNavigations`.
- **CDP**: the subset table in `docs/cdp-playwright.md`. Methods listed as
  implemented keep their signatures and reply shapes; the server stays
  tolerant of unknown methods (empty ack) so newer clients keep working.
  Verified against current `puppeteer-core` and `playwright-core` in
  `test/cdp-clients.test.js` (CI job `cdp-clients`).
- **MCP**: the tool names and schemas in `docs/mcp.md`.
- **HTTP API**: `/json/*` discovery and `/api/*` endpoints' request/response
  shapes.

Not guaranteed: internal module layout (`src/*` beyond the documented
exports in `src/index.js`), dummy layout geometry values, and exact
error-message text. Security defaults may tighten in any minor release;
opt-ins (`allowPrivateHosts`, `--allow-private`) are the supported escape
hatch and are themselves stable API.

## Cutting a release

1. Bump `src/version.js` and `package.json` to the same version.
2. Add a `CHANGELOG.md` entry for the new version.
3. `npm run check && npm test && npm run bench`
4. Commit, tag `vX.Y.Z`, push the tag. The release workflow verifies the
   tag matches `package.json`, re-runs the suite, creates the GitHub
   release, and publishes to npm when `NPM_TOKEN` is configured.

## Deprecations

Deprecated API is marked in docs and kept for at least one minor release
with a warning where practical, then removed in a later minor (0.x) or
major (≥1.0) release, noted in the changelog.
