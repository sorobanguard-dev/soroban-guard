/**
 * Reading a quantity the way a write check needs it.
 *
 * Every state-changing check observes a number before and after, so each
 * needs the same three-way answer: the contract is wrong, we have no answer,
 * or here is the value. Collapsing the first two — the obvious shortcut —
 * is what makes a check report UNVERIFIABLE in the same run where the
 * matching read check FAILs, one contract with two answers.
 */
import { errorText } from "../../core/error-text.ts";
import { addressArg } from "../../core/invoke.ts";
import type { Sep41Context } from "../context.ts";
import {
	callRead,
	classifyStanding,
	describeValue,
	isDeclared,
	isMissingAccount,
} from "./shared.ts";

export type QuantityRead =
	| { readonly kind: "value"; readonly amount: bigint; readonly ledger: number }
	| { readonly kind: "defect"; readonly detail: string; readonly error: string }
	| { readonly kind: "no-answer"; readonly detail: string };

/**
 * A read that may throw, settled into a value: one failed request becomes
 * the no-answer it is, so a sibling read's defect or value is not discarded
 * by an unrelated timeout. `error` keeps the thrown text for the evidence.
 */
export interface SettledRead {
	readonly read: QuantityRead;
	readonly error?: string;
}

export async function settleRead(
	read: Promise<QuantityRead>,
): Promise<SettledRead> {
	try {
		return { read: await read };
	} catch (error) {
		return {
			read: { kind: "no-answer", detail: errorText(error) },
			error: errorText(error),
		};
	}
}

/** The thrown errors among settled reads, as one evidence string. */
export function readErrors(reads: readonly SettledRead[]): string | undefined {
	const errors = reads.flatMap((settled) =>
		settled.error === undefined ? [] : [settled.error],
	);
	return errors.length === 0 ? undefined : errors.join("; ");
}

/**
 * `method` names the SEP-41 getter so diagnostics say which one misbehaved,
 * and `noun` names what it returns for the operator-facing message.
 * `minLedger` is a ledger the read must reach beyond the run's own (see
 * `callRead`).
 */
async function readQuantity(
	ctx: Sep41Context,
	method: "balance" | "allowance",
	noun: string,
	addresses: readonly string[],
	minLedger: number | undefined,
): Promise<QuantityRead> {
	const { outcome, ledger, fromArchive, stale } = await callRead(
		ctx,
		method,
		addresses.map(addressArg),
		minLedger,
	);
	// State from before the ledger the read had to reach is state that
	// ledger's transactions may have changed: neither a baseline nor an
	// after-state.
	if (stale !== undefined) {
		return {
			kind: "no-answer",
			detail: `the ${noun} could not be read at a current ledger: ${stale}`,
		};
	}
	// A restored answer is last-known state, and the write will bring the
	// entry current — so an archived baseline would be differenced against a
	// fresh after-read and the gap blamed on the contract.
	if (fromArchive) {
		return {
			kind: "no-answer",
			detail: `the ${noun} came from an archived entry, not current state`,
		};
	}
	if (outcome.kind === "undecodable") {
		return outcome.type === "scvI128"
			? {
					kind: "no-answer",
					detail: `${method}() returned an i128 that could not be decoded: ${outcome.diagnostics}`,
				}
			: {
					kind: "defect",
					detail: `${method}() returned ${outcome.type}, expected an i128`,
					error: outcome.diagnostics,
				};
	}
	if (outcome.kind === "ok") {
		// Same rule as the read checks: a u64 or i64 decodes to a bigint just
		// like an i128 does, so the ScVal type is checked before the value is
		// trusted as a premise or after-state. Void keeps its message below.
		if (outcome.type !== "scvI128" && outcome.type !== "scvVoid") {
			return {
				kind: "defect",
				detail: `${method}() returned ${outcome.type}, expected an i128`,
				error: "",
			};
		}
		if (typeof outcome.value !== "bigint") {
			return {
				kind: "defect",
				detail: `${method}() returned ${describeValue(outcome.value)}, expected an i128`,
				error: "",
			};
		}
		// SEP-41 quantities are non-negative, and the read checks FAIL a
		// negative one — both phases of a write must match that verdict.
		//
		// Only the first one, though. Once the accounting has gone negative
		// it stays negative, and every check after this reads the same
		// wound while establishing its own premise. Repeating the FAIL
		// would report one missing bounds check as nine findings and bury
		// the one that matters, so the rest say they cannot measure
		// anything instead — which is the truth, and is what UNVERIFIABLE
		// is for.
		if (outcome.value < 0n) {
			const detail = `${method}() returned ${outcome.value}, which is negative`;
			if (ctx.soundness.firstNegative === undefined) {
				ctx.soundness.firstNegative = detail;
				return { kind: "defect", detail, error: "" };
			}
			// Naming the earlier reading only when it differs from this one:
			// a holder read twice reports the same number both times, and
			// "-1 ... (-1)" reads as a bug in the report rather than as the
			// attribution it is meant to be.
			const earlier =
				ctx.soundness.firstNegative === detail
					? ""
					: ` (first seen as ${ctx.soundness.firstNegative})`;
			return {
				kind: "no-answer",
				detail: `${detail}; this contract's accounting already went negative earlier in the run${earlier}, so nothing measured against it can be trusted`,
			};
		}
		return { kind: "value", amount: outcome.value, ledger };
	}
	if (outcome.kind === "trapped") {
		if (isMissingAccount(outcome)) {
			return {
				kind: "no-answer",
				detail: `an account this ${noun} read needs does not exist on the network (${method}() reports "account entry is missing"); fund it before the run`,
			};
		}
		return classifyStanding(outcome) === null
			? {
					kind: "defect",
					detail: `${method}() trapped`,
					error: outcome.diagnostics,
				}
			: { kind: "no-answer", detail: `a ${noun} could not be read` };
	}
	return { kind: "no-answer", detail: `a ${noun} could not be read` };
}

