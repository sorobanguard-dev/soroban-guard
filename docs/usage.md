# Using soroban-guard

The [README](../README.md) gets you to a first run. This page has the
details.

- [Install](#install)
- [Options](#options)
- [Read-only runs](#read-only-runs)
- [Reports](#reports)
- [Running the suite from code](library.md)
- [CLI progress](#cli-progress)
- [Checking writes](#checking-writes)
- [Exit codes](#exit-codes)
- [Browser checker](#browser-checker)
- [Why the suite sends transactions](#why-the-suite-sends-transactions)
- [Scope](#scope)
- [Current limitations](#current-limitations)

## Install

Requires **Node 24**.

```sh
npx soroban-guard <contract-id>          # nothing to install
npm install -g soroban-guard            # or keep it on your PATH
```

Or from source (TypeScript runs directly via type stripping, no build step):

```sh
pnpm install
node packages/soroban-guard/src/cli.ts <contract-id>
```

## Options

`soroban-guard --help` prints the same list.

| Option | What it does |
| --- | --- |
| `--rpc-url URL` | Soroban RPC endpoint. Default: `$SOROBAN_RPC_URL`, then Testnet. |
| `--passphrase P` | Network passphrase. Default: `$NETWORK_PASSPHRASE`, then Testnet. |
| `--format text\|md\|json` | Report format. Default: `text`. |
| `--details` | Every check in the interactive text report. |
| `--progress`, `--no-progress` | Force or hide progress on stderr. |
| `--no-color` | Plain output without colour. `NO_COLOR` does the same. |
| `--allow-http` | Allow a plain-HTTP RPC endpoint. |
| `--allow-non-testnet-write` | Allow writes outside Testnet, Futurenet and standalone. |
| `--version`, `-V` | Print the version. |
| `--help`, `-h` | Print the help. |

| Variable | What it does |
| --- | --- |
| `OWNER_SECRET` | Holder signing key. Without either signing key, writes report UNVERIFIABLE. |
| `OWNER_ADDRESS` | Holder address when no secret is set. |
| `SPENDER_SECRET` | Spender signing key for the delegated checks. |
| `SPENDER_ADDRESS` | Spender address when no secret is set. |
| `SOROBAN_RPC_URL` | RPC endpoint when `--rpc-url` is omitted. |
| `NETWORK_PASSPHRASE` | Network passphrase when `--passphrase` is omitted. |

Keep secrets in the environment, never in arguments: arguments show up in
the process list and shell history. Unset both `OWNER_SECRET` and
`SPENDER_SECRET` to disable signed checks; either one alone can still reach
a write (a spender-only run attempts the refusal checks). The demo faucet
is a signed claim of its own and is not governed by those variables. The same goes for an RPC URL that
carries an API key, so pass that one through `SOROBAN_RPC_URL`.

## Read-only runs

Try this Testnet probe with the Soroban Example Token. The command clears
inherited keys and addresses for this invocation. The CLI may fund the
generated probe account through Testnet Friendbot.

```sh
OWNER_SECRET= SPENDER_SECRET= OWNER_ADDRESS= SPENDER_ADDRESS= \
  npx soroban-guard CDABMBRIDJKHHNYHEQLE3GEINB5EKHGW62SDEXEOKNPKUF2MEJQVYLV5 \
  --rpc-url https://soroban-testnet.stellar.org \
  --passphrase 'Test SDF Network ; September 2015'
```

An unconfigured run can check the token's name, symbol, and decimals.
The question mark (`?`) means `UNVERIFIABLE`. A balance, allowance, or
write check may need accounts or signing keys to establish a verdict.
An incomplete run with no finding exits `2`. A Testnet reset can remove
the example deployment.

For Mainnet, set `OWNER_ADDRESS` to an existing funded public account
and supply a Mainnet Soroban RPC endpoint and passphrase. Supply
`SPENDER_ADDRESS` too if you want to check the allowance for a specific
account pair. Replace the two `G...` placeholders with public account
addresses to read the Mainnet native XLM contract.

```sh
OWNER_SECRET= SPENDER_SECRET= OWNER_ADDRESS="G..." SPENDER_ADDRESS="G..." \
  npx soroban-guard CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA \
  --rpc-url https://mainnet.sorobanrpc.com \
  --passphrase 'Public Global Stellar Network ; September 2015'
```

## Reports

Machine-readable and committable reports:

```sh
soroban-guard <contract-id> --format json > report.json   # CI, web UI
soroban-guard <contract-id> --format md > CHECKS.md       # review, diffing
```

Two real CHECKS.md files, as the tool wrote them against testnet: a
[conformant token](examples/CHECKS-conformant.md) (16/16, exit 0) and
[the vulnerable fixture](examples/CHECKS-vulnerable.md) (9 pass,
2 violations, 5 unverifiable once its accounting went negative; exit 1).
Both were recorded on 2026-09-30 with soroban-guard 0.4.1, and some of their
wording has changed since.

To get one for your own token without installing anything, run it at
[sorobanguard.com/run](https://sorobanguard.com/run) and use
**Copy CHECKS.md** when it finishes. The JSON fields are described in the
[report contract](report-schema.md).

## CLI progress

Starting in 0.5.1, the CLI shows each verdict as the check finishes. These
three rows are from a signed SEP-41 run.

```text
[ 1/16] decimals                      (0.3s)  PASS
[ 6/16] transfer_from-unauthorized    (1.5s)  PASS
[16/16] transfer_from-expired        (36.7s)  PASS
```

The terminal shows how long setup or the current check has been running
and whether it is waiting for a transaction to settle or an allowance to
expire. The interactive final report starts with the verdict and key
evidence. Add `--details` for every row and the full check IDs, such as
`sep41-decimals`. Plain text redirected to a file, JSON, and Markdown
always list every check.

Progress goes to stderr, so `--format json > report.json` saves only the
final report. Use `--progress` to log progress when stderr is redirected,
`--no-progress` to hide it, or `--no-color` or `NO_COLOR` for plain verdicts.

## Checking writes

Use funded Testnet accounts for the examples below. Signed runs submit
real transactions and can burn token units. The CLI allows writes by
default on Testnet, Futurenet, and the standard standalone network.
Mainnet and custom passphrases require `--allow-non-testnet-write`.

Five members change state, so they have to be signed. Without a key they
report `UNVERIFIABLE` — never `FAIL`, because a missing key says nothing
about the contract. `transfer` and `burn` need the holder's key;
`transfer_from` and `burn_from` also need the spender's, since the clause
specifies `spender.require_auth()`. Those two establish their own allowance
rather than depending on `approve` having run first, so each check can be
run alone:

```sh
(owner=$(stellar keys secret owner) &&
spender=$(stellar keys secret spender) &&
OWNER_SECRET=$owner SPENDER_SECRET=$spender npx soroban-guard <contract-id> \
  --rpc-url https://soroban-testnet.stellar.org \
  --passphrase 'Test SDF Network ; September 2015')
```

Each secret settles its own address, so `*_ADDRESS` is redundant alongside
it — supply both only if you want the mismatch checked. Each transfer and
burn acts on **1 unit**, the smallest amount that proves movement. A write
records its before/after quantities, transaction hash and ledger when
those reads succeeded; a check that could not read them keeps the hash it
has. The text report prints evidence for non-PASS rows only, so a PASS's
receipts are in the JSON and Markdown reports. A confirmation that was
refused can carry its simulation ledger without a transaction hash.

Run one signed suite at a time per set of accounts. Concurrent runs can
compete for transaction sequence numbers and change the balances or
allowances another run is measuring. For parallel runs, use a separate
funded holder and spender for each run.

Use a spender that holds no allowance. `transfer_from-unauthorized` needs
that absence as its premise: with an allowance in place it has nothing to
violate, so it reports UNVERIFIABLE rather than guess. A complete run with
a keyed spender usually leaves the allowance at 0 (`burn_from` spends the
last unit, and the short grant from `transfer_from-expired` has lapsed), so
the same pair can run again. It can still leave a grant behind: when the
spender cannot sign — a counterparty address the page or CLI cannot sign
for — `approve` still sets 2 units, and nothing later in the run consumes
them. The grant lasts until it expires, 17,280 ledgers (roughly a day)
after the approval. Check the pair's allowance and revoke it by approving 0 as the
holder, before reusing the accounts. A run that stopped
partway can leave one too. A fresh spender restores full coverage. A fresh
spender needs the same setup as
any other: funding, a trustline if the token is a classic Stellar asset,
and its signing key in
`SPENDER_SECRET` — otherwise the checks report UNVERIFIABLE for the lack
of standing rather than assessing anything.

A full run changes balances and allowances: `burn` and
`burn_from` each destroy one unit, irreversibly. `transfer` and
`transfer_from` move one unit each to the spender. `approve` moves nothing
but overwrites any standing allowance between the pair, while the two
`_from` checks consume one rather than overwriting it.

The six negative checks move no tokens on a conformant one: four attempt
something the contract must refuse — a spend with no allowance, more than
the balance, a negative amount, a lapsed allowance — and two move nothing
by construction, a zero transfer and a self-transfer. They are not all
free, though. The four refusals are rejected at simulation and never reach
the ledger. The zero and self transfers settle *if the contract accepts
them* — which it may, since SEP-41 permits either answer and the assertion
is that the balances held — and a settled call costs its fee. A contract
that refuses them instead is equally conformant and pays nothing.
`transfer_from-expired` additionally submits a real setup approval,
overwriting any standing allowance between the pair with a grant that
lapses within six ledgers. A token that does not refuse the first four
spends more than this, which is the finding those checks exist to produce.

So a holder needs five units plus XLM for fees to be assessed on every
check — four that the writes spend, and a fifth that `transfer_from-expired`
needs present when it runs last, though it spends nothing. With less, the
later checks honestly report UNVERIFIABLE. One caveat on time rather than
tokens: `transfer_from-expired` has to wait for its grant to lapse before
it can spend, which adds about half a minute to a keyed run.

> **Network requirements for signed runs.** The CLI accepts Testnet,
> Futurenet, and the standard standalone passphrase by default. Other
> passphrases require `--allow-non-testnet-write`. A known RPC endpoint must
> match the passphrase even when the flag is set. The CLI checks both
> conditions before funding or signing.
>
> Recipient control is enforced per check rather than at that gate: a
> generated `SPENDER_ADDRESS` has a key this process discards at exit, so
> any check that would move a unit to it reports UNVERIFIABLE instead.

## Exit codes

| Code | Meaning |
| ---- | ------- |
| `0`  | every required member assessed and conformant |
| `1`  | a verified violation, or a required member the contract does not implement |
| `2`  | evidence incomplete: the run failed, or at least one member went unassessed |

`0` requires a conclusive run, which typically needs both keys and a holder
with enough of the token. A verified violation takes precedence over
unassessed checks and returns `1`. A run with unassessed checks and no
verified violation returns `2` — including fifteen passes and one
inconclusive check, which is not a failure of the contract.

A write held back because an earlier transaction's outcome is unknown is
`SKIPPED` with that transaction's hash in its evidence. The check that sent
it reports `UNVERIFIABLE` with the same hash, since it may still apply.

## Browser checker

▶ **[Watch the walkthrough](https://youtu.be/3O7mqaajuCk)** — the CLI and
the browser checker, from pasting a contract to reading the report.

[**sorobanguard.com/run**](https://sorobanguard.com/run) runs
the same sixteen checks in the browser with your
[Varial wallet](https://varialwallet.com/) (formerly Freighter) on Testnet.
Paste a contract ID and approve the transaction prompts in Varial to get
the same verdicts as the CLI, with live progress,
an explorer link for each transaction a check records (its measured write,
a setup approval, a confirmation), and CHECKS.md / JSON export.

There is no backend. The page talks to Soroban RPC directly. Your wallet signs
inside the extension, so your secret key never reaches the page; the temporary
spender account's key is generated in the tab and never leaves it.

A single wallet can run all sixteen checks if the page can set up its
temporary account. Connect the wallet that holds your token
and leave the counterparty field empty: the page creates a temporary
second account for the run — funded by Friendbot, given a trustline if the
token is a classic Stellar asset — and signs as it for the four checks that
must be signed by the spender (`transfer_from`, `burn_from`, and the
unauthorized and expired `transfer_from` cases). When the run ends, the
page tries to return any units the temporary account received and reports
the result. For a native XLM run, cleanup leaves the temporary account's
remaining XLM in place.
If setup fails, the run uses a fresh address without a signer, and the
affected checks report what they need.

If the return transfer is unresolved, use **Check transaction status**. The
page checks the original transaction for up to a minute. If it confirms that
the transfer failed or expired without landing, the same click can start a
new transfer, which the page follows separately. Keep the tab open while
cleanup is pending because it holds the temporary account's only key.
Starting a new run discards that key, and the page warns before it does.
Run and the faucet wait until a status check shows the transfer can no
longer land. The page's contract writes are valid for three minutes, so
this is usually the first check.

If you have no token of your own, the page offers a demo token: a copy of
`fixtures/vulnerable-token` with a faucet that gives any wallet the five
units a full run needs, so anyone can see the fixture's two defects. If a
claim is not confirmed, use **Check the faucet claim** before running. If
a run ends with a transaction it could not confirm and nothing to send
back, Run offers **Check the last run's transaction** instead.

```sh
pnpm --filter @soroban-guard/web dev   # run the site locally
```

## Why the suite sends transactions

SEP-41 is the standard token interface for Soroban. A Stellar Asset
Contract is the protocol's own implementation of it — the same code for
every classic asset, so its arithmetic is not something an issuer writes
or can get wrong. A custom token is just a contract, written by whoever
deployed it, and nothing stops one from implementing the interface
correctly while behaving incorrectly.

(The protocol guaranteeing a SAC's arithmetic is a narrow promise: a
classic asset's issuer can still freeze, claw back, or issue more. This
tool checks interface behaviour only. [Scope](#scope) lists the issuer
powers it does not assess.)

Existing tooling checks that a contract _exports_ the right functions. That
cannot distinguish a correct `transfer` from one that never compares the
amount against the balance and lets a holder spend units that were never
issued, or one that reads a negative amount as a transfer in the opposite
direction. [`fixtures/vulnerable-token`](../fixtures/vulnerable-token) in
this repository does exactly those things while exporting all ten members
with the right signatures. These failures only show
when the contract runs, so the write checks perform each call: the guard
reads the balances and allowances involved, submits a signed call, reads
them again, and reports the deltas with the transaction hash and ledger as
evidence. Refusal checks attempt something a contract must refuse and pass
only when it refuses, which a missing bounds check cannot do. Other checks, such as zero-amount and
self-transfer, assess the required balance outcome. What that covers, and
what it does not, is set out under [Scope](#scope) below.

## Scope

A passing report shows which SEP-41 behaviors the suite verified.
Assessing token security, including admin minting, upgrade authority, and
blocklists, requires a separate security audit.

A passing `transfer` does not by itself mean the contract checks
authorization: an authorized move landing proves the happy path, not the
refusal. `transfer_from-unauthorized` is what tests the other direction — it
attempts a spend with no allowance and PASSes only when the contract refuses
it. That is one clause covered this way; `transfer` and `burn` have no
equivalent negative check yet, so a token missing `from.require_auth()`
would still pass those.

A fee-on-transfer token, which credits the
recipient less than it debits the sender, **FAILs** here. SEP-41 gives
`transfer` no fee semantics, so crediting a different amount than was debited
is a violation of the clause as written, not a variation the tool tolerates.

## Current limitations

* The browser checker and the signed examples use testnet. Never place
  mainnet keys in `.env`.
* A readable WASM spec identifies which members the token declares. The
  suite marks undeclared members `NOT_IMPLEMENTED` without a call. For
  Stellar Asset Contracts and WASM tokens whose spec cannot be read, the
  suite attempts each member by name.
* The [recorded fixture run](examples/CHECKS-vulnerable.md) found two
  defects. A self-transfer increased the holder's balance, and a transfer
  with a negative amount succeeded. The resulting negative balance left
  five later checks UNVERIFIABLE.
* The `transfer_from` check uses the spender as the recipient. It verifies
  the balance movement and allowance consumption for that pair. A
  [transfer to a third account](https://github.com/sorobanguard-dev/soroban-guard/issues/55)
  remains untested.
* **Native XLM fails both burn checks.** The Stellar Asset Contract
  deliberately refuses `burn` and `burn_from` for XLM, while SEP-41
  requires both methods. See [issue #1](https://github.com/sorobanguard-dev/soroban-guard/issues/1).
  The four transfer checks use the settled operation's balance changes so
  they can judge the movement separately from network fees. Incomplete
  metadata leaves the balance assertion UNVERIFIABLE unless the available
  evidence already proves a wrong delta.
* SAC specifics the checks actually observe: `balance` against an address
  with no trustline traps with "trustline entry is missing", which is
  reported UNVERIFIABLE — no standing to ask — rather than FAIL. `allowance`
  is different: it lives in temporary storage and reads 0 for a missing or
  expired entry without a trustline lookup, so a zero allowance is not
  evidence of a missing trustline or of an RPC fault. The issuer's own
  balance reads `i64::MAX` (issuers mint on payout), so it cannot anchor a
  balance assertion. `transfer` refuses to judge any run the issuer takes
  part in — sending from one mints and sending to one burns, so neither
  side's delta means what it appears to — and reports UNVERIFIABLE before
  spending a ledger close.
* Events are not observed. The writes land and their deltas are asserted,
  but no check reads the topics a contract emits — so a token that moves
  balances correctly while emitting wrong or missing `transfer` events
  passes. Nothing populates `evidence.events`, and the `events` layer is a
  label with no checks behind it.
* `approve` sets an expiration 17,280 ledgers ahead (roughly a day) and
  does not verify it was stored: `allowance()` returns the amount alone,
  never its `live_until_ledger`.
