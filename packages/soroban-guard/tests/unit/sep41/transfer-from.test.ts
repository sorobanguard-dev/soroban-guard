import { Asset, Networks } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as invoke from "../../../src/core/invoke.ts";
import { grantKey } from "../../../src/sep41/checks/approve.ts";
import { transferFromCheck } from "../../../src/sep41/checks/transfer_from.ts";
import {
	APPLIED,
	contractRefusal,
	OWNER,
	okResponse,
	rejected,
	restoreResponse,
	SPENDER,
	sequencedServer,
	settledFailure,
	signerFor,
	stubSubmit,
	withFields,
	writeCtx,
} from "../fixtures.ts";

/**
 * Offline coverage for the transfer_from check.
 *
 * The distinguishing requirement is the allowance draw-down: moving the
 * tokens without consuming it leaves a standing permit to move more. What
 * matters here is that no configuration problem, and no missing permission,
 * ever reaches a FAIL.
 */

afterEach(() => {
	vi.restoreAllMocks();
});

describe("transferFromCheck", () => {
	// The setup approval landed, so its receipt is evidence even when the
	// read after it fails: a reader must be able to find that transaction.
	it("keeps the setup approval's receipt when the allowance read after it fails", async () => {
		stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(0n),
					okResponse(0n),
					okResponse(100n),
					okResponse(0n),
				]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("setup approval applied");
		expect(result.evidence.setupTxHash).toBe(APPLIED.txHash);
	});

	// A read can also come back with no answer (archived state) rather
	// than throw. The result still points at the approval that landed.
	// Anything that throws after the setup approval, such as preparing the
	// spend, still leaves the approval on record. The result stays SKIPPED,
	// as the runner would report it.
	it("keeps the setup approval's receipt when sending the spend throws", async () => {
		vi.spyOn(invoke, "submitWrite")
			.mockResolvedValueOnce(APPLIED)
			.mockRejectedValueOnce(new Error("rpc down"));
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(0n),
					okResponse(0n),
					okResponse(100n),
					okResponse(1n),
					okResponse(1n),
					okResponse(0n),
				]),
			),
		);
		expect(result.status).toBe("SKIPPED");
		expect(result.evidence.error).toContain("rpc down");
		expect(result.evidence.setupTxHash).toBe(APPLIED.txHash);
		expect(result.evidence.setupLedger).toBe(APPLIED.ledger);
	});

	it("keeps the setup approval's receipt when the read after it returns no answer", async () => {
		stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(0n),
					okResponse(0n),
					restoreResponse(),
				]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.evidence.setupTxHash).toBe(APPLIED.txHash);
		expect(result.evidence.setupLedger).toBe(APPLIED.ledger);
	});

	it("keeps the setup approval's receipt when the read after it fails", async () => {
		stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([okResponse(100n), okResponse(0n), okResponse(0n)]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("setup approval applied");
		expect(result.evidence.setupTxHash).toBe(APPLIED.txHash);
		expect(result.evidence.setupLedger).toBe(APPLIED.ledger);
	});

	// Reads: owner, spender, seed-allowance, holder re-read after the setup
	// submit, post-approval allowance, then after the write: owner,
	// spender, allowance.
	it("PASSes when both balances and the allowance all move", async () => {
		stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(5n),
					okResponse(0n),
					okResponse(100n),
					okResponse(5n),
					okResponse(1n),
					okResponse(99n),
					okResponse(6n),
					okResponse(0n),
				]),
			),
		);
		expect(result.status).toBe("PASS");
		expect(result.actual).toContain("allowance -1");
	});

	// The baseline the delta asserts against is read after the setup, not
	// before it: the approval is signed by the holder, so on a fee-asset
	// the premise reads predate a fee debit this check itself caused.
	it("asserts against the post-setup baseline, not the premise reads", async () => {
		stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(5n),
					okResponse(0n),
					okResponse(99999n),
					okResponse(5n),
					okResponse(1n),
					okResponse(99998n),
					okResponse(6n),
					okResponse(0n),
				]),
			),
		);
		expect(result.status).toBe("PASS");
		expect(result.evidence.before).toEqual({
			holder: "99999",
			recipient: "5",
			allowance: "1",
		});
	});

	// A defective re-read is a premise failure with the setup already
	// landed: the contract is at fault, so it FAILs rather than reporting
	// unknown.
	it("FAILs when the post-setup baseline cannot be trusted", async () => {
		stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(5n),
					okResponse(0n),
					contractRefusal(7),
				]),
			),
		);
		expect(result.status).toBe("FAIL");
		expect(result.actual).toContain("before state cannot be trusted");
	});

	// The distinguishing requirement: moving tokens without consuming the
	// allowance leaves a standing permit to move more.
	it("FAILs when the allowance was not consumed", async () => {
		stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(5n),
					okResponse(0n),
					okResponse(100n),
					okResponse(5n),
					okResponse(1n),
					okResponse(99n),
					okResponse(6n),
					okResponse(1n),
				]),
			),
		);
		expect(result.status).toBe("FAIL");
		expect(result.actual).toContain("allowance 0, expected -1");
	});

	// On a token that is not the fee asset the recipient's shortfall cannot
	// be the network's charge: the fee is paid in XLM, so a credit that
	// never arrived is the contract short-changing the recipient.
	it("FAILs a recipient shortfall on a token that is not the fee asset", async () => {
		stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(5n),
					okResponse(0n),
					okResponse(100n),
					okResponse(5n),
					okResponse(1n),
					okResponse(99n),
					okResponse(5n),
					okResponse(0n),
				]),
			),
		);
		expect(result.status).toBe("FAIL");
		expect(result.actual).toContain("recipient 0, expected +1");
	});

	// A proven mismatch survives an unreadable sibling: the holder did not
	// move although a transfer_from was submitted.
	it("FAILs an unchanged holder even when the allowance read throws", async () => {
		stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(5n),
					// Sufficient standing allowance, so setup is skipped.
					okResponse(5n),
					okResponse(5n),
					okResponse(100n),
					okResponse(6n),
					// The allowance after the write throws: stub exhausted.
				]),
			),
		);
		expect(result.status).toBe("FAIL");
		expect(result.actual).toContain("holder 0, expected -1");
	});

	// The holder can be drained between the setup approval and the spend.
	// The premise is then gone, so the check reports UNVERIFIABLE with the
	// setup's receipt instead of FAILing a refusal it knew was unaffordable.
	it("is UNVERIFIABLE when the holder is drained during the setup approval", async () => {
		stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(10n),
					okResponse(5n),
					okResponse(0n),
					okResponse(0n),
					okResponse(5n),
				]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("nothing to transfer");
		expect(result.evidence.setupTxHash).toBe(APPLIED.txHash);
	});

	// Native XLM measures the spend from settled metadata, but the premise
	// still has to hold after setup: a holder the approval left with nothing
	// cannot be blamed for refusing.
	it("rechecks the holder's funds after setup on native XLM", async () => {
		vi.spyOn(invoke, "submitWrite")
			.mockResolvedValueOnce(APPLIED)
			.mockResolvedValueOnce(rejected("HostError: Error(Contract, #10)"));
		const ctx = {
			...writeCtx(
				sequencedServer([
					okResponse(10n), // holder before
					okResponse(5n), // spender before
					okResponse(0n), // allowance: setup needed
					okResponse(0n), // holder after setup: drained
					okResponse(5n), // spender after setup
					okResponse(1n), // allowance after setup
				]),
			),
			contractId: Asset.native().contractId(Networks.TESTNET),
		};
		const result = await transferFromCheck.run(ctx);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("nothing to transfer");
		expect(result.evidence.setupTxHash).toBe(APPLIED.txHash);
	});

	// Without approve() in the spec no grant can be made, so the check must
	// stop before it sends one: a blind call would probe a member the spec
	// says is absent.
	it("sends no approval when the spec declares no approve()", async () => {
		const submit = stubSubmit(APPLIED);
		const result = await transferFromCheck.run({
			...writeCtx(
				sequencedServer([okResponse(100n), okResponse(5n), okResponse(0n)]),
			),
			specFunctions: ["balance", "allowance", "transfer_from"],
		});
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("declares no approve()");
		expect(submit).not.toHaveBeenCalled();
	});

	// A sufficient standing grant needs no approve(), so its absence from
	// the spec does not stop the spend.
	it("spends a standing grant when the spec declares no approve()", async () => {
		const submit = stubSubmit(APPLIED);
		await transferFromCheck.run({
			...writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(5n),
					okResponse(1n),
					okResponse(1n),
				]),
			),
			specFunctions: ["balance", "allowance", "transfer_from"],
		});
		expect(submit).toHaveBeenCalledOnce();
		expect(submit.mock.calls[0]?.[1].method).toBe("transfer_from");
	});

	// A standing grant needed no approval, so a read that fails before the
	// spend is not "after the setup approval": no such transaction exists.
	it("names no setup approval when a standing allowance cannot be re-read", async () => {
		const submit = stubSubmit(APPLIED);
		let reads = 0;
		const server = sequencedServer([
			okResponse(100n),
			okResponse(5n),
			okResponse(1n),
		]);
		const inner = server.simulateTransaction.bind(server);
		vi.spyOn(server, "simulateTransaction").mockImplementation(async (tx) => {
			reads += 1;
			if (reads === 4) {
				throw new Error("Request failed: ECONNREFUSED");
			}
			return inner(tx);
		});
		const result = await transferFromCheck.run(writeCtx(server));
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).not.toContain("setup approval");
		expect(result.actual).toContain("standing allowance");
		expect(result.evidence.error).toContain("ECONNREFUSED");
		expect(submit).not.toHaveBeenCalled();
	});

	// Two allowance reads disagreeing are described as what was seen: a
	// standing grant can lapse, and allowance() cannot show its deadline.
	// Blaming the approval would send a reader to a transaction that never
	// existed.
	it("does not blame approve for a standing allowance that lapsed", async () => {
		stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(5n),
					okResponse(1n),
					okResponse(0n),
				]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("may have expired");
		expect(result.actual).not.toContain("approve is not honouring");
	});

	it("reports a missing balance() as no premise instead of calling it", async () => {
		const result = await transferFromCheck.run({
			...writeCtx(sequencedServer([])),
			specFunctions: ["transfer_from", "allowance", "approve"],
		});
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("declares no balance()");
	});

	it("is UNVERIFIABLE without the spender's key", async () => {
		const submit = stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(sequencedServer([okResponse(100n)]), { spenderSigns: false }),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("SPENDER_SECRET");
		expect(submit).not.toHaveBeenCalled();
	});

	// A setup failure says nothing about transfer_from itself.
	it("is UNVERIFIABLE when the setup approval is refused", async () => {
		stubSubmit(rejected("approve failed"));
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([okResponse(100n), okResponse(5n), okResponse(0n)]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("could not establish an allowance");
	});

	// A standing allowance is spent rather than overwritten, so the suite
	// never watched it land and cannot see its expiry — allowance() returns
	// the amount alone. A refusal there may be an expired grant, so it is
	// not evidence against the contract.
	it("records the ledger of a refusal against a standing allowance", async () => {
		stubSubmit(
			withFields(rejected("HostError: Error(Contract, #4)"), {
				simulationLedger: 4321,
			}),
		);
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(5n),
					okResponse(50n),
					okResponse(50n),
				]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.evidence.ledger).toBe(4321);
	});

	it("is UNVERIFIABLE when a standing allowance is refused", async () => {
		const submit = stubSubmit(rejected("HostError: Error(Contract, #4)"));
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(5n),
					// Already sufficient, so setup is skipped entirely.
					okResponse(50n),
					okResponse(50n),
				]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("did not create");
		// Skipped setup means one submission, not two.
		expect(submit).toHaveBeenCalledTimes(1);
	});

	// The mirror: an allowance this run established is one the contract is
	// answerable for, so refusing it is a real finding.
	it("FAILs when an allowance the suite established is refused", async () => {
		// The setup approval must land; only the transfer_from is refused.
		// One stub for both would exit at the setup guard instead.
		vi.spyOn(invoke, "submitWrite")
			.mockResolvedValueOnce(APPLIED)
			.mockResolvedValueOnce(rejected("HostError: Error(Contract, #4)"));
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(5n),
					// Insufficient, so the suite seeds the allowance itself.
					okResponse(0n),
					okResponse(100n),
					okResponse(5n),
					okResponse(1n),
				]),
			),
		);
		expect(result.status).toBe("FAIL");
		expect(result.actual).toContain("the contract itself granted");
	});

	// The registry path: an earlier check's approval is fresh by
	// construction (it cannot have expired mid-run), so a refusal against
	// it is answerable even though this check skipped its own setup.
	it("FAILs when a previously established allowance is refused", async () => {
		stubSubmit(rejected("HostError: Error(Contract, #4)"));
		const ctx = writeCtx(
			sequencedServer([
				okResponse(100n),
				okResponse(5n),
				// Sufficient, so setup is skipped — but approve ran first.
				okResponse(50n),
				okResponse(50n),
			]),
		);
		ctx.establishedAllowances.add(grantKey(OWNER, SPENDER));
		const result = await transferFromCheck.run(ctx);
		expect(result.status).toBe("FAIL");
		expect(result.actual).toContain("the contract itself granted");
	});

	// The same setup as the FAIL above — registry populated, so the standing
	// downgrade does not apply — but the refusal came from the ledger, not
	// the contract. Without the settled guard this is exactly the input that
	// reaches that FAIL and accuses a conformant contract.
	it("is UNVERIFIABLE when an established allowance's spend failed on-chain", async () => {
		stubSubmit(settledFailure("transaction abc123 failed on-chain"));
		const ctx = writeCtx(
			sequencedServer([
				okResponse(100n),
				okResponse(5n),
				okResponse(50n),
				okResponse(50n),
			]),
		);
		ctx.establishedAllowances.add(grantKey(OWNER, SPENDER));
		const result = await transferFromCheck.run(ctx);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("reached the ledger and failed there");
	});

	it("FAILs a defective balance rather than calling it unreadable", async () => {
		const result = await transferFromCheck.run(
			writeCtx(sequencedServer([contractRefusal(7), contractRefusal(7)])),
		);
		expect(result.status).toBe("FAIL");
		expect(result.actual).toContain("balance() trapped");
	});

	it("is UNVERIFIABLE when the recipient was generated for this run", async () => {
		const submit = stubSubmit(APPLIED);
		const ctx = writeCtx(sequencedServer([okResponse(100n)]));
		const result = await transferFromCheck.run({
			...ctx,
			parties: {
				owner: ctx.parties.owner,
				spender: {
					address: SPENDER,
					isThrowaway: true,
					signer: signerFor(SPENDER),
				},
			},
		});
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("discarded at exit");
		expect(submit).not.toHaveBeenCalled();
	});

	it("is UNVERIFIABLE when holder and spender are the same address", async () => {
		const submit = stubSubmit(APPLIED);
		const ctx = writeCtx(sequencedServer([okResponse(100n)]));
		const result = await transferFromCheck.run({
			...ctx,
			parties: {
				owner: ctx.parties.owner,
				spender: {
					address: OWNER,
					isThrowaway: false,
					signer: signerFor(OWNER),
				},
			},
		});
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("same address");
		expect(submit).not.toHaveBeenCalled();
	});

	it("is UNVERIFIABLE when the holder is the asset issuer", async () => {
		const submit = stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(sequencedServer([okResponse(2n ** 63n - 1n), okResponse(5n)])),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("issuer");
		expect(submit).not.toHaveBeenCalled();
	});

	it("is UNVERIFIABLE when the recipient is the asset issuer", async () => {
		const submit = stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(sequencedServer([okResponse(100n), okResponse(2n ** 63n - 1n)])),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("issuer");
		expect(submit).not.toHaveBeenCalled();
	});

	it("is UNVERIFIABLE on submission timeout, carrying the hash", async () => {
		stubSubmit({ kind: "timeout", txHash: "deadbeef" });
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(5n),
					okResponse(50n),
					okResponse(50n),
				]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("deadbeef");
	});

	it("is UNVERIFIABLE when archived state must be restored", async () => {
		stubSubmit({ kind: "restore", diagnostics: "restore me" });
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(5n),
					okResponse(50n),
					okResponse(50n),
				]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("archived state");
	});

	it("reports NOT_IMPLEMENTED when the spec declares no transfer_from", async () => {
		const ctx = writeCtx(sequencedServer([okResponse(100n)]));
		const result = await transferFromCheck.run({
			...ctx,
			specFunctions: ["balance", "decimals"],
		});
		expect(result.status).toBe("NOT_IMPLEMENTED");
		expect(result.layer).toBe("interface");
	});
});

