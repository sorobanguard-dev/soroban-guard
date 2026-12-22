<h1 align="center">soroban-guard</h1>

<p align="center">Check what a deployed Stellar token does.</p>

<p align="center">
  <a href="https://sorobanguard.com">Website</a> ·
  <a href="https://sorobanguard.com/run">Run in browser</a> ·
  <a href="https://sorobanguard.com/results">Results</a> ·
  <a href="docs/usage.md">Docs</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/soroban-guard"><img src="https://img.shields.io/npm/v/soroban-guard.svg" alt="npm version"></a>
  <a href="https://github.com/sorobanguard-dev/soroban-guard/actions/workflows/ci.yml"><img src="https://github.com/sorobanguard-dev/soroban-guard/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
</p>

![A signed soroban-guard run on Stellar Testnet: 16 of 16 checks passed, exit 0](docs/readme/hero.svg)

Give it the contract ID of a [SEP-41](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0041.md) token. It calls the token on Testnet by default. With signing keys it sends transactions and reads the state it needs before and after each one. The report lists which parts of SEP-41 held, with the transaction hash of each write a check records, and its ledger where the report has one.

## Transactions in the run above

Seven checks in the pictured run recorded transactions, and `approve` recorded two. They are on Stellar Testnet, so you can open each one in the explorer:

