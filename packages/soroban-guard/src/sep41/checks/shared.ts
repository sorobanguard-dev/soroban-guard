/**
 * Machinery every SEP-41 check needs, whether it reads or writes: check
 * identity, the spec short-circuit, the chain call, and standing
 * classification.
 */
import { type Account, Asset, rpc, type xdr } from "@stellar/stellar-sdk";
import {
	type InvokeResult,
	interpretSimulation,
	type SubmitResult,
	simulateRead,
	staleAnswer,
} from "../../core/invoke.ts";
import type { CheckResult } from "../../core/types.ts";
import type { Sep41Context } from "../context.ts";

/** The identity fields a check declares once and stamps onto every result. */
export type CheckMeta = Pick<
	CheckResult,
	"id" | "clause" | "layer" | "requirement"
>;

/**
 * Whether the contract declares this member. A WASM contract's spec is
 * authoritative, so a missing member is answered without spending a
 * simulation. `null` means the spec is undeterminable (a SAC has none) —
 * proceed and judge the call on its own terms.
 */
export function isDeclared(ctx: Sep41Context, method: string): boolean {
	return ctx.specFunctions === null || ctx.specFunctions.includes(method);
}

/**
 * Absence is an interface verdict, not a behavior one — so this reports
 * under the interface layer whatever layer the check itself belongs to.
 */
export function notImplemented(
	meta: CheckMeta,
	method: string,
	durationMs: number,
): CheckResult {
	return {
		...meta,
		layer: "interface",
		status: "NOT_IMPLEMENTED",
		expected: `${method}() is implemented`,
		actual: `contract spec declares no '${method}'`,
		evidence: {},
		durationMs,
	};
}

/**
 * The two verdicts every check builds by hand, bound once to the check's
 * identity so call sites state only what differs: the sentence and the
 * clock.
 *
 * Six checks carried byte-identical copies of these before this existed.
 * They are structural, not domain logic — they encode the *shape* of a
 * verdict, which is one fact about the system, so divergence between
 * copies would be a bug rather than an evolution.
 *
 * `failed` takes evidence rather than a bare error string: a FAIL is the
 * finding the tool exists to produce, and a reader needs the txHash to
 * chase it.
 */
export function verdictHelpers(meta: CheckMeta, expected: string) {
	return {
		/**
		 * No verdict was reached.
		 *
		 * An absent `error` yields `{}` rather than `{ error: undefined }`.
		 * The text report renders the same either way (it guards on
		 * `!== undefined`), so this is about the evidence object itself:
		 * JSON output and equality checks distinguish an absent key from a
		 * present undefined one, and "we recorded no error" is the honest
		 * shape. No test pins this — it is a representation choice, not
		 * behavior.
		 */
		unverifiable(
			actual: string,
			durationMs: number,
			/**
			 * A diagnostic string, or the whole evidence bag when there is
			 * more to record than one.
			 *
			 * The string form is what most call sites want and stays the
			 * default. But a submission that reached the ledger and failed
			 * there carries a transaction hash, which a string alone would
			 * drop: a reader told the write "failed on-chain" would have
			 * nothing to look it up by. One wider signature keeps it at
			 * every site, rather than each hand-rolling a literal.
			 */
			evidence?: string | CheckResult["evidence"],
		): CheckResult {
			return {
				...meta,
				status: "UNVERIFIABLE",
				expected,
				actual,
				evidence:
					evidence === undefined
						? {}
						: typeof evidence === "string"
							? { error: evidence }
							: evidence,
				durationMs,
			};
		},
		/**
		 * The contract is non-conformant. Evidence is a full bag, not a bare
		 * error string, because a FAIL is the finding the tool exists to
		 * produce and a reader needs the txHash to chase it.
		 */
		failed(
			actual: string,
			durationMs: number,
			evidence: CheckResult["evidence"] = {},
		): CheckResult {
			return {
				...meta,
				status: "FAIL",
				expected,
				actual,
				evidence,
				durationMs,
			};
		},
	};
}

/**
 * Simulate one read and decode the outcome. Every check reaches the chain
 * through here; `ledger` is the node's latest at observation time, which is
 * evidence for reads since they apply nothing.
 *
 * The answer must describe state from the latest ledger a transaction of
 * this run settled in, or later (`soundness.settledThrough`), and from
 * `minLedger` when the check needs a later one still, such as a ledger past
 * a deadline it waited for. One from an RPC backend that has not reached
 * that ledger describes earlier state, so after waiting for the RPC to
 * catch up it is no answer (`inconclusive`): a balance read from before a
 * transfer would otherwise report the transfer as moving nothing.
 *
 * `source` is the transaction's source account, the run's own by default;
 * a call that is a write simulated read-only takes the account that would
 * send it, since authorization is recorded relative to the source.
 */