/** A server whose read number `at` throws, the rest answered in order. */
function throwingAt(
	responses: Parameters<typeof sequencedServer>[0],
	at: number,
) {
	const server = sequencedServer(responses);
	const inner = server.simulateTransaction.bind(server);
	let reads = 0;
	vi.spyOn(server, "simulateTransaction").mockImplementation(async (tx) => {
		reads += 1;
		if (reads === at) {
			throw new Error("Request failed: ECONNREFUSED");
		}
		return inner(tx);
	});
	return server;
}

const once = (text: string, part: string): number =>
	text.split(part).length - 1;

// A thrown read's text is its no-answer detail, so the verdict names it
// once and the evidence keeps it, rather than repeating it as "(thrown: …)".
describe("transferFromCheck with a thrown balance read", () => {
	it("names the error once when a before read throws", async () => {
		const result = await transferFromCheck.run(
			writeCtx(throwingAt([okResponse(5n)], 1)),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(once(result.actual, "ECONNREFUSED")).toBe(1);
		expect(result.evidence.error).toContain("ECONNREFUSED");
	});

	it("names the error once when a read after the setup approval throws", async () => {
		stubSubmit(APPLIED);
		const result = await transferFromCheck.run(
			writeCtx(
				throwingAt(
					[okResponse(100n), okResponse(5n), okResponse(0n), okResponse(5n)],
					4,
				),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("cannot be read afterwards");
		expect(once(result.actual, "ECONNREFUSED")).toBe(1);
		expect(result.evidence.error).toContain("ECONNREFUSED");
	});
});

// The regression the drained-holder guard prevents: a correct refusal of an
// unaffordable spend used to be blamed on the contract. With the guard the
// spend is never sent.
describe("transferFromCheck when the setup approval drains the holder", () => {
	it("does not send or blame a spend the holder can no longer afford", async () => {
		const submit = vi
			.spyOn(invoke, "submitWrite")
			.mockResolvedValueOnce(APPLIED)
			.mockResolvedValueOnce(rejected("HostError: Error(Contract, #10)"));
		const result = await transferFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(10n), // holder before
					okResponse(5n), // spender before
					okResponse(0n), // allowance: setup needed
					okResponse(0n), // holder after setup: drained
					okResponse(5n), // spender after setup
					okResponse(1n), // allowance after setup
					okResponse(0n),
					okResponse(5n),
					okResponse(1n),
				]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("after the setup approval");
		expect(result.evidence.setupTxHash).toBe(APPLIED.txHash);
		expect(submit).toHaveBeenCalledOnce();
	});
});
