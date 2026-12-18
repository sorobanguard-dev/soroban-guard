import { type Keypair, Networks, type rpc } from "@stellar/stellar-sdk";
import { KeypairSigner } from "@stellar/stellar-sdk/contract";
import {
	inspectContract,
	publicRpcUrl,
	renderJsonReport,
	renderMarkdownReport,
	renderPretty,
	runSuite,
	type Sep41Context,
	sep41Suite,
	withCoverageGaps,
} from "../../src/index.ts";

/**
 * The example in docs/library.md, as a function. The lines between the
 * library-example markers are the documented block, dedented by one
 * tab; the doc adds setup lines for the server, the two keys, the
 * contract id and the RPC URL, which this function takes as arguments.
 */
export async function runLibraryExample(
	server: rpc.Server,
	owner: Keypair,
	spender: Keypair,
	contractId: string,
	rpcUrl: string,
) {
	// library-example:start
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
	// library-example:end
	return { results, json, markdown, text };
}
