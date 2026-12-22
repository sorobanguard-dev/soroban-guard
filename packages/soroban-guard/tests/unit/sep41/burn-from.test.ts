import { afterEach, describe, expect, it, vi } from "vitest";
import * as invoke from "../../../src/core/invoke.ts";
import { grantKey } from "../../../src/sep41/checks/approve.ts";
import { burnFromCheck } from "../../../src/sep41/checks/burn_from.ts";
import { ISSUER_SENTINEL_BALANCE } from "../../../src/sep41/checks/shared.ts";
import {
	APPLIED,
	OWNER,
	okResponse,
	rejected,
	restoreResponse,
	SPENDER,
	sequencedServer,
	settledFailure,
	stubSubmit,
	withFields,
	writeCtx,
} from "../fixtures.ts";

/**
 * Offline coverage for the burn_from check.
 *
 * Two quantities move and a third must not: the holder is debited, the
 * allowance drawn down, and the spender untouched — debiting it alongside
 * would be double-spending. What matters here is that no configuration
 * problem, and no missing permission, ever reaches a FAIL.
 */

afterEach(() => {
	vi.restoreAllMocks();
});

describe("burnFromCheck", () => {
	// The setup approval landed, so its receipt is evidence even when the
	// read after it fails: a reader must be able to find that transaction.
	it("keeps the setup approval's receipt when the allowance read after it fails", async () => {
		stubSubmit(APPLIED);
		const result = await burnFromCheck.run(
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
	// The refusal's own ledger and the setup approval are two observations;
	// both stay in the evidence, each in its own field.
	it("keeps both the refusal ledger and the setup receipt", async () => {
		vi.spyOn(invoke, "submitWrite")
			.mockResolvedValueOnce(APPLIED)
			.mockResolvedValueOnce(
				withFields(rejected("HostError: Error(Contract, #8)"), {
					simulationLedger: 4321,
				}),
			);
		const result = await burnFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(0n),
					okResponse(0n),
					okResponse(100n),
					okResponse(0n),
					okResponse(1n),
					okResponse(0n),
				]),
			),
		);
		expect(result.status).toBe("FAIL");
		expect(result.evidence.ledger).toBe(4321);
		expect(result.evidence.setupTxHash).toBe(APPLIED.txHash);
		expect(result.evidence.setupLedger).toBe(APPLIED.ledger);
	});

	it("keeps the setup approval's receipt when the read after it returns no answer", async () => {
		stubSubmit(APPLIED);
		const result = await burnFromCheck.run(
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
		const result = await burnFromCheck.run(
			writeCtx(
				sequencedServer([okResponse(100n), okResponse(0n), okResponse(0n)]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("setup approval applied");
		expect(result.evidence.setupTxHash).toBe(APPLIED.txHash);
		expect(result.evidence.setupLedger).toBe(APPLIED.ledger);
	});

	// Reads in order: holder, spender, seed-allowance, holder re-read after
	// the setup submit, post-approval allowance, then after the burn:
	// holder, spender, allowance.
	it("PASSes when the holder is debited and the allowance consumed", async () => {
		stubSubmit(APPLIED);
		const result = await burnFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(7n),
					okResponse(0n),
					okResponse(100n),
					okResponse(7n),
					okResponse(1n),
					okResponse(99n),
					okResponse(7n),
					okResponse(0n),
				]),
			),
		);
		expect(result.status).toBe("PASS");
		expect(result.actual).toContain("holder -1");
		expect(result.actual).toContain("allowance -1");
	});

	// The delta asserts against the post-setup baseline: the approval was
	// signed by the holder, so a premise read from before it is stale on a
	// fee-asset by exactly the network's charge.
	// The spender's issuer balance is the i64::MAX sentinel, which a burn
	// does not move: asserting it stayed put would pass for any contract.
	it("is UNVERIFIABLE when the spender is the asset issuer", async () => {
		stubSubmit(APPLIED);
		const result = await burnFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(ISSUER_SENTINEL_BALANCE),
				]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("spender is the asset issuer");
	});

	it("asserts against the post-setup baseline, not the premise reads", async () => {
		stubSubmit(APPLIED);
		const result = await burnFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(7n),
					okResponse(0n),
					okResponse(99999n),
					okResponse(7n),
					okResponse(1n),
					okResponse(99998n),
					okResponse(7n),
					okResponse(0n),
				]),
			),
		);
		expect(result.status).toBe("PASS");
		expect(result.evidence.before).toEqual({
			holder: "99999",
			spender: "7",
			allowance: "1",
		});
	});

	it("FAILs when the allowance survived the burn", async () => {
		stubSubmit(APPLIED);
		const result = await burnFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(7n),
					okResponse(0n),
					okResponse(100n),
					okResponse(7n),
					okResponse(1n),
					okResponse(99n),
					okResponse(7n),
					okResponse(1n),
				]),
			),
		);
		expect(result.status).toBe("FAIL");
		expect(result.actual).toContain("allowance 0, expected -1");
	});

	// Without approve() in the spec no grant can be made, so the check must
	// stop before it sends one: a blind call would probe a member the spec
	// says is absent.
	it("sends no approval when the spec declares no approve()", async () => {
		const submit = stubSubmit(APPLIED);
		const result = await burnFromCheck.run({
			...writeCtx(
				sequencedServer([okResponse(100n), okResponse(5n), okResponse(0n)]),
			),
			specFunctions: ["balance", "allowance", "burn_from"],
		});
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("declares no approve()");
		expect(submit).not.toHaveBeenCalled();
	});

	// A sufficient standing grant needs no approve(), so its absence from
	// the spec does not stop the spend.
	it("spends a standing grant when the spec declares no approve()", async () => {
		const submit = stubSubmit(APPLIED);
		await burnFromCheck.run({
			...writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(5n),
					okResponse(1n),
					okResponse(1n),
				]),
			),
			specFunctions: ["balance", "allowance", "burn_from"],
		});
		expect(submit).toHaveBeenCalledOnce();
		expect(submit.mock.calls[0]?.[1].method).toBe("burn_from");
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
		const result = await burnFromCheck.run(writeCtx(server));
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).not.toContain("setup approval");
		expect(result.actual).toContain("standing allowance");
		expect(result.evidence.error).toContain("ECONNREFUSED");
		expect(submit).not.toHaveBeenCalled();
	});

	// The header promises the spender pays nothing. A contract that debited
	// it alongside the holder would be double-spending.
	// Two allowance reads disagreeing are described as what was seen: a
	// standing grant can lapse, and allowance() cannot show its deadline.
	it("does not blame approve for a standing allowance that lapsed", async () => {
		stubSubmit(APPLIED);
		const result = await burnFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(7n),
					okResponse(1n),
					okResponse(0n),
				]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("may have expired");
		expect(result.actual).not.toContain("approve is not honouring");
	});

	it("FAILs when the spender was debited too", async () => {
		stubSubmit(APPLIED);
		const result = await burnFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(7n),
					okResponse(0n),
					okResponse(100n),
					okResponse(1n),
					okResponse(99n),
					okResponse(6n),
					okResponse(0n),
				]),
			),
		);
		expect(result.status).toBe("FAIL");
		expect(result.actual).toContain("spender -1");
	});

	it("is UNVERIFIABLE without both keys", async () => {
		const submit = stubSubmit(APPLIED);
		const result = await burnFromCheck.run(
			writeCtx(sequencedServer([okResponse(100n)]), { spenderSigns: false }),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("SPENDER_SECRET");
		expect(submit).not.toHaveBeenCalled();
	});

	// Same reasoning as transfer_from: a grant this run did not create may
	// have expired, and allowance() cannot show that.
	it("is UNVERIFIABLE when a standing allowance is refused", async () => {
		const submit = stubSubmit(rejected("HostError: Error(Contract, #4)"));
		const result = await burnFromCheck.run(
			writeCtx(
				sequencedServer([
					okResponse(100n),
					okResponse(7n),
					// Already sufficient, so setup is skipped.
					okResponse(50n),
					okResponse(50n),
				]),
			),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("did not create");
		expect(submit).toHaveBeenCalledTimes(1);
	});

	// Same registry path for burns: a fresh grant cannot have expired, so
	// refusing it is the contract's answer.
	it("FAILs when a previously established allowance is refused", async () => {
		stubSubmit(rejected("HostError: Error(Contract, #4)"));
		const ctx = writeCtx(
			sequencedServer([
				okResponse(100n),
				okResponse(7n),
				// Sufficient, so setup is skipped — but approve ran first.
				okResponse(50n),
				okResponse(50n),
			]),
		);
		ctx.establishedAllowances.add(grantKey(OWNER, SPENDER));
		const result = await burnFromCheck.run(ctx);
		expect(result.status).toBe("FAIL");
		expect(result.actual).toContain("the contract itself granted");
	});

	// The native XLM SAC gates burn_from the same way it gates burn. The
	// clause is still unmet — SEP-41 exempts nothing — so the verdict holds
	// and only the sentence changes, telling a reader this is a documented
	// property of XLM rather than a defect to chase. See burn.test.ts for
	// the fuller reasoning.
	it("names the native-asset gate while still FAILing the clause", async () => {
		stubSubmit(rejected("operation invalid on native asset"));
		const ctx = writeCtx(
			sequencedServer([
				okResponse(100n),
				okResponse(7n),
				okResponse(50n),
				okResponse(50n),
			]),
		);
		ctx.establishedAllowances.add(grantKey(OWNER, SPENDER));
		const result = await burnFromCheck.run(ctx);
		expect(result.status).toBe("FAIL");
		expect(result.actual).toContain("native asset");
		expect(result.actual).toContain("known property of XLM");
		expect(result.actual).not.toContain("the contract itself granted");
	});

	// Registry populated, so the standing downgrade does not apply — but a
	// ledger failure is not the contract's answer, and the FAIL above is
	// what this input would otherwise reach.
	it("is UNVERIFIABLE when an established allowance's burn failed on-chain", async () => {
		stubSubmit(settledFailure("transaction abc123 failed on-chain"));
		const ctx = writeCtx(
			sequencedServer([
				okResponse(100n),
				okResponse(7n),
				okResponse(50n),
				okResponse(50n),
			]),
		);
		ctx.establishedAllowances.add(grantKey(OWNER, SPENDER));
		const result = await burnFromCheck.run(ctx);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(result.actual).toContain("reached the ledger and failed there");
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
describe("burnFromCheck with a thrown balance read", () => {
	it("names the error once when a before read throws", async () => {
		const result = await burnFromCheck.run(
			writeCtx(throwingAt([okResponse(5n)], 1)),
		);
		expect(result.status).toBe("UNVERIFIABLE");
		expect(once(result.actual, "ECONNREFUSED")).toBe(1);
		expect(result.evidence.error).toContain("ECONNREFUSED");
	});

	it("names the error once when a read after the setup approval throws", async () => {
		stubSubmit(APPLIED);
		const result = await burnFromCheck.run(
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
describe("burnFromCheck when the setup approval drains the holder", () => {
	it("does not send or blame a spend the holder can no longer afford", async () => {
		const submit = vi
			.spyOn(invoke, "submitWrite")
			.mockResolvedValueOnce(APPLIED)
			.mockResolvedValueOnce(rejected("HostError: Error(Contract, #10)"));
		const result = await burnFromCheck.run(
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
