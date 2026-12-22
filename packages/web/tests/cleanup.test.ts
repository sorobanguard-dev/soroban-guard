import { Account, Keypair, rpc, xdr } from "@stellar/stellar-sdk";
import { amountArg } from "soroban-guard/src/core/invoke.ts";
import type { Sep41Context } from "soroban-guard/src/sep41/context.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	ledgerResult,
	ledgerWithResults,
} from "../../soroban-guard/tests/fixtures/ledger.ts";

/**
 * The end of a browser run: sending the temporary account's units back,
 * and what the run reports when that account could not be set up. These
 * paths move the visitor's units or decide which verdicts survive, and a
 * healthy testnet never exercises them — so the network and the suite are
 * stubbed and `runChecks` is driven whole.
 */
vi.mock("soroban-guard/src/core/funding.ts", () => ({
	fundAccountInLedger: vi.fn(),
}));
vi.mock("soroban-guard/src/core/spec.ts", () => ({
	inspectContract: vi.fn(async () => ({ kind: "wasm", functions: [] })),
}));
vi.mock("soroban-guard/src/core/runner.ts", () => ({
	runSuite: vi.fn(async () => []),
}));
vi.mock("soroban-guard/src/sep41/index.ts", () => ({
	sep41Suite: { checks: [] },
	withCoverageGaps: (results: unknown) => results,
}));
vi.mock("soroban-guard/src/core/invoke.ts", async (importActual) => ({
	...(await importActual<typeof import("soroban-guard/src/core/invoke.ts")>()),
	simulateRead: vi.fn(async () => ({})),
	interpretSimulation: vi.fn(),
	submitWrite: vi.fn(),
}));

const { fundAccountInLedger } = await import(
	"soroban-guard/src/core/funding.ts"
);
const { interpretSimulation, simulateRead, submitWrite } = await import(
	"soroban-guard/src/core/invoke.ts"
);
const { runSuite } = await import("soroban-guard/src/core/runner.ts");
const { inspectContract } = await import("soroban-guard/src/core/spec.ts");
const { claimDemoTokens, transactionStatus, runChecks, tokenBalance } =
	await import("../src/scripts/run.ts");
const { mayStillLand } = await import("../src/scripts/owed.ts");
const { DEMO_CONTRACT } = await import("../src/data/demo.ts");

const OWNER = "GAFD36WZNOJ4NBHB25QL6XRU2OYNIQC3IEUAXPIQ7FVDYLJE5H5ZVQ5G";
const REQUEST = {
	contractId: "CBDMISFO47JSINAYSIPLDLJ6RZMP2L3MVLQPBSJ6YQO64V4XERIZZR54",
	rpcUrl: "https://example.invalid",
	networkPassphrase: "Test SDF Network ; September 2015",
	ownerAddress: OWNER,
	// Never called: the suite is stubbed. Present so no wallet is asked.
	ownerSigner: {} as never,
};

const balance = (value: bigint) =>
	({ kind: "ok", value, type: "scvI128" }) as const;

/**
 * Queue balance answers in the order the cleanup reads them: for each
 * send-back attempt, the temporary account and the wallet before it, then
 * both again to verify what the settled transfer moved.
 */
function reads(...values: bigint[]) {
	for (const value of values) {
		vi.mocked(interpretSimulation).mockReturnValueOnce(balance(value));
	}
}
const applied = { kind: "applied", txHash: "h", ledger: 1 } as const;
const rejected = {
	kind: "rejected",
	diagnostics: "tx_failed",
	settled: true,
} as const;

beforeEach(() => {
	vi.mocked(fundAccountInLedger).mockReset().mockResolvedValue(undefined);
	vi.mocked(interpretSimulation).mockReset();
	// Answers from a ledger past every one these tests settle in.
	vi.mocked(simulateRead)
		.mockReset()
		.mockResolvedValue({ latestLedger: 10_000 } as never);
	vi.mocked(submitWrite).mockReset();
	vi.mocked(runSuite).mockReset().mockResolvedValue([]);
	vi.mocked(inspectContract)
		.mockReset()
		.mockResolvedValue({ kind: "wasm", functions: [] });
	vi.spyOn(rpc.Server.prototype, "getAccount").mockImplementation(
		async (address: string) => new Account(address, "1"),
	);
	vi.spyOn(rpc.Server.prototype, "getLatestLedger").mockResolvedValue({
		sequence: 100,
	} as rpc.Api.GetLatestLedgerResponse);
	// Every ledger closed long past any window here, with none of the
	// tests' transactions in it: absence, wherever it is asked.
	vi.spyOn(rpc.Server.prototype, "getLedgers").mockImplementation(history([]));
});

/** A close time long past any window in these tests. */
const FAR = Math.floor(Date.now() / 1000) + 86_400;

/** A close time inside the windows here, which close at t=1000. */
const INSIDE = 900;

/**
 * A ledger history as `getLedgers` answers it: each ledger with its decoded
 * header and the results its metadata lists. Ledgers up to the last one
 * holding one of `transactions` closed inside the window, every later one
 * long past it. History reaches back to ledger `oldestLedger`.
 */
function history(
	transactions: { txHash: string; status: string; ledger: number }[],
	oldestLedger = 1,
) {
	const lastHolding = Math.max(0, ...transactions.map((tx) => tx.ledger));
	return async (request: unknown) => {
		const { startLedger, pagination } = request as {
			startLedger: number;
			pagination?: { limit?: number };
		};
		if (startLedger < oldestLedger) {
			throw new Error("ledger not retained");
		}
		return {
			ledgers: Array.from({ length: pagination?.limit ?? 5 }, (_, index) => {
				const sequence = startLedger + index;
				const results = transactions
					.filter((tx) => tx.ledger === sequence)
					.map((tx) =>
						ledgerResult(
							tx.txHash,
							tx.status === "SUCCESS"
								? xdr.TransactionResultResult.txSuccess([])
								: tx.status === "FAILED"
									? xdr.TransactionResultResult.txFailed([])
									: xdr.TransactionResultResult.txBadSeq(),
						),
					);
				return ledgerWithResults(
					sequence,
					sequence <= lastHolding ? INSIDE : FAR,
					results,
				);
			}),
		} as unknown as rpc.Api.GetLedgersResponse;
	};
}

afterEach(() => vi.restoreAllMocks());

function receipt(status: rpc.Api.GetTransactionStatus) {
	return { status } as rpc.Api.GetTransactionResponse;
}

/** A transaction valid until t=1000 that no ledger before 121 could include. */
const WINDOW = { validUntil: 1_000, earliestLedger: 121 };

/** "Not found", from an RPC whose latest ledger closed at `closeTime`. */
function notFound(closeTime: number): rpc.Api.GetMissingTransactionResponse {
	return {
		status: rpc.Api.GetTransactionStatus.NOT_FOUND,
		txHash: "",
		latestLedger: 200,
		latestLedgerCloseTime: closeTime,
		oldestLedger: 1,
		oldestLedgerCloseTime: 1,
	};
}

function pendingCleanup(
	cleanup: Awaited<ReturnType<typeof runChecks>>["cleanup"],
	hash: string,
) {
	expect(cleanup).toMatchObject({ pendingTxHash: hash });
	if (!cleanup || !("failed" in cleanup) || !cleanup.retry) {
		throw new Error("expected cleanup waiting for a receipt");
	}
	return cleanup.retry;
}

