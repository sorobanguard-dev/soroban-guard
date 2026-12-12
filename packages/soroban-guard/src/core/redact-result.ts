/**
 * A check result with every text field passed through `redact`.
 *
 * Reports quote contract and RPC text in more places than the error: the
 * before and after maps can hold an error too ("unreadable (…)"), so they
 * pass the same redaction as `actual`, `expected` and `evidence.error`.
 */
import type { CheckResult } from "./types.ts";

type State = Readonly<Record<string, string>>;

function redactState(
	state: State | undefined,
	redact: (text: string) => string,
): State | undefined {
	return state === undefined
		? undefined
		: Object.fromEntries(
				Object.entries(state).map(([key, value]) => [key, redact(value)]),
			);
}

export function redactCheckResult(
	result: CheckResult,
	redact: (text: string) => string,
): CheckResult {
	const evidence: Record<string, unknown> = { ...result.evidence };
	for (const key of ["before", "after", "confirmAfter"] as const) {
		const state = result.evidence[key];
		if (state !== undefined) evidence[key] = redactState(state, redact);
	}
	const { error } = result.evidence;
	if (error !== undefined) evidence.error = redact(error);
	return {
		...result,
		actual: redact(result.actual),
		expected: redact(result.expected),
		evidence: evidence as CheckResult["evidence"],
	};
}
