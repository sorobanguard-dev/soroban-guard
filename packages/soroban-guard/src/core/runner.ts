import { errorText } from "./error-text.ts";
import type { CheckResult, Suite } from "./types.ts";

type CheckCount = { readonly completed: number; readonly total: number };

export type CheckProgress = CheckCount &
	(
		| { readonly kind: "started"; readonly id: string }
		| { readonly kind: "finished"; readonly result: CheckResult }
	);

/**
 * The text recorded for a thrown value. A plain `Error` gives its message.
 * Any other class keeps its name (`TypeError: …`, `RangeError: …`), so the
 * report says what kind of failure stopped the check. A bug in a check and
 * Node's `fetch failed` both arrive as `TypeError`, so the name narrows the
 * cause rather than settling it.
 */
function describeThrown(error: unknown): string {
	const message = errorText(error);
	let name: unknown;
	try {
		name = error instanceof Error ? error.name : undefined;
	} catch {
		name = undefined;
	}
	return typeof name === "string" && name !== "Error"
		? `${name}: ${message}`
		: message;
}

/**
 * Run every check in the suite, in order, collecting results. Sequential by
 * design, not `Promise.all`: checks share the source account and testnet
 * rate limits, so parallel runs would cause tx_bad_seq and throttling.
 *
 * A check that throws has suffered a harness failure (RPC down, malformed address) —
 * that is not a verdict about the contract, so it is recorded as SKIPPED
 * with the error preserved, and the run continues. One bad check never
 * aborts the suite.
 *
 * The observer receives a finished event for every recorded verdict.
 */
export async function runSuite<Ctx>(
	suite: Suite<Ctx>,
	ctx: Ctx,
	onProgress?: (event: CheckProgress) => void,
): Promise<CheckResult[]> {
	const results: CheckResult[] = [];
	const total = suite.checks.length;
	for (const check of suite.checks) {
		onProgress?.({
			kind: "started",
			id: check.id,
			completed: results.length,
			total,
		});
		const started = Date.now();
		let result: CheckResult;
		try {
			result = await check.run(ctx);
		} catch (error) {
			result = {
				id: check.id,
				clause: check.clause,
				layer: check.layer,
				requirement: check.requirement,
				status: "SKIPPED",
				expected: check.description,
				actual: "check did not complete",
				evidence: { error: describeThrown(error) },
				durationMs: Date.now() - started,
			};
		}
		results.push(result);
		onProgress?.({
			kind: "finished",
			result,
			completed: results.length,
			total,
		});
	}
	return results;
}