export async function callRead(
	ctx: Sep41Context,
	method: string,
	args: readonly xdr.ScVal[],
	minLedger?: number,
	source: Account = ctx.source,
): Promise<{
	readonly outcome: InvokeResult;
	readonly ledger: number;
	/**
	 * True when the answer came from an archived entry that needs
	 * restoration. Reads may use such an answer — it is what the contract
	 * returned — but it is last-known state, not current state, so anything
	 * comparing two observations must not use it as a baseline.
	 */
	readonly fromArchive: boolean;
	/** Why the answer could not stand for current state, when it was stale. */
	readonly stale: string | undefined;
}> {
	const floor = Math.max(minLedger ?? 0, ctx.soundness.settledThrough ?? 0);
	const needed = floor > 0 ? floor : undefined;
	const sim = await simulateRead(
		ctx.server,
		source,
		{
			contractId: ctx.contractId,
			method,
			args,
			...(needed === undefined ? {} : { minLedger: needed }),
		},
		ctx.networkPassphrase,
	);
	const stale = staleAnswer(sim.latestLedger, needed);
	return {
		outcome:
			stale === undefined
				? interpretSimulation(sim)
				: { kind: "inconclusive", diagnostics: stale },
		ledger: sim.latestLedger,
		fromArchive: stale === undefined && rpc.Api.isSimulationRestore(sim),
		stale,
	};
}

/**
 * What to report when a write reached the ledger and failed there.
 *
 * Not a refusal by the contract: the transaction may have run out of fee,
 * lost a sequence race, or had its footprint expire before inclusion —
 * none of which reached the contract's logic. The response does not say
 * which, so no verdict is available and every write check downgrades to
 * UNVERIFIABLE rather than accusing a contract that was never asked.
 *
 * One sentence shared by six branches, for the same reason
 * `classifyStanding` returns a code: the wording is the finding, and six
 * copies of it drift.
 */
export const SETTLED_FAILURE_ACTUAL =
	"the write reached the ledger and failed there rather than being refused by the contract; the cause is not recoverable from the response";

/**
 * Evidence for a refusal. A refusal has no transaction hash, so the ledger
 * the simulation saw it at is what places it in time; it is recorded when
 * the RPC reported one.
 */
export function refusalEvidence(
	diagnostics: string,
	simulationLedger?: number,
): CheckResult["evidence"] {
	return simulationLedger === undefined
		? { error: diagnostics }
		: { error: diagnostics, ledger: simulationLedger };
}

/** The receipt of a setup approval that landed. */
export interface SetupReceipt {
	readonly txHash: string;
	readonly ledger: number;
}

/**
 * A result reached after a setup approval landed, with that approval's
 * receipt in `setupTxHash` and `setupLedger`. The result's own `txHash`
 * and `ledger` keep describing the measured operation.
 */
export function withSetupReceipt(
	result: CheckResult,
	receipt: SetupReceipt | undefined,
): CheckResult {
	if (receipt === undefined || result.evidence.setupTxHash !== undefined) {
		return result;
	}
	return {
		...result,
		evidence: {
			...result.evidence,
			setupTxHash: receipt.txHash,
			setupLedger: receipt.ledger,
		},
	};
}

/**
 * Evidence for a setup step that did not produce something to assert on.
 *
 * A timeout that named its hash keeps it — the attempt may yet apply and a
 * reader has to look it up. A settled rejection keeps its diagnostics plus
 * whatever hash and ledger it has. Anything with neither yields
 * undefined, and the caller reports no evidence rather than an empty one.
 * One function for the three `_from` setups, so none of them can drop a
 * hash the others keep.
 */
export function setupEvidence(
	result: SubmitResult,
): CheckResult["evidence"] | undefined {
	if (result.kind === "applied") {
		throw new Error("setupEvidence needs a non-applied submission");
	}
	if (result.kind === "timeout") {
		return result.txHash === "" ? undefined : { txHash: result.txHash };
	}
	if (result.kind === "restore") {
		return { error: result.diagnostics };
	}
	// Explicit, not fallthrough: a future SubmitResult kind must fail loudly
	// here rather than inherit rejected-shaped evidence, the same guarantee
	// refusal.ts makes for verdicts.
	if (result.kind !== "rejected") {
		throw new Error(
			`unhandled submission kind: ${(result as { kind: string }).kind}`,
		);
	}
	const ledger = result.ledger ?? result.simulationLedger;
	return {
		error: result.diagnostics,
		...(result.txHash === undefined ? {} : { txHash: result.txHash }),
		// A refusal thrown at simulation never became a transaction, so its
		// ledger is the simulation's observation ledger. Recording it places
		// the refusal in time.
		...(ledger === undefined ? {} : { ledger }),
	};
}

export type StandingProblem = "no-trustline" | "not-authorized";

/**
 * Whether a read trapped because the address has no account on the network.
 *
 * The Stellar Asset Contract answers `balance()` for such an address with
 * `Error(Contract, #6)` and the reason "account entry is missing", rather
 * than 0. The missing account is the run's setup, not the contract's
 * answer, so a read reports no reading instead of a defect. Matched on the
 * host's wording with the same fail-safe as `classifyStanding`: a match
 * only ever turns an accusation into "unknown". Reads only: write refusals
 * keep their own classification.
 */
