# @soroban-guard/web

The public site: pages that explain the tool, and a checker that runs **the
same sixteen checks as the CLI** in the browser, signed by the visitor's own
Varial wallet (formerly Freighter).

> **The element ids in `components/Checker.astro` are a contract.**
> They live in one map, `scripts/checker-ids.ts`: the component renders
> them, `scripts/checker.ts` looks seventeen of them up by name, and the
> lazy loader needs two before the checker exists. The page script throws
> at startup if one is missing, so renaming an id on one side breaks /run.
> Scope them to their component: `getElementById` returns the *first*
> match, and two components that both called a container `rows` once meant
> a live run would have wiped the recorded report and appended list items
> into a div.

## Why Astro, and why static

There is no backend, and adding one would make the product worse. The checks
talk to Soroban RPC directly and sign through a wallet extension the visitor
controls, so a server could only sit in the way — holding keys it should not
hold, or proxying calls it cannot improve.

That leaves one real architectural question: the Stellar SDK is about 720 kB,
and it has to load before a single check runs. Astro ships **zero JavaScript by
default**, so the page is pre-rendered HTML a crawler reads without executing
anything — but that alone does not keep the SDK out of the first paint. A
static `import` inside an Astro `<script>` is bundled eagerly and served in a
module tag, which is how this package shipped the SDK to every visitor while its
README claimed otherwise.

`Checker.astro` therefore pulls the module in with a **dynamic** `import()`, on
whichever comes first: the checker scrolling into view, or someone reaching for
a control inside it. Someone who reads the page and never runs a check pays
nothing for the SDK.

```
src/pages/index.astro     → the explanation, the recorded report, try-it,
                            verdicts and scope
src/pages/run.astro       → the browser checker
src/pages/checks.astro    → docs/check-reference.md, parsed at build time
src/pages/changelog.astro → CHANGELOG.md, parsed at build time
src/layouts/Base.astro    → metadata, canonical URL, icons, JSON-LD
src/data/                 → build-time data: the recorded run, the parsers
                            for the two Markdown files, the demo token
src/scripts/              → the browser logic (freighter, run, checker); the
                            SDK enters here and nowhere else
```

## What is not re-implemented here

Nothing about conformance. `runSuite`, the checks, `exitCodeFor`,
`STATUS_GLYPH` and both report renderers are imported from `soroban-guard`.
This package supplies a Varial-backed `Signer` and renders results as HTML.

```
CLI:  KeypairSigner(secret from env)  ─┐
                                       ├─→ Sep41Context → runSuite → results
Web:  freighterSigner(wallet)         ─┘
```

The glyphs come from `STATUS_GLYPH` rather than a copy — a second table drifts,
and this one already had, printing an em dash for `SKIPPED` where the CLI
prints `○`.

## What a visitor should expect

- **A full run signs real transactions** and moves real testnet units. `burn`
  and `burn_from` destroy one unit each, irreversibly.
- **Approval prompts for the writes your wallet signs.** The temporary
  spender signs its four checks in-page, with the key generated for this tab,
  so those ask for nothing.
