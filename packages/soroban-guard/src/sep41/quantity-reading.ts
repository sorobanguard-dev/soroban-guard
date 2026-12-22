/**
 * Classify one read of a SEP-41 quantity (`balance` or `allowance`).
 *
 * Write checks use this to compare observations across a transaction, and
 * the browser uses the same rules before choosing a run mode or deciding a
 * cleanup is complete. Both must agree on what counts as current state and
 * as an i128 value: a u64 zero or an archived answer is not a quantity the
 * suite would accept.
 *
 * Pure and dependency-free apart from the `InvokeResult` shape, so the
 * browser bundle can import it directly.
 */
import type { InvokeResult } from "../core/invoke.ts";

export type QuantityReading =
	| { readonly kind: "value"; readonly amount: bigint; readonly ledger: number }
	| { readonly kind: "defect"; readonly detail: string; readonly error: string }
	| { readonly kind: "no-answer"; readonly detail: string };

export interface QuantityObservation {
	readonly outcome: InvokeResult;
	readonly ledger: number;
	readonly fromArchive: boolean;
	readonly stale: string | undefined;
}

export function classifyQuantityReading(
	method: "balance" | "allowance",
	noun: string,
	observation: QuantityObservation,
): QuantityReading {
	const { outcome, ledger, fromArchive, stale } = observation;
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
		// A u64 or i64 decodes to a bigint just like an i128 does, so the
		// ScVal type is checked before the value is trusted as a premise or
		// after-state. Void keeps its value-shape message below.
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
		return { kind: "value", amount: outcome.value, ledger };
	}
	if (outcome.kind === "trapped") {
		if (isMissingAccount(outcome)) {
			return {
				kind: "no-answer",
				detail: `an account this ${noun} read needs does not exist on the network (${method}() reports "account entry is missing"); fund it before the run`,
			};
		}
		return {
			kind: "no-answer",
			detail: `the ${noun} could not be read (${outcome.diagnostics})`,
		};
	}
	if (outcome.kind === "inconclusive") {
		return {
			kind: "no-answer",
			detail: `the ${noun} could not be read (${outcome.diagnostics})`,
		};
	}
	return { kind: "no-answer", detail: `the ${noun} could not be read` };
}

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
 *
 * Defined here, beside the classifier that uses it, because the browser
 * reads balances with the same rules; `checks/shared.ts` re-exports it for
 * the read checks.
 */
export function isMissingAccount(refusal: {
	readonly reason?: string | undefined;
}): boolean {
	return /account entry is missing/i.test(refusal.reason ?? "");
}

/** How to print a decoded ScVal value in a diagnostic. */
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
