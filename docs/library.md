# Running the suite from code

The `soroban-guard` package exports `runSuite`, `sep41Suite` and the
report renderers. The caller supplies the RPC server, the accounts and
the signing keys. The CLI adds funding, environment variables and a
network gate around the same calls.

A signed run submits transactions and moves units, burns them, or
changes allowances, the same as a CLI run with keys. Trial runs belong on Testnet, with funded
Testnet accounts.

```ts
import { Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { KeypairSigner } from "@stellar/stellar-sdk/contract";
import {
	inspectContract,
	publicRpcUrl,
	renderJsonReport,
	renderMarkdownReport,
	renderPretty,
	runSuite,
	sep41Suite,
	type Sep41Context,
	withCoverageGaps,
} from "soroban-guard";

const rpcUrl = "https://soroban-testnet.stellar.org";
const server = new rpc.Server(rpcUrl, { timeout: 30_000 });
const owner = Keypair.fromSecret("S... holder secret key");
const spender = Keypair.fromSecret("S... spender secret key");
const contractId = "C... contract id";
const passphrase = Networks.TESTNET;

// Inspect the contract before the run so the suite knows which members it
// declares. A WASM contract's spec lets checks report NOT_IMPLEMENTED
// instead of probing blindly; a missing contract stops the run before any
// call is made. `inspectContract` is exported from the package entry point.
const inspected = await inspectContract(server, contractId);
if (inspected.kind === "missing") {
	throw new Error(`no contract found at ${contractId}`);
}
const specFunctions = inspected.kind === "wasm" ? inspected.functions : null;

const ctx: Sep41Context = {
	server,
	contractId,
	source: await server.getAccount(owner.publicKey()),
	networkPassphrase: passphrase,
	specFunctions,
	establishedAllowances: new Set(),
	soundness: {},
	parties: {
		owner: {
			address: owner.publicKey(),
			signer: new KeypairSigner(owner, passphrase),
			isThrowaway: false,
		},
		spender: {
			address: spender.publicKey(),
			signer: new KeypairSigner(spender, passphrase),
			isThrowaway: false,
		},
	},
};

const results = withCoverageGaps(await runSuite(sep41Suite, ctx));

const ranAt = new Date().toISOString();
const json = renderJsonReport({
	standard: sep41Suite.standard,
	contractId,
	results,
	ranAt,
	rpcUrl: publicRpcUrl(rpcUrl),
});
const markdown = renderMarkdownReport({
	standard: sep41Suite.standard,
	contractId,
	results,
	ranAt,
	rpcUrl: publicRpcUrl(rpcUrl),
});
const text = renderPretty({
	standard: sep41Suite.standard,
	contractId,
	results,
	color: false,
	width: 100,
});
```

`withCoverageGaps` adds an UNVERIFIABLE row for each required SEP-41
member the suite did not assess, so the report states the gap in
coverage.

## The context

`server` is a Soroban RPC client for the network under test, built
with a 30_000 ms timeout, the CLI's `RPC_TIMEOUT_MS` value from
`core/invoke.ts`. The constant stays internal to the package.
`source` is the holder account loaded from that server, and supplies
the sequence number used for simulation. `networkPassphrase` names
the network the signers sign for.

Each party carries an `address`. A party also carries a `signer` when
the run may submit writes as that party. Omit `signer` for a read-only
party; checks that need a signer then report UNVERIFIABLE.
`isThrowaway` marks an address generated for the run. Checks report
UNVERIFIABLE for a zero balance or allowance that involves a throwaway
party.

`specFunctions` holds the function names a WASM token declares, or
`null` when the list is unknown, as with a Stellar Asset Contract.
Checks for members outside a known list report NOT_IMPLEMENTED without
a call. A check that needs another member to establish its premise
reports UNVERIFIABLE when the spec does not declare it, rather than
calling it blind and blaming the member under test for the trap. Pass
whatever `inspectContract` returned: `null` for a Stellar
Asset Contract (it has no spec), and the declared function list for a
WASM token so checks never probe members it does not declare.

Start each run with an empty `establishedAllowances` set and an empty
`soundness` object. The suite records the allowances it establishes
and the accounting defects it observes in those fields during the run.
An optional `onWait` callback receives progress text while a check
waits.

## Access and limits

The package entry point exports the runner, the suite, the renderers,
and the types their signatures name. Helpers that settle a sent
transaction (`sendAndFollow`, `lookupOutcome`, `mayHaveExpired`) stay
internal and are absent from the entry point.

The library performs no network consent gate. `--allow-non-testnet-write`
is a CLI check, so a caller that assembles its own context decides which
network it writes to.

The library path has no network gate. The caller picks the endpoint,
the passphrase and the accounts. A signer carries the passphrase it
signs for, and the RPC endpoint must serve that network. Funding,
trustlines and account creation stay with the caller, as in
[Checking writes](usage.md#checking-writes). Unlike the CLI, the
library has no consent gate: the caller decides what to sign and what
network to send to. Library callers must redact secret keys and any
RPC URL before publishing output — the renderers do not do it for
them — and have no network-safety gate of their own.

The unit test `library-doc.test.ts` runs this example against a stub
server and compares the block above with the tested file line by line,
apart from its imports and the five setup lines for the RPC URL,
server, keys and contract id.