- **All sixteen run from one wallet, on any token — when setup works.** With the counterparty
  field empty, `spenderParty` in `src/scripts/run.ts` generates a temporary
  account, funds it with Friendbot, gives it a trustline when the token is a
  classic asset (read from the SAC's own `name()`), and signs as it for the
  four spender-signed checks. Its key lives only in the tab. When the run
  ends, `returnUnits` tries to send whatever it received back to the holder — best
  effort and reported, never thrown, since the verdicts are already in. A
  failure that retrying could fix keeps the account's key in `retry`, and
  the page offers "Try sending them back again"; the key exists nowhere
  else. When the send-back's outcome is unknown, the page offers "Check
  transaction status" instead. That looks the original transaction up by
  its hash, then in the ledger history, for up to a minute, and each
  click goes on with the history where the last one stopped. A send-back
  that applied is reported as returned. One that failed or provably
  expired unapplied lets the same click send the units again, and that
  new transfer is followed on its own. While the original may still apply,
  the page keeps waiting and keeps the key, and a balance read from an
  RPC backend still before the run's latest transaction keeps the key
  too, rather than report nothing to return. Run and the faucet wait as
  well, since its units could land under their reads, until a status
  check finds the RPC reporting a ledger closed after its deadline. It
  can no longer land then, so both go on. Whether it landed stays open:
  the status check keeps the key, and a new run discards it only after
  the page warns that it will. Every token read and write the page makes
  is held to `readsFrom` in `checker.ts`, the latest ledger by which a
  transaction it knows of may have moved the wallet's balance. Native XLM
  is not sent back: what the account holds there is Friendbot's funding.
  Nor is anything from an asset contract whose `name()` could not be read,
  which may be XLM's. If setup itself fails
  (Friendbot down, a trustline refused), the run falls back to a fresh
  keyless address: the reads and the holder's other writes still run,
  and the checks that need a usable second account report what they need.
- **A named counterparty is used as given, without a signer.** The page
  cannot sign for an address it did not create, so the four spender-signed
  checks then report what they would need.
- **The demo token** (`src/data/demo.ts`) is `fixtures/vulnerable-token`
  built with a public faucet, for visitors with no token of their own:
  "Get 5 test VULN" gives the wallet what a full run spends. A claim that
  is sent but not confirmed may still land, so Run waits on it as on a
  cleanup, and the button becomes "Check the faucet claim" (`showSettlement`
  in `checker.ts`) until the claim has landed, failed, or can no longer
  land. A run's write left unresolved with no send-back to wait on it is
  held the same way, looked up from Run itself ("Check the last run's
  transaction").

## Commands

```sh
pnpm --filter @soroban-guard/web dev        # localhost:4321
pnpm --filter @soroban-guard/web build      # static bundle into dist/
pnpm --filter @soroban-guard/web preview    # serve the built bundle
pnpm --filter @soroban-guard/web test       # offline: parsers, wallet, wording
SOROBAN_GUARD_LIVE=1 pnpm --filter @soroban-guard/web test tests/demo.live.test.ts
                                            # a new visitor's full run on testnet
pnpm --filter @soroban-guard/web typecheck
```

## Deploying

`dist/` is a plain static bundle — no server, no API. It is live at
<https://sorobanguard.com> (also at `soroban-guard.pages.dev`), deployed by Cloudflare Pages from `main`
on every push, with a preview URL for every other branch.

| Setting | Value |
| ------- | ----- |
| Production branch | `main` |
| Root directory | *(empty — the repository root)* |
| Build command | `corepack enable && corepack prepare pnpm@12.3.4 --activate && pnpm install --frozen-lockfile && pnpm --filter @soroban-guard/web build` |
| Build output directory | `packages/web/dist` |
| `NODE_VERSION` | `24` (also read from `.nvmrc`) |
| `SKIP_DEPENDENCY_INSTALL` | `true` |

`SKIP_DEPENDENCY_INSTALL` stops Cloudflare running its own `pnpm install`
first with whatever pnpm its build image carries; the build command installs
with the exact pnpm the repository pins, against the frozen lockfile. The
site imports the CLI's TypeScript sources directly, so nothing else needs
building first.

Pages are built as `run.html` rather than `run/index.html`
(`build.format: "file"`), which Pages serves at `/run` — the address every
link uses. Built as directories, each link answered with a 308 to `/run/`.

`site` in `astro.config.mjs` is the live domain: the canonical URLs, the
Open Graph tags and the share image all derive from it, so change it if the
site moves.

## Two toolchain notes

**Biome skips `.astro` files** (`biome.json` → `files.includes`). It parses
their frontmatter but not their template, so every variable the template
renders is reported as unused. Those are false positives; `tsc` checks the
real logic in `src/scripts/`. For the same reason **no page carries an inline
script**: each `<script>` in a component only imports a module from
`src/scripts/`, where Biome and `tsc` both see it.

**Typecheck is `astro sync && tsc`, not `astro check`.** `astro check` does not
support TypeScript 7, which this workspace uses. `astro sync` generates the
ambient types, and `tsc` does the checking.
