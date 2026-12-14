/**
 * A check result with every text field passed through `redact`.
 *
 * Reports quote contract and RPC text in more places than the error: the
 * before and after maps can hold an error too ("unreadable (…)"), their
 * keys can carry a label from the contract, and an observed event carries
 * arbitrary nested values. All of them pass the same redaction as
 * `actual`, `expected` and `evidence.error`.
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
				Object.entries(state).map(([key, value]) => [
					redact(key),
					redact(value),
				]),
			);
}

/** Every string in a JSON-shaped value, including object keys. */
function redactDeep(value: unknown, redact: (text: string) => string): unknown {
	if (typeof value === "string") {
		return redact(value);
	}
	if (Array.isArray(value)) {
		return value.map((item) => redactDeep(item, redact));
	}
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				redact(key),
				redactDeep(item, redact),
			]),
		);
	}
	return value;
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
	const { error, events } = result.evidence;
	if (error !== undefined) evidence.error = redact(error);
	if (events !== undefined) {
		evidence.events = events.map((event) => ({
			topics: event.topics.map((topic) => redactDeep(topic, redact)),
			data: redactDeep(event.data, redact),
		}));
	}
	return {
		...result,
		actual: redact(result.actual),
		expected: redact(result.expected),
		evidence: evidence as CheckResult["evidence"],
	};
}