describe("runChecks cleanup", () => {
	it("does not attempt cleanup while an earlier write is unresolved", async () => {
		const hash = "ab".repeat(32);
		vi.mocked(runSuite).mockImplementationOnce(async (_suite, ctx) => {
			(ctx as Sep41Context).soundness.unresolvedWrite = { txHash: hash };
			return [];
		});
		vi.spyOn(rpc.Server.prototype, "getTransaction")
			.mockResolvedValueOnce(receipt(rpc.Api.GetTransactionStatus.NOT_FOUND))
			.mockResolvedValueOnce(receipt(rpc.Api.GetTransactionStatus.SUCCESS));
		reads(5n, 0n, 0n, 5n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const { cleanup } = await runChecks(REQUEST);
		const waiting = await pendingCleanup(cleanup, hash)();
		expect(submitWrite).not.toHaveBeenCalled();
		await expect(pendingCleanup(waiting, hash)()).resolves.toEqual({
			returned: 5n,
			settledThrough: 1,
		});
		expect(submitWrite).toHaveBeenCalledOnce();
	});

	it("reconciles a cleanup that applied after its response was lost", async () => {
		const hash = "cd".repeat(32);
		reads(5n, 0n, 0n, 5n);
		vi.mocked(submitWrite).mockResolvedValue({ kind: "timeout", txHash: hash });
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(
			receipt(rpc.Api.GetTransactionStatus.SUCCESS),
		);
		const { cleanup } = await runChecks(REQUEST);
		await expect(pendingCleanup(cleanup, hash)()).resolves.toEqual({
			returned: 5n,
		});
		expect(submitWrite).toHaveBeenCalledOnce();
	});

	// A receipt that arrives late is no more proof than one that arrives at
	// once: the balances still decide, and a send-back the token accepted
	// without moving anything is not sent a second time unverified.
	it("verifies a send-back whose receipt arrived after its response was lost", async () => {
		const hash = "ce".repeat(32);
		reads(5n, 0n, 5n, 0n);
		vi.mocked(submitWrite).mockResolvedValue({ kind: "timeout", txHash: hash });
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(
			receipt(rpc.Api.GetTransactionStatus.SUCCESS),
		);
		const { cleanup } = await runChecks(REQUEST);
		await expect(pendingCleanup(cleanup, hash)()).resolves.toMatchObject({
			failed: expect.stringContaining("left 5 units"),
			retry: expect.any(Function),
		});
		expect(submitWrite).toHaveBeenCalledOnce();
	});

	// Lookups by hash can miss a send-back that landed, as two servers
	// behind one URL can. The history has it, so the page reports the
	// return and sends nothing again.
	it("reports a send-back the lookups missed but the history holds", async () => {
		const hash = "ef".repeat(32);
		reads(5n, 0n, 0n, 5n);
		vi.mocked(submitWrite).mockResolvedValue({
			kind: "timeout",
			txHash: hash,
			window: WINDOW,
		});
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(
			notFound(WINDOW.validUntil + 5),
		);
		vi.mocked(rpc.Server.prototype.getLedgers).mockImplementation(
			history([{ txHash: hash, status: "SUCCESS", ledger: 130 }]),
		);

		const { cleanup } = await runChecks(REQUEST);

		await expect(pendingCleanup(cleanup, hash)()).resolves.toEqual({
			returned: 5n,
			settledThrough: 130,
		});
		expect(submitWrite).toHaveBeenCalledOnce();
	});

	// Each "Check transaction status" goes on with the history where the one
	// before stopped, so a long history is read once, over several clicks.
	it("goes on with the history from one status check to the next", async () => {
		const hash = "ef".repeat(32);
		reads(5n, 0n, 0n, 5n);
		vi.mocked(submitWrite).mockResolvedValue({
			kind: "timeout",
			txHash: hash,
			window: WINDOW,
		});
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(
			notFound(WINDOW.validUntil + 5),
		);
		// Ledgers 121 to 125 read, then the page at 126 fails, its
		// one-ledger retry too; the next check reads 126, which holds it.
		const ledgers = history([{ txHash: hash, status: "SUCCESS", ledger: 126 }]);
		vi.mocked(rpc.Server.prototype.getLedgers)
			.mockImplementationOnce(ledgers)
			.mockRejectedValueOnce(new Error("fetch failed"))
			.mockRejectedValueOnce(new Error("fetch failed"))
			.mockImplementation(ledgers);

		const { cleanup } = await runChecks(REQUEST);
		const first = await pendingCleanup(cleanup, hash)();
		await expect(pendingCleanup(first, hash)()).resolves.toEqual({
			returned: 5n,
			settledThrough: 126,
		});
		expect(
			vi
				.mocked(rpc.Server.prototype.getLedgers)
				.mock.calls.map(
					([request]) => (request as { startLedger: number }).startLedger,
				),
		).toEqual([121, 126, 126, 126]);
		expect(submitWrite).toHaveBeenCalledOnce();
	});

	// A send-back that times out hands on how far its own follow read the
	// history, and the first status check goes on from there.
	it("goes on with the history the send-back's follow had read", async () => {
		const hash = "ef".repeat(32);
		reads(5n, 0n, 0n, 5n);
		vi.mocked(submitWrite).mockResolvedValue({
			kind: "timeout",
			txHash: hash,
			window: WINDOW,
			progress: { txHash: hash, from: 121, next: 126 },
		});
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(
			notFound(WINDOW.validUntil + 5),
		);
		vi.mocked(rpc.Server.prototype.getLedgers).mockImplementation(
			history([{ txHash: hash, status: "SUCCESS", ledger: 126 }]),
		);

		const { cleanup } = await runChecks(REQUEST);
		await expect(pendingCleanup(cleanup, hash)()).resolves.toEqual({
			returned: 5n,
			settledThrough: 126,
		});
		expect(rpc.Server.prototype.getLedgers).toHaveBeenNthCalledWith(1, {
			startLedger: 126,
			pagination: { limit: 5 },
		});
	});

	// The suite's own unresolved write hands the cleanup how far its follow
	// read the history, and the first status check goes on from there.
	it("goes on with the history the suite's follow had read", async () => {
		const hash = "ab".repeat(32);
		vi.mocked(runSuite).mockImplementationOnce(async (_suite, ctx) => {
			(ctx as Sep41Context).soundness.unresolvedWrite = {
				txHash: hash,
				window: WINDOW,
				progress: { txHash: hash, from: 121, next: 126 },
			};
			return [];
		});
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(
			notFound(WINDOW.validUntil + 5),
		);
		reads(5n, 0n, 0n, 5n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const { cleanup } = await runChecks(REQUEST);
		await expect(pendingCleanup(cleanup, hash)()).resolves.toEqual({
			returned: 5n,
			settledThrough: 1,
		});
		expect(rpc.Server.prototype.getLedgers).toHaveBeenNthCalledWith(1, {
			startLedger: 126,
			pagination: { limit: 5 },
		});
	});

	// The send-back's own hash, failed on the ledger under a code other than
	// txFailed: it moved nothing, so the units are sent again, read from
	// that ledger on.
	it("sends again after the history shows the send-back failed under any code", async () => {
		const hash = "ef".repeat(32);
		// Every read answers from the ledger the failure was recorded in: a
		// read is a ledger the cleanup has seen, and later reads keep to it.
		vi.mocked(simulateRead).mockResolvedValue({ latestLedger: 130 } as never);
		reads(5n, 0n, 5n, 0n, 0n, 5n);
		vi.mocked(submitWrite)
			.mockResolvedValueOnce({ kind: "timeout", txHash: hash, window: WINDOW })
			.mockResolvedValueOnce(applied);
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(
			notFound(WINDOW.validUntil + 5),
		);
		vi.mocked(rpc.Server.prototype.getLedgers).mockImplementation(
			history([{ txHash: hash, status: "UNKNOWN", ledger: 130 }]),
		);

		const { cleanup } = await runChecks(REQUEST);

		await expect(pendingCleanup(cleanup, hash)()).resolves.toEqual({
			returned: 5n,
			settledThrough: 130,
		});
		expect(vi.mocked(submitWrite).mock.calls[1]?.[1]).toMatchObject({
			minLedger: 130,
		});
	});

	// The status lookup behind "Check transaction status" waits a minute at
	// most, however slowly the RPC's history answers. A send-back the click
	// then starts, once the lookup proves the first one did not apply, is
	// followed on its own.
	it("returns from a status check within a minute when the history hangs", async () => {
		const hash = "ef".repeat(32);
		vi.mocked(interpretSimulation).mockReturnValue(balance(5n));
		vi.mocked(submitWrite).mockResolvedValue({
			kind: "timeout",
			txHash: hash,
			window: WINDOW,
		});
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(
			notFound(WINDOW.validUntil + 5),
		);
		vi.mocked(rpc.Server.prototype.getLedgers).mockImplementation(
			() => new Promise(() => {}),
		);
		const { cleanup } = await runChecks(REQUEST);
		vi.useFakeTimers();
		try {
			let settled = false;
			const checking = pendingCleanup(cleanup, hash)().then((next) => {
				settled = true;
				return next;
			});
			// The history request has started, and is what the check waits on.
			await vi.advanceTimersByTimeAsync(59_000);
			expect(rpc.Server.prototype.getLedgers).toHaveBeenCalled();
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(1_000);
			// Still waiting on the same transfer, and the key still reachable.
			pendingCleanup(await checking, hash);
			expect(submitWrite).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	// A send whose request failed may never have reached the network.
	// Waiting on its receipt alone would wait forever; once its window has
	// passed and the ledger history shows it nowhere, sending again is safe.
	it("sends the units back again once the first transfer provably never landed", async () => {
		const hash = "ef".repeat(32);
		reads(5n, 0n, 5n, 0n, 0n, 5n);
		vi.mocked(submitWrite)
			.mockResolvedValueOnce({ kind: "timeout", txHash: hash, window: WINDOW })
			.mockResolvedValueOnce(applied);
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(
			notFound(WINDOW.validUntil + 5),
		);

		const { cleanup } = await runChecks(REQUEST);

		await expect(pendingCleanup(cleanup, hash)()).resolves.toEqual({
			returned: 5n,
			settledThrough: 1,
		});
		const [first, second] = vi.mocked(submitWrite).mock.calls;
		expect(second?.[1].signer).toBe(first?.[1].signer);
	});

	it.each([
		["its window is still open", notFound(WINDOW.validUntil - 10), 1],
		[
			"the RPC's history no longer covers the whole window",
			notFound(WINDOW.validUntil + 5),
			125,
		],
	])(
		"keeps waiting, without sending again, while %s",
		async (_case, seen, oldest) => {
			const hash = "ef".repeat(32);
			vi.mocked(interpretSimulation).mockReturnValue(balance(5n));
			vi.mocked(submitWrite).mockResolvedValue({
				kind: "timeout",
				txHash: hash,
				window: WINDOW,
			});
			vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(seen);
			vi.mocked(rpc.Server.prototype.getLedgers).mockImplementation(
				history([], oldest),
			);

			const { cleanup } = await runChecks(REQUEST);

			pendingCleanup(await pendingCleanup(cleanup, hash)(), hash);
			expect(submitWrite).toHaveBeenCalledOnce();
		},
	);

	// The case that separates the two questions: past the deadline, with no
	// history to say whether the transaction applied. It can no longer land,
	// so Run and the faucet may go on, reading from ledger 200; whether it
	// landed is still open, so nothing is sent again. A later check whose
	// lookup fails keeps what the earlier one saw.
	it.each([
		["a send-back the history no longer covers", "send-back", 1],
		["an earlier write the network answered DUPLICATE", "suite", 0],
	] as const)(
		"lets the page go on, sending nothing again, once %s can no longer apply",
		async (_case, sent, sends) => {
			const hash = "ef".repeat(32);
			vi.mocked(runSuite).mockImplementationOnce(async (_suite, ctx) => {
				if (sent === "suite") {
					(ctx as Sep41Context).soundness.unresolvedWrite = {
						txHash: hash,
						window: { validUntil: WINDOW.validUntil },
					};
				}
				return [];
			});
			vi.mocked(interpretSimulation).mockReturnValue(balance(5n));
			vi.mocked(submitWrite).mockResolvedValue({
				kind: "timeout",
				txHash: hash,
				window: WINDOW,
			});
			vi.spyOn(rpc.Server.prototype, "getTransaction")
				.mockResolvedValueOnce(notFound(WINDOW.validUntil + 5))
				.mockRejectedValueOnce(new Error("fetch failed"));
			vi.mocked(rpc.Server.prototype.getLedgers).mockImplementation(
				history([], 125),
			);

			const { cleanup } = await runChecks(REQUEST);
			expect(mayStillLand(cleanup)).toBe(true);
			const checked = await pendingCleanup(cleanup, hash)();
			expect(checked).toMatchObject({
				pendingTxHash: hash,
				closedAfterDeadline: 200,
				failed: expect.stringMatching(
					/can no longer apply: ledger 200 closed after its deadline\. Whether it applied before then is not yet known\.$/,
				),
			});
			expect(mayStillLand(checked)).toBe(false);
			const again = await pendingCleanup(checked, hash)();
			expect(again).toMatchObject({ closedAfterDeadline: 200 });
			expect(mayStillLand(again)).toBe(false);
			expect(submitWrite).toHaveBeenCalledTimes(sends);
		},
	);

	// The page's floor holds the next run from its first read: the setup's
	// own transactions can only raise it.
	it.each([
		["the request's ledger", 150, 200],
		["the setup's later one", 250, 250],
	])("holds the next run's reads to %s", async (_case, funded, expected) => {
		vi.mocked(fundAccountInLedger).mockResolvedValue(funded);
		vi.mocked(interpretSimulation).mockReturnValue(balance(0n));
		await runChecks({ ...REQUEST, minLedger: 200 });
		const ctx = vi.mocked(runSuite).mock.calls[0]?.[1] as Sep41Context;
		expect(ctx.soundness.settledThrough).toBe(expected);
		expect(vi.mocked(simulateRead).mock.calls.at(-1)?.[2]).toMatchObject({
			method: "balance",
			minLedger: expected,
		});
	});

	it("resumes a paused cleanup once the earlier write provably never landed", async () => {
		const hash = "ab".repeat(32);
		vi.mocked(runSuite).mockImplementationOnce(async (_suite, ctx) => {
			(ctx as Sep41Context).soundness.unresolvedWrite = {
				txHash: hash,
				window: WINDOW,
			};
			return [];
		});
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(
			notFound(WINDOW.validUntil + 5),
		);
		reads(5n, 0n, 0n, 5n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const { cleanup } = await runChecks(REQUEST);

		expect(submitWrite).not.toHaveBeenCalled();
		await expect(pendingCleanup(cleanup, hash)()).resolves.toEqual({
			returned: 5n,
			settledThrough: 1,
		});
		expect(submitWrite).toHaveBeenCalledOnce();
	});

	// A trustline that may still land can change the temporary account under
	// any check naming it. The suite gets an untouched address instead, so
	// the trustline costs the spender's checks and the holder's still run.
	it.each([
		["every lookup fails", undefined],
		// Built after ledger 100, so it could be in 101, which this history
		// no longer holds: past its window proves nothing.
		["history starts after it could have landed", 102],
	])(
		"keeps an unconfirmed trustline's account out of the suite (%s)",
		async (_case, oldestLedger) => {
			vi.useFakeTimers();
			try {
				vi.mocked(inspectContract).mockResolvedValue({
					kind: "native",
					stellarAsset: true,
				});
				vi.mocked(interpretSimulation).mockReturnValue({
					kind: "ok",
					type: "scvString",
					value: `TEST:${OWNER}`,
				});
				const send = vi
					.spyOn(rpc.Server.prototype, "sendTransaction")
					.mockRejectedValue(new Error("lost response"));
				const lookup = vi.spyOn(rpc.Server.prototype, "getTransaction");
				if (oldestLedger === undefined) {
					lookup.mockRejectedValue(new Error("lookup failed"));
				} else {
					lookup.mockResolvedValue(
						notFound(Math.floor(Date.now() / 1000) + 3_600),
					);
					vi.mocked(rpc.Server.prototype.getLedgers).mockImplementation(
						history([], oldestLedger),
					);
				}

				const running = runChecks(REQUEST);
				// Followed past its 60-second window, then given up on.
				await vi.advanceTimersByTimeAsync(5 * 60_000);
				const outcome = await running;

				expect(send).toHaveBeenCalledOnce();
				const trustlineAccount = (
					send.mock.calls[0]?.[0] as { source: string } | undefined
				)?.source;
				const ctx = vi.mocked(runSuite).mock.calls[0]?.[1] as Sep41Context;
				expect(outcome.spenderSetupFailed).toMatch(
					/could not be confirmed; transaction [a-f0-9]{64} may still apply/,
				);
				expect(ctx.soundness.unresolvedWrite).toBeUndefined();
				expect(ctx.parties.spender).toMatchObject({ isThrowaway: true });
				expect(ctx.parties.spender.signer).toBeUndefined();
				expect(ctx.parties.spender.address).not.toBe(trustlineAccount);
				expect(outcome.cleanup).toBeUndefined();
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("fails setup as known when the trustline provably never landed", async () => {
		vi.mocked(inspectContract).mockResolvedValue({
			kind: "native",
			stellarAsset: true,
		});
		vi.mocked(interpretSimulation).mockReturnValue({
			kind: "ok",
			type: "scvString",
			value: `TEST:${OWNER}`,
		});
		vi.spyOn(rpc.Server.prototype, "sendTransaction").mockRejectedValue(
			new Error("lost response"),
		);
		// Ledger time well past its 60-second window, and history back to
		// the first ledger after the one read before it was built.
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(
			notFound(Math.floor(Date.now() / 1000) + 3_600),
		);
		vi.mocked(rpc.Server.prototype.getLedgers).mockImplementation(
			history([], 101),
		);

		const outcome = await runChecks(REQUEST);

		expect(outcome.spenderSetupFailed).toBe(
			`the temporary account's trustline to TEST expired without landing`,
		);
	});

	// A balance read from before the run's latest transaction could miss
	// units that transaction credited: the cleanup keeps the key and asks
	// again rather than reporting nothing to return.
	it("keeps the key when the balance comes from before the run's latest transaction", async () => {
		vi.mocked(runSuite).mockImplementationOnce(async (_suite, ctx) => {
			(ctx as Sep41Context).soundness.settledThrough = 500;
			return [];
		});
		vi.mocked(simulateRead).mockResolvedValueOnce({
			latestLedger: 499,
		} as never);
		reads(5n, 0n, 0n, 5n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const { cleanup } = await runChecks(REQUEST);
		expect(cleanup).toMatchObject({
			failed: expect.stringContaining("at ledger 499, before ledger 500"),
			retry: expect.any(Function),
		});
		expect(submitWrite).not.toHaveBeenCalled();
		const retry = cleanup && "retry" in cleanup ? cleanup.retry : undefined;
		await expect(retry?.()).resolves.toEqual({
			returned: 5n,
			settledThrough: 500,
		});
		expect(
			vi.mocked(submitWrite).mock.calls[0]?.[1].minLedger,
		).toBeGreaterThanOrEqual(500);
	});

	// The send-back is decided on both readings, so it must not simulate
	// from state older than either: its floor is the later of their ledgers.
	it("submits the send-back from the ledger both readings were taken at", async () => {
		reads(5n, 0n, 0n, 5n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		await runChecks(REQUEST);
		expect(vi.mocked(submitWrite).mock.calls[0]?.[1].minLedger).toBe(10_000);
	});

	// The paused cleanup resumes once the earlier write settles, and its
	// balance read must not describe state from before that write.
	it("reads the balance from the ledger the earlier write settled in", async () => {
		const hash = "ab".repeat(32);
		vi.mocked(runSuite).mockImplementationOnce(async (_suite, ctx) => {
			(ctx as Sep41Context).soundness.unresolvedWrite = { txHash: hash };
			return [];
		});
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue({
			status: rpc.Api.GetTransactionStatus.SUCCESS,
			ledger: 777,
		} as rpc.Api.GetTransactionResponse);
		// Answers from the settlement ledger itself, so the floor the reads
		// pass on is that ledger and no later one.
		vi.mocked(simulateRead).mockResolvedValue({ latestLedger: 777 } as never);
		reads(5n, 0n, 0n, 5n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const { cleanup } = await runChecks(REQUEST);
		await expect(pendingCleanup(cleanup, hash)()).resolves.toEqual({
			returned: 5n,
			settledThrough: 777,
		});
		expect(vi.mocked(simulateRead).mock.calls.at(-1)?.[2]).toMatchObject({
			minLedger: 777,
		});
		expect(vi.mocked(submitWrite).mock.calls[0]?.[1]).toMatchObject({
			minLedger: 777,
		});
	});

	// A reads-only run signs nothing at all: no temporary spender is
	// funded or trustlined, and neither party holds a signer. The spender
	// is a keyless generated address, the shape a failed setup leaves.
	it("sets up no spender account and signs nothing in a reads-only run", async () => {
		vi.mocked(inspectContract).mockResolvedValue({
			kind: "native",
			stellarAsset: true,
		});
		vi.mocked(interpretSimulation).mockReturnValue({
			kind: "ok",
			type: "scvString",
			value: `TEST:${OWNER}`,
		});
		const send = vi
			.spyOn(rpc.Server.prototype, "sendTransaction")
			.mockResolvedValue({
				status: "PENDING",
				hash: "",
			} as unknown as rpc.Api.SendTransactionResponse);
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue({
			status: rpc.Api.GetTransactionStatus.SUCCESS,
			ledger: 321,
		} as rpc.Api.GetTransactionResponse);

		const outcome = await runChecks({ ...REQUEST, ownerSigner: null });

		expect(fundAccountInLedger).not.toHaveBeenCalled();
		expect(send).not.toHaveBeenCalled();
		expect(
			vi.mocked(simulateRead).mock.calls.map(([, , call]) => call.method),
		).not.toContain("name");
		const ctx = vi.mocked(runSuite).mock.calls[0]?.[1] as Sep41Context;
		expect(ctx.parties.owner.signer).toBeUndefined();
		expect(ctx.parties.spender.signer).toBeUndefined();
		expect(ctx.parties.spender.isThrowaway).toBe(true);
		expect(ctx.parties.spender.address).not.toBe(OWNER);
		expect(() =>
			Keypair.fromPublicKey(ctx.parties.spender.address),
		).not.toThrow();
		expect(outcome.cleanup).toBeUndefined();
		expect(outcome.spenderSetupFailed).toBeUndefined();
	});

	// The setup's own transactions count like the suite's writes.
	it("holds the suite to the ledger the temporary account's funding landed in", async () => {
		vi.mocked(fundAccountInLedger).mockResolvedValue(300);
		await runChecks(REQUEST);
		const ctx = vi.mocked(runSuite).mock.calls[0]?.[1] as Sep41Context;
		expect(ctx.soundness.settledThrough).toBe(300);
	});

	it("holds the suite to the ledger its trustline landed in", async () => {
		vi.mocked(fundAccountInLedger).mockResolvedValue(300);
		vi.mocked(inspectContract).mockResolvedValue({
			kind: "native",
			stellarAsset: true,
		});
		vi.mocked(interpretSimulation).mockReturnValue({
			kind: "ok",
			type: "scvString",
			value: `TEST:${OWNER}`,
		});
		vi.spyOn(rpc.Server.prototype, "sendTransaction").mockResolvedValue({
			status: "PENDING",
			hash: "",
		} as unknown as rpc.Api.SendTransactionResponse);
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue({
			status: rpc.Api.GetTransactionStatus.SUCCESS,
			ledger: 321,
		} as rpc.Api.GetTransactionResponse);
		await runChecks(REQUEST);
		const ctx = vi.mocked(runSuite).mock.calls[0]?.[1] as Sep41Context;
		expect(ctx.soundness.settledThrough).toBe(321);
	});

	// XLM is never sent back, so an unresolved transaction leaves nothing to
	// wait for: the page reports no cleanup due, and the results keep the
	// hash.
	it("waits on nothing for native XLM, which is not sent back", async () => {
		const hash = "ab".repeat(32);
		vi.mocked(inspectContract).mockResolvedValue({
			kind: "native",
			stellarAsset: true,
		});
		vi.mocked(interpretSimulation).mockReturnValue({
			kind: "ok",
			type: "scvString",
			value: "native",
		});
		vi.mocked(runSuite).mockImplementationOnce(async (_suite, ctx) => {
			(ctx as Sep41Context).soundness.unresolvedWrite = { txHash: hash };
			return [];
		});
		const lookup = vi.spyOn(rpc.Server.prototype, "getTransaction");

		const outcome = await runChecks(REQUEST);
		expect(outcome.cleanup).toEqual({ returned: 0n });
		expect(lookup).not.toHaveBeenCalled();
		expect(submitWrite).not.toHaveBeenCalled();
		// Nothing is sent back, but the write may still land: the page holds it.
		expect(outcome.unresolvedWrite).toEqual({ txHash: hash });
	});

	// A run with no temporary account to clean up still hands the page a
	// write that may still land; one whose cleanup waits on it does not.
	it.each([
		[
			"a named counterparty",
			{ spenderAddress: OWNER },
			{ txHash: "ab".repeat(32) },
		],
		["a cleanup waiting on it", {}, undefined],
	])(
		"hands the page an unresolved write with %s",
		async (_case, request, handed) => {
			vi.mocked(runSuite).mockImplementationOnce(async (_suite, ctx) => {
				(ctx as Sep41Context).soundness.unresolvedWrite = {
					txHash: "ab".repeat(32),
				};
				return [];
			});
			const outcome = await runChecks({ ...REQUEST, ...request });
			expect(outcome.unresolvedWrite).toEqual(handed);
		},
	);

	// The asset's name is read from the run's floor: a backend behind it
	// fails the setup instead of passing for an asset it cannot identify.
	// The trustline the identified asset needs is declined here, so the
	// setup ends at once either way, with the reason it stopped.
	it.each([
		[
			"identifies the asset from a name read at the floor",
			300,
			/trustline to TEST was refused/,
		],
		[
			"fails setup on a name read from before the floor",
			299,
			/the asset contract's name\(\) could not be read/,
		],
	])("%s", async (_case, answeredAt, setupFailed) => {
		vi.mocked(inspectContract).mockResolvedValue({
			kind: "native",
			stellarAsset: true,
		});
		vi.mocked(simulateRead).mockResolvedValue({
			latestLedger: answeredAt,
		} as never);
		vi.mocked(interpretSimulation).mockReturnValue({
			kind: "ok",
			type: "scvString",
			value: `TEST:${OWNER}`,
		});
		vi.spyOn(rpc.Server.prototype, "sendTransaction").mockResolvedValue({
			status: "ERROR",
			hash: "",
			errorResult: { result: { type: "txInsufficientFee" } },
		} as unknown as rpc.Api.SendTransactionResponse);
		const outcome = await runChecks({ ...REQUEST, minLedger: 300 });
		expect(vi.mocked(simulateRead).mock.calls[0]?.[2]).toMatchObject({
			method: "name",
			minLedger: 300,
		});
		expect(outcome.spenderSetupFailed).toMatch(setupFailed);
	});

	// An asset contract whose `name()` cannot be read may wrap XLM, which is
	// not sent back; an issued asset's gave the account no trustline, so it
	// holds none. The balance read here would find units all the same.
	it("sends nothing back from an asset contract whose asset could not be read", async () => {
		vi.mocked(inspectContract).mockResolvedValue({
			kind: "native",
			stellarAsset: true,
		});
		vi.mocked(interpretSimulation)
			.mockReturnValueOnce({ kind: "trapped", diagnostics: "name failed" })
			.mockReturnValue(balance(5n));
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const { cleanup } = await runChecks(REQUEST);
		expect(cleanup).toEqual({ returned: 0n });
		expect(submitWrite).not.toHaveBeenCalled();
	});

	// WASM whose spec cannot be read is no asset contract: nothing about it
	// is read as an asset, and what the account received goes back.
	it("sends back from a WASM token whose spec cannot be read", async () => {
		vi.mocked(inspectContract).mockResolvedValue({
			kind: "native",
			stellarAsset: false,
		});
		reads(5n, 0n, 0n, 5n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const { cleanup } = await runChecks(REQUEST);
		expect(cleanup).toEqual({ returned: 5n, settledThrough: 1 });
		expect(
			vi.mocked(simulateRead).mock.calls.map(([, , call]) => call.method),
		).not.toContain("name");
	});

	// A follow that saw the deadline pass hands that ledger on, so the first
	// cleanup already lets the page go on, while it still waits for proof
	// before sending again.
	it("starts a cleanup the page can go on from when the follow saw the deadline pass", async () => {
		const hash = "ef".repeat(32);
		vi.mocked(interpretSimulation).mockReturnValue(balance(5n));
		vi.mocked(submitWrite).mockResolvedValue({
			kind: "timeout",
			txHash: hash,
			window: WINDOW,
			closedAfterDeadline: 200,
		});

		const { cleanup } = await runChecks(REQUEST);
		expect(cleanup).toMatchObject({
			pendingTxHash: hash,
			closedAfterDeadline: 200,
		});
		expect(mayStillLand(cleanup)).toBe(false);
		expect(submitWrite).toHaveBeenCalledOnce();
	});

	it("says why the network declined the trustline", async () => {
		vi.mocked(inspectContract).mockResolvedValue({
			kind: "native",
			stellarAsset: true,
		});
		vi.mocked(interpretSimulation).mockReturnValue({
			kind: "ok",
			type: "scvString",
			value: `TEST:${OWNER}`,
		});
		vi.spyOn(rpc.Server.prototype, "sendTransaction").mockResolvedValue({
			status: "ERROR",
			hash: "",
			errorResult: { result: { type: "txInsufficientFee" } },
		} as unknown as rpc.Api.SendTransactionResponse);

		const outcome = await runChecks(REQUEST);
		expect(outcome.spenderSetupFailed).toBe(
			"the temporary account's trustline to TEST was refused (ERROR: txInsufficientFee)",
		);
	});

	it("returns what the temporary account holds to the owner", async () => {
		reads(5n, 0n, 0n, 5n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const outcome = await runChecks(REQUEST);

		expect(outcome.cleanup).toEqual({ returned: 5n, settledThrough: 1 });
		expect(submitWrite).toHaveBeenCalledOnce();
	});

	// A receipt for the send-back is not proof the units moved: a token that
	// accepts the transfer and leaves the balance where it was must not be
	// reported as returned, or the page drops the only key to them.
	it("does not report a send-back the token accepted but did not move", async () => {
		reads(5n, 0n, 5n, 0n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const outcome = await runChecks(REQUEST);

		expect(outcome.cleanup).toMatchObject({
			failed: expect.stringContaining("left 5 units"),
			retry: expect.any(Function),
		});
	});

	// An empty temporary account leaves nothing to recover, whatever the
	// wallet was credited (a fee-on-transfer token, say): the shortfall is
	// reported and no retry is offered, since it could only loop.
	it("ends the cleanup with the shortfall when the temporary account is empty", async () => {
		reads(5n, 0n, 0n, 3n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const outcome = await runChecks(REQUEST);

		expect(outcome.cleanup).toEqual({
			failed: expect.stringContaining("rose by 3 of 5 units"),
			settledThrough: 1,
		});
		expect(submitWrite).toHaveBeenCalledOnce();
	});

	// A wallet answer from an older ledger than the temporary account's is
	// not a shortfall: it may predate the units' arrival. Nothing is sent
	// and the retry stays.
	it("keeps the key when the initial wallet read is older than the temporary account's", async () => {
		reads(5n, 0n);
		vi.mocked(simulateRead)
			.mockResolvedValueOnce({ latestLedger: 15 } as never)
			.mockResolvedValueOnce({ latestLedger: 11 } as never);

		const outcome = await runChecks(REQUEST);

		expect(outcome.cleanup).toMatchObject({
			failed: expect.stringContaining(
				"wallet's balance was read at ledger 11, before the temporary account's at 15",
			),
			retry: expect.any(Function),
		});
		expect(submitWrite).not.toHaveBeenCalled();
	});

	it("does not close the cleanup on an immediate wallet read older than the temporary account's", async () => {
		reads(5n, 0n, 0n, 3n);
		vi.mocked(simulateRead)
			.mockResolvedValueOnce({ latestLedger: 10 } as never)
			.mockResolvedValueOnce({ latestLedger: 10 } as never)
			.mockResolvedValueOnce({ latestLedger: 20 } as never)
			.mockResolvedValueOnce({ latestLedger: 12 } as never);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const outcome = await runChecks(REQUEST);

		expect(outcome.cleanup).toMatchObject({
			failed: expect.stringContaining("before the temporary account's at 20"),
			retry: expect.any(Function),
		});
		expect(submitWrite).toHaveBeenCalledOnce();
	});

	it("does not close the cleanup on a delayed wallet read older than the temporary account's", async () => {
		const hash = "ef".repeat(32);
		reads(5n, 0n, 0n, 3n);
		vi.mocked(simulateRead)
			.mockResolvedValueOnce({ latestLedger: 10 } as never)
			.mockResolvedValueOnce({ latestLedger: 10 } as never)
			.mockResolvedValueOnce({ latestLedger: 20 } as never)
			.mockResolvedValueOnce({ latestLedger: 12 } as never);
		vi.mocked(submitWrite).mockResolvedValue({
			kind: "timeout",
			txHash: hash,
		});
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(
			receipt(rpc.Api.GetTransactionStatus.SUCCESS),
		);

		const { cleanup } = await runChecks(REQUEST);
		const retried = await pendingCleanup(cleanup, hash)();

		expect(retried).toMatchObject({
			failed: expect.stringContaining("before the temporary account's at 20"),
			retry: expect.any(Function),
		});
		expect(submitWrite).toHaveBeenCalledOnce();
	});

	it("does not close the cleanup on a retry's wallet read older than the temporary account's", async () => {
		reads(5n, 0n, 2n, 3n, 0n, 3n);
		vi.mocked(simulateRead)
			.mockResolvedValueOnce({ latestLedger: 10 } as never)
			.mockResolvedValueOnce({ latestLedger: 10 } as never)
			.mockResolvedValueOnce({ latestLedger: 15 } as never)
			.mockResolvedValueOnce({ latestLedger: 15 } as never)
			.mockResolvedValueOnce({ latestLedger: 20 } as never)
			.mockResolvedValueOnce({ latestLedger: 18 } as never);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const outcome = await runChecks(REQUEST);
		const cleanup = outcome.cleanup;
		if (cleanup === undefined || !("failed" in cleanup) || !cleanup.retry) {
			throw new Error(`expected a retryable cleanup, got ${String(cleanup)}`);
		}
		const retried = await cleanup.retry();

		expect(submitWrite).toHaveBeenCalledOnce();
		expect(retried).toMatchObject({
			failed: expect.stringContaining("before the temporary account's at 20"),
			retry: expect.any(Function),
		});
		expect("failed" in retried ? retried.failed : "").not.toContain("rose by");
	});

	// A partial move is a confirmed remainder: the retry sends only what is
	// still in the temporary account, never the whole amount again.
	it("resends only the confirmed remainder after a partial send-back", async () => {
		reads(5n, 0n, 2n, 3n, 2n, 3n, 0n, 5n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const outcome = await runChecks(REQUEST);
		const cleanup = outcome.cleanup;
		if (cleanup === undefined || !("failed" in cleanup) || !cleanup.retry) {
			throw new Error(`expected a retryable cleanup, got ${String(cleanup)}`);
		}
		expect(cleanup.failed).toContain("moved 3 of 5 units back");

		await expect(cleanup.retry()).resolves.toEqual({
			returned: 5n,
			settledThrough: 1,
		});
		expect(vi.mocked(submitWrite).mock.calls[1]?.[1].args?.[2]).toEqual(
			amountArg(2n),
		);
	});

	// A retry must not trust an answer older than the one that confirmed
	// the remainder: an RPC behind that ledger can still show the units the
	// first transfer moved, and sending them again would overdraw.
	it("rejects a retry's balance from before the confirmed remainder", async () => {
		reads(5n, 0n, 2n, 3n, 5n, 0n);
		vi.mocked(simulateRead)
			.mockResolvedValueOnce({ latestLedger: 10 } as never)
			.mockResolvedValueOnce({ latestLedger: 10 } as never)
			.mockResolvedValueOnce({ latestLedger: 15 } as never)
			.mockResolvedValueOnce({ latestLedger: 15 } as never)
			.mockResolvedValueOnce({ latestLedger: 11 } as never)
			.mockResolvedValueOnce({ latestLedger: 11 } as never);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const outcome = await runChecks(REQUEST);
		const cleanup = outcome.cleanup;
		if (cleanup === undefined || !("failed" in cleanup) || !cleanup.retry) {
			throw new Error(`expected a retryable cleanup, got ${String(cleanup)}`);
		}
		const retried = await cleanup.retry();

		expect(submitWrite).toHaveBeenCalledOnce();
		expect(retried).toMatchObject({
			failed: expect.stringContaining("current ledger"),
			retry: expect.any(Function),
		});
	});

	// The remainder a transfer back left is the most a retry may send: a
	// balance that reads higher is reported, not sent.
	it("sends no more than the confirmed remainder when the balance rises", async () => {
		reads(5n, 0n, 2n, 3n, 4n, 3n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const outcome = await runChecks(REQUEST);
		const cleanup = outcome.cleanup;
		if (cleanup === undefined || !("failed" in cleanup) || !cleanup.retry) {
			throw new Error(`expected a retryable cleanup, got ${String(cleanup)}`);
		}
		const retried = await cleanup.retry();

		expect(submitWrite).toHaveBeenCalledOnce();
		expect(retried).toMatchObject({
			failed: expect.stringContaining("more than the 2 units"),
			retry: expect.any(Function),
		});
	});

	// A verification that reads more than the last remainder does not raise
	// the cap: the next attempts send nothing rather than the higher amount.
	it("keeps the remainder cap when a verification reads a higher balance", async () => {
		reads(5n, 0n, 2n, 3n, 2n, 3n, 4n, 3n, 4n, 3n, 4n, 3n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const outcome = await runChecks(REQUEST);
		const first = outcome.cleanup;
		if (first === undefined || !("failed" in first) || !first.retry) {
			throw new Error(`expected a retryable cleanup, got ${String(first)}`);
		}
		const second = await first.retry();
		if (!("failed" in second) || !second.retry) {
			throw new Error(`expected a retryable cleanup, got ${String(second)}`);
		}
		const third = await second.retry();

		const sent = vi
			.mocked(submitWrite)
			.mock.calls.map((call) => call[1].args?.[2]);
		expect(sent).toEqual([amountArg(5n), amountArg(2n)]);
		expect(second).toMatchObject({
			failed: expect.stringContaining("more than the 2 units"),
		});
		expect(third).toMatchObject({
			failed: expect.stringContaining("more than the 2 units"),
			retry: expect.any(Function),
		});
	});

	// The cap starts at the amount the first attempt tried to send, so a
	// refused transfer followed by a rising balance sends nothing more.
	it("caps a retry at the amount first attempted when that transfer was refused", async () => {
		reads(5n, 0n, 7n, 0n);
		vi.mocked(submitWrite)
			.mockResolvedValueOnce(rejected as never)
			.mockResolvedValue(applied);

		const outcome = await runChecks(REQUEST);
		const cleanup = outcome.cleanup;
		if (cleanup === undefined || !("failed" in cleanup) || !cleanup.retry) {
			throw new Error(`expected a retryable cleanup, got ${String(cleanup)}`);
		}
		const retried = await cleanup.retry();

		expect(submitWrite).toHaveBeenCalledOnce();
		expect(retried).toMatchObject({
			failed: expect.stringContaining("more than the 5 units"),
			retry: expect.any(Function),
		});
	});

	// The temporary account's reading counts even when the wallet's read
	// beside it fails: its lower balance and later ledger still bind.
	it("keeps a remainder read beside a failed wallet read", async () => {
		reads(5n, 0n, 2n, 5n, 0n, 5n, 0n);
		vi.mocked(simulateRead)
			.mockResolvedValueOnce({ latestLedger: 10 } as never)
			.mockResolvedValueOnce({ latestLedger: 10 } as never)
			.mockResolvedValueOnce({ latestLedger: 15 } as never)
			.mockRejectedValueOnce(new Error("Request timed out"))
			.mockResolvedValueOnce({ latestLedger: 11 } as never)
			.mockResolvedValueOnce({ latestLedger: 11 } as never);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const outcome = await runChecks(REQUEST);
		const first = outcome.cleanup;
		if (first === undefined || !("failed" in first) || !first.retry) {
			throw new Error(`expected a retryable cleanup, got ${String(first)}`);
		}
		const second = await first.retry();
		if ("failed" in second && second.retry) {
			await second.retry();
		}

		expect(submitWrite).toHaveBeenCalledOnce();
	});

	// The cleanup owes the wallet what the temporary account held when it
	// began, however many attempts it takes: a retry that moves its own
	// share must not hide units an earlier attempt lost.
	it("keeps an earlier attempt's shortfall after a retry succeeds", async () => {
		reads(5n, 0n, 2n, 1n, 2n, 1n, 0n, 3n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const outcome = await runChecks(REQUEST);
		const cleanup = outcome.cleanup;
		if (cleanup === undefined || !("failed" in cleanup) || !cleanup.retry) {
			throw new Error(`expected a retryable cleanup, got ${String(cleanup)}`);
		}
		await expect(cleanup.retry()).resolves.toEqual({
			failed: expect.stringContaining("rose by 3 of 5 units"),
			settledThrough: 1,
		});
	});

	// More arriving than was sent is not a clean return either: another
	// transfer reached the wallet while the page was measuring.
	it("reports a wallet credit larger than the units sent back", async () => {
		reads(5n, 0n, 0n, 8n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const outcome = await runChecks(REQUEST);

		expect(outcome.cleanup).toEqual({
			returned: 5n,
			discrepancy: expect.stringContaining("rose by 8, 3 more than"),
			settledThrough: 1,
		});
		// The page measured the difference; it did not see where it came from.
		expect(
			outcome.cleanup && "discrepancy" in outcome.cleanup
				? outcome.cleanup.discrepancy
				: "",
		).toContain("cannot tell where the difference came from");
	});

	// The page holds a balance to the suite's rules: a u64 zero is not an
	// i128 zero, so it cannot prove the temporary account empty.
	it("keeps the key when the temporary account's balance is not an i128", async () => {
		vi.mocked(interpretSimulation).mockReturnValueOnce({
			kind: "ok",
			value: 0n,
			type: "scvU64",
		} as never);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const { cleanup } = await runChecks(REQUEST);

		expect(cleanup).toMatchObject({
			failed: expect.stringContaining("expected an i128"),
		});
		expect(submitWrite).not.toHaveBeenCalled();
	});

	// Void is no balance at all, so it cannot prove the account empty either.
	it("keeps the key when the temporary account's balance is void", async () => {
		vi.mocked(interpretSimulation).mockReturnValueOnce({
			kind: "ok",
			value: null,
			type: "scvVoid",
		} as never);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const { cleanup } = await runChecks(REQUEST);

		expect(cleanup).toMatchObject({
			failed: expect.stringContaining("returned void, expected an i128"),
		});
		expect(submitWrite).not.toHaveBeenCalled();
	});

	// A restored answer is last-known state, not current state: it cannot
	// say the temporary account is empty.
	it("keeps the key when the balance comes from an archived entry", async () => {
		vi.mocked(simulateRead).mockResolvedValueOnce({
			latestLedger: 10_000,
			transactionData: {},
			restorePreamble: { transactionData: {}, minResourceFee: "1" },
		} as never);
		reads(0n);
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const { cleanup } = await runChecks(REQUEST);

		expect(cleanup).toMatchObject({
			failed: expect.stringContaining("archived entry"),
			retry: expect.any(Function),
		});
		expect(submitWrite).not.toHaveBeenCalled();
	});

	// Evidence that could not be read keeps the key and offers a check
	// again, without sending a second transfer.
	it("keeps the key when a settled send-back cannot be verified", async () => {
		vi.mocked(interpretSimulation)
			.mockReturnValueOnce(balance(5n))
			.mockReturnValueOnce(balance(0n))
			.mockReturnValueOnce({
				kind: "inconclusive",
				diagnostics: "rpc timeout",
			})
			.mockReturnValueOnce(balance(0n))
			.mockReturnValueOnce(balance(0n))
			.mockReturnValueOnce(balance(5n));
		vi.mocked(submitWrite).mockResolvedValue(applied);

		const outcome = await runChecks(REQUEST);
		const cleanup = outcome.cleanup;
		if (cleanup === undefined || !("failed" in cleanup) || !cleanup.retry) {
			throw new Error(`expected a retryable cleanup, got ${String(cleanup)}`);
		}
		expect(cleanup.failed).toContain(
			"temporary account's balance could not be read (rpc timeout)",
		);
		await expect(cleanup.retry()).resolves.toEqual({
			returned: 5n,
			settledThrough: 1,
		});
		expect(submitWrite).toHaveBeenCalledOnce();
	});

	// The retry exists because the key lives nowhere else: it must sign
	// with the same temporary account, not a fresh one.
	it("keeps the key for a retry after a failed send-back", async () => {
		reads(5n, 0n, 5n, 0n, 0n, 5n);
		vi.mocked(submitWrite)
			.mockResolvedValueOnce(rejected)
			.mockResolvedValueOnce(applied);

		const outcome = await runChecks(REQUEST);
		const cleanup = outcome.cleanup;
		if (cleanup === undefined || !("failed" in cleanup)) {
			throw new Error(`expected a failed cleanup, got ${String(cleanup)}`);
		}
		expect(cleanup.failed).toMatch(/not applied \(rejected\)/);
		expect(cleanup.retry).toBeDefined();

		expect(await cleanup.retry?.()).toEqual({
			returned: 5n,
			settledThrough: 1,
		});
		const [first, second] = vi.mocked(submitWrite).mock.calls;
		expect(second?.[1].signer).toBe(first?.[1].signer);
	});

	// An unreadable balance is not an empty one: "0 returned" would claim a
	// finished cleanup over units that may still be there.
	it("reports an unreadable balance as a failed, retryable cleanup", async () => {
		vi.mocked(interpretSimulation).mockReturnValue({
			kind: "inconclusive",
			diagnostics: "rpc timeout",
		});

		const outcome = await runChecks(REQUEST);

		expect(outcome.cleanup).toMatchObject({
			failed: expect.stringMatching(/could not be read \(rpc timeout\)/),
			retry: expect.any(Function),
		});
		expect(submitWrite).not.toHaveBeenCalled();
	});

	it("cleans RPC text quoted in a cleanup failure", async () => {
		const seed = Keypair.random().secret();
		vi.mocked(interpretSimulation).mockReturnValue({
			kind: "inconclusive",
			diagnostics: `rpc said ${seed}‮`,
		});

		const outcome = await runChecks(REQUEST);

		expect(outcome.cleanup).toMatchObject({
			failed:
				"the temporary account's balance could not be read (rpc said <redacted secret key> )",
			retry: expect.any(Function),
		});
	});

	it("reports a send-back error without the secret key it may quote", async () => {
		const seed = Keypair.random().secret();
		vi.mocked(interpretSimulation).mockReturnValue(balance(2n));
		vi.mocked(submitWrite).mockRejectedValue(
			new Error(`rpc echoed ${seed}\u202E`),
		);

		const outcome = await runChecks(REQUEST);

		expect(outcome.cleanup).toMatchObject({
			failed: "rpc echoed <redacted secret key> ",
		});
	});

	it("offers no retry for a negative balance", async () => {
		vi.mocked(interpretSimulation).mockReturnValue(balance(-3n));

		const outcome = await runChecks(REQUEST);

		expect(outcome.cleanup).toEqual({
			failed: "the token reports a balance of -3 for the temporary account",
		});
	});

	// Setup trouble costs the four spender-signed checks, not the run: the
	// verdicts still come back, with the reason alongside.
	it("names the second-account failure without inventing verdicts", async () => {
		vi.mocked(fundAccountInLedger).mockRejectedValue(
			new Error("friendbot is down"),
		);

		const outcome = await runChecks(REQUEST);

		expect(outcome.results).toEqual([]);
		expect(outcome.spenderSetupFailed).toBe("friendbot is down");
	});

	it("reports a setup failure without the secret key it may quote", async () => {
		const seed = Keypair.random().secret();
		vi.mocked(fundAccountInLedger).mockRejectedValue(
			new Error(`friendbot rejected ${seed}\u202E`),
		);
		const outcome = await runChecks(REQUEST);
		expect(outcome.spenderSetupFailed).toBe(
			"friendbot rejected <redacted secret key> ",
		);
		expect(outcome.cleanup).toBeUndefined();
		expect(submitWrite).not.toHaveBeenCalled();
	});
});

// What a run returns is shown on the page and copied into reports, so it
// passes the same boundary as the CLI's output: secret keys removed, and
// characters that reorder or hide text dropped, while line breaks stay.
describe("the results a run returns", () => {
	it("carry no secret key and no text-reordering characters", async () => {
		const seed = Keypair.random().secret();
		vi.mocked(runSuite).mockResolvedValue([
			{
				id: "sep41-name",
				clause: "SEP-41 §name",
				requirement: "required",
				layer: "interface",
				description: "name()",
				status: "PASS",
				expected: "a string",
				actual: `name is "evil\u202Egnp.exe\u001B[31m"`,
				evidence: {
					error: `line one ${seed}\nline two`,
					after: { holder: `unreadable (${seed})` },
				},
				durationMs: 1,
			},
		] as never);

		const outcome = await runChecks(REQUEST);
		const [result] = outcome.results;

		expect(result?.actual).toBe('name is "evil gnp.exe [31m"');
		expect(result?.evidence?.after).toEqual({
			holder: "unreadable (<redacted secret key>)",
		});
		expect(result?.evidence?.error).toBe(
			"line one <redacted secret key>\nline two",
		);
	});
});

// The page's own reads after a cleanup left a transaction open: the faucet
// claim, and the balance check before a run.
describe("the page's reads, held to a ledger", () => {
	it("reads a balance from the ledger it is held to", async () => {
		vi.mocked(simulateRead).mockResolvedValue({ latestLedger: 200 } as never);
		vi.mocked(interpretSimulation).mockReturnValue(balance(7n));
		await expect(
			tokenBalance({ ...REQUEST, minLedger: 200 }, OWNER),
		).resolves.toBe(7n);
		expect(vi.mocked(simulateRead).mock.calls[0]?.[2]).toMatchObject({
			method: "balance",
			minLedger: 200,
		});
	});

	it("gives no balance an RPC behind that ledger reports", async () => {
		vi.mocked(simulateRead).mockResolvedValue({ latestLedger: 199 } as never);
		vi.mocked(interpretSimulation).mockReturnValue(balance(7n));
		await expect(
			tokenBalance({ ...REQUEST, minLedger: 200 }, OWNER),
		).resolves.toBeUndefined();
	});

	it("claims at the ledger it is held to, and says where the claim landed", async () => {
		vi.mocked(submitWrite).mockResolvedValue({
			kind: "applied",
			txHash: "h",
			ledger: 321,
		});
		await expect(
			claimDemoTokens(
				{ ...REQUEST, contractId: DEMO_CONTRACT, minLedger: 200 },
				OWNER,
				{} as never,
			),
		).resolves.toEqual({ landed: 321 });
		expect(vi.mocked(submitWrite).mock.calls[0]?.[1]).toMatchObject({
			method: "faucet",
			minLedger: 200,
		});
	});

	// A claim that was sent and not confirmed may still land: the page gets
	// it back to look up, and one that failed on the ledger says where.
	it.each([
		[
			"was sent and not confirmed",
			{ kind: "timeout", txHash: "cd".repeat(32), window: WINDOW },
			{ unresolved: { txHash: "cd".repeat(32), window: WINDOW } },
		],
		[
			"was not confirmed, past a ledger closed after its deadline",
			{
				kind: "timeout",
				txHash: "cd".repeat(32),
				window: WINDOW,
				closedAfterDeadline: 200,
			},
			{
				unresolved: {
					txHash: "cd".repeat(32),
					window: WINDOW,
					closedAfterDeadline: 200,
				},
			},
		],
		[
			"failed on the ledger",
			{ ...rejected, ledger: 322 },
			{ failed: "tx_failed", ledger: 322 },
		],
	] as const)("reports a claim that %s", async (_case, sent, claim) => {
		vi.mocked(submitWrite).mockResolvedValue(sent as never);
		await expect(
			claimDemoTokens(
				{ ...REQUEST, contractId: DEMO_CONTRACT },
				OWNER,
				{} as never,
			),
		).resolves.toEqual(claim);
	});

	it.each([
		[
			"landed",
			{ status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: 205 },
			{ landed: 205 },
		],
		[
			"can no longer land, with no history to say whether it did",
			notFound(WINDOW.validUntil + 5),
			{
				unresolved: {
					txHash: "cd".repeat(32),
					window: WINDOW,
					// The walk began, though the history did not reach back.
					progress: { txHash: "cd".repeat(32), from: 121, next: 121 },
					closedAfterDeadline: 200,
				},
			},
		],
	])("looks a claim up again: one that %s", async (_case, seen, claim) => {
		vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue(
			seen as rpc.Api.GetTransactionResponse,
		);
		vi.mocked(rpc.Server.prototype.getLedgers).mockImplementation(
			history([], 125),
		);
		await expect(
			transactionStatus(REQUEST, { txHash: "cd".repeat(32), window: WINDOW }),
		).resolves.toEqual(claim);
	});
});
