# Security Policy

**Scope:** soroban-guard checks SEP-41 *conformance* (does the contract
behave per spec?). It is not a security audit: a passing report says
nothing about admin powers, upgradeability, or economic safety.

This policy covers the `soroban-guard` CLI and its npm package, and the
browser checker at [sorobanguard.com/run](https://sorobanguard.com/run)
(the `@soroban-guard/web` package in this repository).

**Rules for operators:** Testnet by default. Mainnet reads are supported.
In the CLI, Mainnet writes are possible only with
`--allow-non-testnet-write`; they are unsupported and at your own risk.
Keep Mainnet keys out of `.env` and out of the browser checker. That
override is the CLI's gate: the library performs no network check of its
own, so a caller assembling a context is responsible for the network its
server points at (see `docs/library.md`).

## Supported versions

Only the latest release and `main` receive security fixes; older
releases are not supported.

| Version | Supported |
| ------- | --------- |
| Latest `soroban-guard` on npm | Yes |
| `main` (from source) | Yes |
| Older releases | No |

The browser checker is served from the latest deployment, so it has no
version to pin. For the CLI, upgrade with
`npm install -g soroban-guard@latest` before reporting.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting (Security tab →
Report a vulnerability) so details stay private until fixed. Do not open
public issues for security reports.

We aim to acknowledge a report within 7 days and to give an assessment
(severity, affected versions, and a remediation plan) within 30 days.
These are best-effort targets for a small project, not a guarantee. We
will coordinate disclosure with you before publishing anything.
