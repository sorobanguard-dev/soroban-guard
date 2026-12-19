import { describe, expect, it } from "vitest";
import { redactCheckResult } from "../../../src/core/redact-result.ts";
import type { CheckResult } from "../../../src/core/types.ts";

/**
 * Every text field of a result reaches the report, so every one passes the
 * redaction, including the before and after maps, where a check can quote
 * an error ("unreadable (…)").
 */
const redact = (text: string) => text.replaceAll("SECRET", "<redacted>");

const result = {
	id: "sep41-transfer-negative-amount",
	clause: "SEP-41 §transfer",
	requirement: "required",
	layer: "behavior",
	description: "x",
	status: "UNVERIFIABLE",
	expected: "e SECRET",
	actual: "a SECRET",
	evidence: {
		error: "err SECRET",
		before: { holder: "5" },
		after: { recipient: "unreadable (node said SECRET)" },
		confirmAfter: { allowance: "SECRET" },
	},
	durationMs: 1,
} as unknown as CheckResult;

describe("redactCheckResult", () => {
	it("redacts every text field, including before and after values", () => {
		const out = redactCheckResult(result, redact);
		expect(JSON.stringify(out)).not.toContain("SECRET");
		expect(out.evidence.after?.recipient).toBe(
			"unreadable (node said <redacted>)",
		);
		expect(out.evidence.before?.holder).toBe("5");
	});

	it("redacts event topics and data, and map keys", () => {
		const withEvent = {
			...result,
			evidence: {
				before: { "key SECRET": "5" },
				events: [
					{
						topics: ["topic SECRET", { nested: "value SECRET" }],
						data: { "field SECRET": ["array SECRET", 3] },
					},
				],
			},
		} as unknown as CheckResult;
		const out = redactCheckResult(withEvent, redact);
		expect(JSON.stringify(out)).not.toContain("SECRET");
		expect(out.evidence.before).toEqual({ "key <redacted>": "5" });
		expect(out.evidence.events?.[0]?.topics[0]).toBe("topic <redacted>");
		expect(out.evidence.events?.[0]?.data).toEqual({
			"field <redacted>": ["array <redacted>", 3],
		});
	});

	it("leaves a result without those fields as it was", () => {
		const bare = { ...result, evidence: {} } as CheckResult;
		expect(redactCheckResult(bare, redact).evidence).toEqual({});
	});
});
