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
- SSRF-ish behaviour is partly by design (Nomad fetches URLs on request);
  reports should show reachability beyond intended fetch targets (e.g.
  bypassing tracker blocks to smuggle requests, or escaping the configured
  timeouts/resource limits).
- Run Nomad with least privilege. It is a `vm`-sandboxed engine, not a
  hardened browser security boundary like Chrome's multi-process model —
  treat fetched content as untrusted input.
