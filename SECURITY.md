# Security policy

Nomad executes real, untrusted JavaScript from arbitrary web pages (by
default in a restricted child process; see below) and fetches arbitrary
URLs. We take reports seriously and appreciate responsible disclosure.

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
  - Script isolation (default `process` mode): page scripts run in a
    spawned child process with an empty environment, a tmpdir cwd,
    parent-mediated network fetch, and — on Node ≥ 22 — the Node
    permission model (fs reads limited to `src/`, no fs writes, no child
    processes). Inside that worker scripts still run in a Node `vm`
    context; a `vm` escape reaches the *worker's* Node APIs, which the
    permission model and empty env are there to neuter. This is a strong
    process boundary, not an OS jail (no seccomp/namespace sandbox): on
    Node < 22 the permission model is unavailable and the boundary
    relies on process separation + empty env alone. `scriptIsolation:
    'vm'` (and the CDP server's default, needed for remote-object
    identity) removes the process boundary entirely — Node documents
    `vm` as not a security boundary. Assume a sufficiently hostile page
    may escape any of these; run Nomad with least privilege (unprivileged
    user, read-only filesystem where possible, no host secrets in env).
  - DNS destinations are pinned: each hop resolves once, every resolved
    address is validated, and the connection is made to those validated
    IPs (Host/SNI preserved), closing the rebinding TOCTOU. Egress
    filtering at the network layer is still recommended for defence in
    depth.
  - `file://` reads are denied by default; the explicit opt-in
    (`allowFileAccess` / `--allow-file`) re-enables them for local
    tooling — never expose servers with it enabled to untrusted callers.
- Treat fetched content as untrusted input, as with any browser.