export function readBalance(
	ctx: Sep41Context,
	address: string,
	minLedger?: number,
): Promise<QuantityRead> {
	// Guarded here rather than in readQuantity: a caller that needs a getter
	// the spec does not declare gets no answer to act on, instead of a blind
	// call whose trap would be blamed on the member under test.
	if (!isDeclared(ctx, "balance")) {
		return Promise.resolve({
			kind: "no-answer",
			detail:
				"the contract spec declares no balance(), so this premise cannot be read",
		});
	}
	return readQuantity(ctx, "balance", "balance", [address], minLedger);
}

export function readAllowance(
	ctx: Sep41Context,
	owner: string,
	spender: string,
	minLedger?: number,
): Promise<QuantityRead> {
	if (!isDeclared(ctx, "allowance")) {
		return Promise.resolve({
			kind: "no-answer",
			detail:
				"the contract spec declares no allowance(), so this premise cannot be read",
		});
	}
	return readQuantity(
		ctx,
		"allowance",
		"allowance",
		[owner, spender],
		minLedger,
	);
}

/**
 * Several baseline reads at once: either every value, or the first problem
 * to report instead.
 *
 * A defect (a negative or wrongly typed quantity, a trap that is not asset
 * standing) outranks a missing answer, whichever read it came from, so one
 * unreadable getter cannot hide a contract defect in another. Callers get
 * values only in the `values` case, so no branch after this has to
 * re-check what was already decided.
 */
export type BaselineSet =
	| {
			readonly kind: "values";
			readonly values: Readonly<
				Record<string, Extract<QuantityRead, { kind: "value" }>>
			>;
	  }
	| { readonly kind: "defect"; readonly detail: string; readonly error: string }
	| {
			readonly kind: "missing";
			/** The first unreadable label's own diagnostic. */
			readonly detail: string;
			/** Every label that could not be read. */
			readonly labels: readonly string[];
	  };

export function baselines(
	reads: Readonly<Record<string, QuantityRead>>,
): BaselineSet {
	const entries = Object.entries(reads);
	for (const [, read] of entries) {
		if (read.kind === "defect") {
			return { kind: "defect", detail: read.detail, error: read.error };
		}
	}
	const missing = entries.filter(
		(entry): entry is [string, Exclude<QuantityRead, { kind: "value" }>] =>
			entry[1].kind !== "value",
	);
	if (missing.length > 0) {
		const first = missing[0];
		if (first !== undefined) {
			return {
				kind: "missing",
				detail: first[1].detail,
				labels: missing.map(([label]) => label),
			};
		}
	}
	const values: Record<string, Extract<QuantityRead, { kind: "value" }>> = {};
	for (const [label, read] of entries) {
		if (read.kind !== "value") {
			throw new Error(`baselines: ${label} was neither a value nor reported`);
		}
		values[label] = read;
	}
	return { kind: "values", values };
}

/**
 * One value from a `baselines` answer, by the label it was read under.
 *
 * Throws only when the caller asks for a label it did not pass, which is a
 * programming error rather than a contract outcome.
 */
export function valueFrom(
	set: Extract<BaselineSet, { kind: "values" }>,
	label: string,
): Extract<QuantityRead, { kind: "value" }> {
	const read = set.values[label];
	if (read === undefined) {
		throw new Error(`baselines: no read for ${label}`);
	}
	return read;
}
