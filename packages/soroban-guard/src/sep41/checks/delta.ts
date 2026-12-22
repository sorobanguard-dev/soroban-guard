/** Compare the balance or allowance changes observed for a write. */
import type { SubmitResult } from "../../core/invoke.ts";
import type { CheckResult } from "../../core/types.ts";
import type { QuantityRead } from "./quantity.ts";
import type { CheckMeta } from "./shared.ts";

/** One observed quantity, labelled by role for the report. */
export interface Observation {
	readonly label: string;
	readonly before: bigint;
	readonly after: bigint;
}

export interface Expectation {
	readonly label: string;
	readonly delta: bigint;
}

/** Use decimal strings for quantities. Omit `after` when the post-state is unavailable. */
export function writeEvidence(
	submitted: Extract<SubmitResult, { kind: "applied" }>,
	before: Readonly<Record<string, bigint>>,
	after?: Readonly<Record<string, bigint>>,
) {
	return {
		before: Object.fromEntries(
			Object.entries(before).map(([key, value]) => [key, value.toString()]),
		),
		...(after === undefined
			? {}
			: {
					after: Object.fromEntries(
						Object.entries(after).map(([key, value]) => [
							key,
							value.toString(),
						]),
					),
				}),
		txHash: submitted.txHash,
		ledger: submitted.ledger,
	};
}

/**
 * The comparable part of a set of after-reads, and what could not be read.
 *
 * A defect is the caller's to report before this; here values become
 * observations and every other answer is named with its own diagnostic, so
 * a timeout is not flattened into a generic "unreadable". `assertDeltas`
 * then judges the values first: one proven mismatch is a FAIL even when
 * another observation is missing.
 */
export function partialObservations(
	pairs: readonly {
		readonly label: string;
		readonly before: bigint;
		readonly after: QuantityRead;
	}[],
): {
	readonly observations: Observation[];
	readonly after: Readonly<Record<string, bigint>> | undefined;
	readonly missing: string | undefined;
} {
	const observations: Observation[] = [];
	const after: Record<string, bigint> = {};
	const missing: string[] = [];
	for (const { label, before, after: read } of pairs) {
		if (read.kind === "value") {
			observations.push({ label, before, after: read.amount });
			after[label] = read.amount;
		} else {
			missing.push(`${label}: ${read.detail}`);
		}
	}
	return {
		observations,
		after: Object.keys(after).length === 0 ? undefined : after,
		missing:
			missing.length === 0
				? undefined
				: `after-state unreadable for ${missing.join("; ")}`,
	};
}

/** An observed mismatch takes precedence over an unavailable observation. */
export function assertDeltas(
	meta: CheckMeta,
	expected: string,
	observations: readonly Observation[],
	expectations: readonly Expectation[],
	evidence: CheckResult["evidence"],
	durationMs: number,
	missingEvidence?: string,
): CheckResult {
	if (expectations.length === 0) {
		throw new RangeError("assertDeltas needs at least one expectation");
	}
	const mismatches: string[] = [];
	const moved: string[] = [];
	const missing: string[] = [];
	for (const expectation of expectations) {
		const observation = observations.find(
			(candidate) => candidate.label === expectation.label,
		);
		if (observation === undefined) {
			(missingEvidence === undefined ? mismatches : missing).push(
				`${expectation.label} was not observed`,
			);
			continue;
		}
		const delta = observation.after - observation.before;
		const rendered = `${observation.label} ${delta > 0n ? "+" : ""}${delta}`;
		if (delta === expectation.delta) {
			moved.push(rendered);
		} else {
			mismatches.push(
				`${rendered}, expected ${expectation.delta > 0n ? "+" : ""}${expectation.delta}`,
			);
		}
	}
	if (mismatches.length > 0) {
		return {
			...meta,
			status: "FAIL",
			expected,
			actual: mismatches.join("; "),
			evidence,
			durationMs,
		};
	}
	if (missing.length > 0) {
		return {
			...meta,
			status: "UNVERIFIABLE",
			expected,
			actual: `${missing.join("; ")} (${missingEvidence})`,
			evidence,
			durationMs,
		};
	}
	return {
		...meta,
		status: "PASS",
		expected,
		actual: moved.join(", "),
		evidence,
		durationMs,
	};
}
