# Security policy

Nomad executes real, untrusted JavaScript from arbitrary web pages (in a
sandboxed VM) and fetches arbitrary URLs. We take reports seriously and
appreciate responsible disclosure.

## Reporting a vulnerability

**Do not report security issues through public GitHub issues, pull requests,
or discussions.**

Use GitHub's private vulnerability reporting on this repository
(Security → Report a vulnerability), or contact the maintainers through the
repository. Please include:

- Affected component (parser, sandbox, CDP server, CLI) and version/commit
- Reproduction steps or a proof of concept
- Impact assessment, if known

We aim to acknowledge reports within a few days and to coordinate a fix and
disclosure timeline with you.

## Scope notes

- Sandbox escapes that let page JavaScript reach the host process, affect
  other sessions, or read local files are in scope and critical.
- SSRF guardrails (since 0.2.0): private/loopback/link-local targets are
  blocked by default — including DNS names resolving to private addresses,
  integer/hex-encoded IPv4 forms, and redirect hops to other private hosts.
  Reports that bypass these checks (without `allowPrivateHosts` opt-in)
  are in scope, as are escapes from configured timeouts/resource limits
  (`maxPages`, `maxConcurrentNavigations`, script timeouts).
- Known residual risks, documented honestly:
  - The DNS check narrows but cannot fully close the resolve-vs-connect
    TOCTOU (rebinding) with a stock `fetch`: an attacker-controlled DNS
    server could answer public during the check and private at connect
    time. Deployments that must withstand hostile DNS should additionally
    egress-filter at the network layer.
  - Node's `vm` is a containment aid, not a hardened boundary: page
    scripts run arbitrary JS (including `eval`/`Function`, which
    Playwright's in-page utility requires) with DOM/storage access, but
    no Node builtins (`process`, `require`, `Buffer`) are exposed and
    WASM code generation is disabled. Assume a sufficiently hostile page
    may find a `vm` escape; run Nomad with least privilege (unprivileged
    user, read-only filesystem where possible, no host secrets in env).
  - `file://` reads are allowed for explicitly requested local URLs (by
    design, for local tooling) — never expose the CLI/MCP/CDP servers to
    untrusted callers with filesystem access you care about.
- Treat fetched content as untrusted input, as with any browser.