export function isMissingAccount(refusal: {
	readonly reason?: string | undefined;
}): boolean {
	return /account entry is missing/i.test(refusal.reason ?? "");
}

/**
 * Why a call may have had no standing to succeed — or null when the outcome
 * is the contract's own behavior.
 *
 * A Stellar Asset Contract enforces the asset's rules alongside the token
 * interface: balances live in trustlines, and an `AUTH_REQUIRED` asset needs
 * the issuer's authorization. A call tripping either never had standing, so
 * treating it as a defect accuses a conformant token.
 *
 * Matched on the refusal's `reason`, the message its own error event
 * carried, never on the whole trace, where a log can say anything. Text
 * matching is what this codebase otherwise avoids, and it is deliberate
 * here: nothing else knows the reason, and it fails safe — an unmatched
 * reason falls through to the verdict we would have reported anyway, and a
 * match only ever downgrades an accusation to "unknown". The patterns are
 * the SAC host's own wording rather than a bare "not authorized", which
 * appears in custom-token panics where the refusal *is* the verdict.
 *
 * Returns a code, not a sentence: reads and writes phrase the same finding
 * differently, and two copies of these patterns would drift.
 */
export function classifyStanding(refusal: {
	readonly reason?: string | undefined;
}): StandingProblem | null {
	const reason = refusal.reason ?? "";
	if (/trustline entry is missing/i.test(reason)) {
		return "no-trustline";
	}
	if (/balance is deauthorized|trustline is deauthorized/i.test(reason)) {
		return "not-authorized";
	}
	return null;
}

/**
 * Whether a refusal is the Stellar Asset Contract declining an operation it
 * never offers for the native asset.
 *
 * The SAC gates `burn` and `burn_from` on `check_non_native`, which matches
 * `AssetInfo::Native` and returns `OperationNotSupportedError` with this
 * exact wording. XLM therefore cannot be burned through the token
 * interface — a deliberate policy gate, not a consequence of having no
 * issuer, since `burn` is `spend_balance` plus an event and never touches
 * one.
 *
 * This does **not** change the verdict. SEP-41 declares `burn`
 * unconditionally, with no exemption in its text, so a contract refusing it
 * fails the clause as written and downgrading that would hide a real
 * deviation — one the spec arguably owns, since it also asserts "the
 * Stellar Asset contract would implement the interface", which is false
 * here. What it changes is the sentence: a reader pointing the tool at the
 * ecosystem's canonical asset deserves to know the refusal is a known
 * property rather than a defect they can act on.
 *
 * Matched on the host's wording, like `classifyStanding` and with the same
 * caveat: a custom token emitting this phrase would be described the same
 * way. It fails safe — the verdict is unchanged either way.
 */
export function isNativeAssetRefusal(refusal: {
	readonly reason?: string | undefined;
}): boolean {
	return /operation invalid on native asset/i.test(refusal.reason ?? "");
}

/**
 * A decoded contract return, rendered for a report line.
 *
 * `String()` alone is not enough: scValToNative turns a Soroban map into a
 * plain object, which stringifies to "[object Object]" — no evidence at all
 * for the one verdict that has to justify itself. Objects are shown by
 * shape and bigints keep their `n`, so a reader can tell 1 from 1n. Never
 * throws: a value that resists rendering still has to produce a report.
 */
export function describeValue(value: unknown): string {
	if (value === null) {
		return "void";
	}
	if (typeof value === "bigint") {
		return `${value}n`;
	}
	if (typeof value === "string") {
		return JSON.stringify(value);
	}
	if (typeof value === "object") {
		try {
			return JSON.stringify(value, (_key, inner) =>
				typeof inner === "bigint" ? `${inner}n` : inner,
			);
		} catch {
			return Object.prototype.toString.call(value);
		}
	}
	try {
		return String(value);
	} catch {
		return typeof value;
	}
}

/**
 * The balance a Stellar Asset Contract reports for the asset's own issuer.
 *
 * A sentinel, not a holding: per the SAC documentation, "transfers to the
 * issuer account will burn the token, while transfers from the issuer
 * account will mint", so the issuer is not a holder in either direction and
 * no delta measured against it means what it appears to. Detected by value
 * because a custom WASM token has no issuer to ask about, and a real balance
 * this size is unreachable — 922 billion units of a 7-decimal asset.
 */
export const ISSUER_SENTINEL_BALANCE = 2n ** 63n - 1n;

/**
 * Whether the contract under test is the asset transaction fees are paid
 * in — the native XLM Stellar Asset Contract — derived from its address
 * rather than asserted.
 *
 * Soroban fees are always paid in XLM by the transaction's source account,
 * so a balance measured in XLM on the signer also moves by the fee. Any
 * other asset is untouched by it, and a shortfall there is the contract's
 * own doing. Derived per network with `Asset.native().contractId` (which
 * is how `CDLZ…` on testnet and `CAS3…` on mainnet both resolve) instead
 * of a table nobody would keep current.
 */
export function isFeeAssetContract(
	contractId: string,
	networkPassphrase: string,
): boolean {
	return Asset.native().contractId(networkPassphrase) === contractId;
}