| Check | Ledger | What changed | Transaction |
| --- | --- | --- | --- |
| `transfer-zero-amount` | 6021061 | nothing, as required | [96143f11…](https://stellar.expert/explorer/testnet/tx/96143f11b9f27d294a6afa158473e119dd42fecd25a6ca8f19bf045d02232953) |
| `transfer-self` | 6021062 | nothing, as required | [d720b63e…](https://stellar.expert/explorer/testnet/tx/d720b63e6d4d9f9876ddbd901ad8ba4c6ff2e54d081a883aba46e6f511ca139e) |
| `transfer` | 6021064 | holder −1, recipient +1 | [6da7069e…](https://stellar.expert/explorer/testnet/tx/6da7069e0f7c129700c468f0863764f9957514627bf5d6932e7714c235f6462a) |
| `approve` | 6021065 | allowance 0 → 2 over two approvals (the ledger is the first one's) | [498dd564…](https://stellar.expert/explorer/testnet/tx/498dd56413e641a192598adea30617849d9111389672563979185bdcc8cf9b30) · [e1047dcf…](https://stellar.expert/explorer/testnet/tx/e1047dcf5772996fccaac4bb7ebccbfb6496be903a1b7924753536a1e59910e9) |
| `transfer_from` | 6021068 | holder −1, recipient +1, allowance −1 | [b12c6110…](https://stellar.expert/explorer/testnet/tx/b12c61108bba324d2b60471fa4b1468bd35060fd8becfbc120ebca7676fa8458) |
| `burn` | 6021069 | holder −1 | [d07ec7a7…](https://stellar.expert/explorer/testnet/tx/d07ec7a794728123d8ecc140b9ab2d365f347694f2ae453e6c8aa4065b002805) |
| `burn_from` | 6021071 | holder −1, allowance −1 | [d7c3cca4…](https://stellar.expert/explorer/testnet/tx/d7c3cca49b75e8d52b27cdb8b10430ebc50c3c4b182cb56edac1bc897308f903) |

Of the other nine checks, five read a value and four expect the token to refuse a call, which it did. `transfer_from-expired` first settles a short-lived approval to have something to expire, and the report does not keep that hash. All sixteen checks are in the [recorded report](https://sorobanguard.com/reports/set.json). Testnet is reset a few times a year, which removes these transactions from the explorer, but the report keeps their hashes.

## Try it

In a browser, open [sorobanguard.com/run](https://sorobanguard.com/run) and sign with your [Varial wallet](https://varialwallet.com/) (formerly Freighter). If you don't have a token, the page has a demo one with a faucet.

From a terminal with Node 24, this read-only run needs no keys:

```sh
OWNER_SECRET= SPENDER_SECRET= OWNER_ADDRESS= SPENDER_ADDRESS= \
  npx soroban-guard CDABMBRIDJKHHNYHEQLE3GEINB5EKHGW62SDEXEOKNPKUF2MEJQVYLV5 \
  --rpc-url https://soroban-testnet.stellar.org \
  --passphrase 'Test SDF Network ; September 2015'
```

Without keys or addresses it reads the name, symbol and decimals, and checks balance and allowance on generated addresses. Those usually hold nothing, and a zero proves nothing, so they show `?` along with the write checks. An incomplete run with no finding exits `2`. To check the writes, give it two funded Testnet accounts, a holder and a spender:

```sh
(owner=$(stellar keys secret owner) &&
spender=$(stellar keys secret spender) &&
OWNER_SECRET=$owner SPENDER_SECRET=$spender npx soroban-guard <contract-id> \
  --rpc-url https://soroban-testnet.stellar.org \
  --passphrase 'Test SDF Network ; September 2015')
```

The transfers and burns move 1 unit each, 4 in all, and `transfer_from-expired` needs a fifth unit present. So the holder needs 5 units plus XLM for fees. [Checking writes](docs/usage.md#checking-writes) covers what a signed run spends.

## A token that fails

[`fixtures/vulnerable-token`](fixtures/vulnerable-token) in this repository exports all ten SEP-41 functions with the right signatures. On a signed Testnet run, two checks fail:

| Check | What the run observed |
| --- | --- |
| `transfer-self` | the holder's balance moved from 5 to 6 |
| `transfer-negative-amount` | a transfer of -1 succeeded, and the holder gained |

The [full report](docs/examples/CHECKS-vulnerable.md) has every check and its evidence. It was recorded on 2026-09-30 with soroban-guard 0.4.1, and some of its wording has changed since.

## Recorded runs

![Recorded Testnet runs. Soroban Example Token (SET): 16 passed of 16. OpenZeppelin Pausable Token (OZPT): 16 passed of 16. Custom-asset SAC (TEST): 16 passed of 16. Native XLM (SAC): 14 passed, 2 failed of 16.](docs/readme/results.svg)

Each bar is a signed Testnet run saved by the tool. Each report lists the transactions its checks recorded:

[SET](https://sorobanguard.com/reports/set.json) · [OZPT](https://sorobanguard.com/reports/ozpt.json) · [TEST](https://sorobanguard.com/reports/test.json) · [XLM](https://sorobanguard.com/reports/xlm.json)

Every Monday, CI installs the packaged CLI and repeats a signed Testnet run. [docs/verification.md](docs/verification.md) shows how to reproduce these runs yourself.

Native XLM fails `burn` and `burn_from`. The Stellar Asset Contract refuses to burn XLM, and SEP-41 requires both functions ([issue #1](https://github.com/sorobanguard-dev/soroban-guard/issues/1)).

## The 16 checks

| Kind | Checks |
| --- | --- |
| Reads | `decimals` `balance` `allowance` `name` `symbol` |
| Signed writes | `transfer` `approve` `transfer_from` `burn` `burn_from` |
| Must refuse | `transfer_from-unauthorized` `transfer-over-balance` `transfer-negative-amount` `transfer_from-expired` |
| Must not change balances | `transfer-zero-amount` `transfer-self` |

The [check reference](docs/check-reference.md) says what each one needs and what it proves. Every option and environment variable is listed in [docs/usage.md](docs/usage.md#options).

## In CI

```sh
npx soroban-guard <contract-id> --format json > report.json
npx soroban-guard <contract-id> --format md > CHECKS.md
```

Progress goes to stderr, so the file gets only the report. The JSON format is in the [report contract](docs/report-schema.md).

| Exit | Meaning |
| ---- | ------- |
| `0`  | every required member assessed and conformant |
| `1`  | a verified violation, or a required member the contract does not implement |
| `2`  | evidence incomplete: the run failed, or some checks went unassessed |

## What it doesn't check

- A pass covers SEP-41 behaviour only. Admin minting, upgrade authority and blocklists need a security audit.
- No check reads the events a token emits, so wrong `transfer` events still pass.
- Only `transfer_from` is tested with a caller who has no permission. `transfer` and `burn` are not.
- A token that credits less than it debits fails `transfer`, because SEP-41 has no fee.

Writes are allowed by default on Testnet, Futurenet and a standalone network. Any other network needs `--allow-non-testnet-write`, and Mainnet keys never belong in `.env`. The rest is under [current limitations](docs/usage.md#current-limitations).

## Contributing

- [CONTRIBUTING.md](CONTRIBUTING.md): setup and conventions
- [SUPPORT.md](SUPPORT.md): where to ask questions
- [SECURITY.md](SECURITY.md): private security reports
- [CHANGELOG.md](CHANGELOG.md): what changed in each release

## License

Apache-2.0
