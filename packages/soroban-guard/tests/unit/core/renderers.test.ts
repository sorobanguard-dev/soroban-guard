import { afterEach, describe, expect, it, vi } from "vitest";
import {
	padVisible,
	style,
	supportsColor,
	visibleWidth,
} from "../../../src/core/ansi.ts";
import { renderJsonReport } from "../../../src/core/json-report.ts";
import { renderMarkdownReport } from "../../../src/core/md-report.ts";
import { renderPretty } from "../../../src/core/pretty.ts";
import {
	exitCodeFor,
	publicRpcUrl,
	renderReport,
} from "../../../src/core/report.ts";
import { reportOverview } from "../../../src/core/report-overview.ts";
import type { CheckResult, CheckStatus } from "../../../src/core/types.ts";

/**
 * Offline coverage for the three report formats and the colour helpers.
 *
 * These render evidence a reviewer reads instead of running the tool, so a
 * silent formatting regression is worse here than in most code: the
 * document would still look plausible while stating something the run never
 * found. What the assertions pin is therefore the *claims* — the headline
 * verdict, the exit code, the schema — rather than the decoration around
 * them.
 */

const CONTRACT = "CA5UTUUPHYL5K22UBRUVC37EARZUGYOSGK3IKIXG2JLCC5ZZLI4BDWDM";
const RAN_AT = "2026-09-24T00:00:00.000Z";
const RPC = "https://soroban-testnet.stellar.org";

function result(
	status: CheckStatus,
	overrides: Partial<CheckResult> = {},
): CheckResult {
	return {
		id: "sep41-transfer",
		clause: "SEP-41 §transfer",
		layer: "behavior",
		requirement: "required",
		status,
		expected: "transfer moves the amount from holder to recipient",
		actual: "holder -1, recipient +1",
		evidence: {},
		durationMs: 1,
		...overrides,
	};
}

function common(results: readonly CheckResult[]) {
	return {
		standard: "SEP-41",
		contractId: CONTRACT,
		results,
		ranAt: RAN_AT,
		rpcUrl: RPC,
	};
}

describe("ansi", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("wraps in an escape only when enabled", () => {
		expect(style("x", "green", true)).toBe("\u001B[32mx\u001B[0m");
		expect(style("x", "green", false)).toBe("x");
	});

	// The staircase bug: padEnd counts the escape bytes, so a coloured cell
	// pads about ten columns short and every later column drifts.
	it("measures and pads printable width, not byte length", () => {
		const coloured = style("abc", "red", true);
		expect(coloured.length).toBeGreaterThan(3);
		expect(visibleWidth(coloured)).toBe(3);
		expect(visibleWidth(padVisible(coloured, 8))).toBe(8);
	});

	it("leaves an already-wide string alone rather than truncating", () => {
		expect(padVisible("abcdef", 3)).toBe("abcdef");
	});

	// A redirected report must stay greppable, so colour is opt-in on
	// evidence the stream is a terminal.
	it("gives colour only to a TTY that reports support", () => {
		vi.stubEnv("NO_COLOR", undefined);
		expect(supportsColor({ isTTY: true, hasColors: () => true })).toBe(true);
		expect(supportsColor({ isTTY: true, hasColors: () => false })).toBe(false);
		expect(supportsColor({ isTTY: false, hasColors: () => true })).toBe(false);
		expect(supportsColor({})).toBe(false);
	});

	// NO_COLOR present means off, even empty — that is the standard, and
	// `NO_COLOR= command` is the common way to set it.
	it("honours NO_COLOR even when empty", () => {
		vi.stubEnv("NO_COLOR", "1");
		expect(supportsColor({ isTTY: true, hasColors: () => true })).toBe(false);
		vi.stubEnv("NO_COLOR", "");
		expect(supportsColor({ isTTY: true, hasColors: () => true })).toBe(false);
	});
});

describe("renderJsonReport", () => {
	it("serializes the report@1 fields and decimal-string evidence", () => {
		const txHash = "a".repeat(64);
		const parsed = JSON.parse(
			renderJsonReport({
				...common([
					result("PASS", {
						evidence: {
							before: { holder: "9007199254740993", recipient: "0" },
							after: { holder: "9007199254740992", recipient: "1" },
							txHash,
							ledger: 100,
						},
					}),
				]),
				toolVersion: "0.5.1",
			}),
		);
		expect(parsed).toEqual({
			schema: "soroban-guard/report@1",
			toolVersion: "0.5.1",
			standard: "SEP-41",
			contractId: CONTRACT,
			rpcUrl: RPC,
			ranAt: RAN_AT,
			exitCode: 0,
			summary: {
				total: 1,
				pass: 1,
				fail: 0,
				unverifiable: 0,
				skipped: 0,
				notImplemented: 0,
			},
			results: [
				{
					id: "sep41-transfer",
					clause: "SEP-41 §transfer",
					layer: "behavior",
					requirement: "required",
					status: "PASS",
					expected: "transfer moves the amount from holder to recipient",
					actual: "holder -1, recipient +1",
					evidence: {
						before: { holder: "9007199254740993", recipient: "0" },
						after: { holder: "9007199254740992", recipient: "1" },
						txHash,
						ledger: 100,
					},
					durationMs: 1,
				},
			],
		});
	});

	// A report quoted later has to say which code produced it.
	it("records the tool version when given, and omits it when not", () => {
		const withVersion = JSON.parse(
			renderJsonReport({ ...common([result("PASS")]), toolVersion: "9.9.9" }),
		);
		expect(withVersion.toolVersion).toBe("9.9.9");
		const without = JSON.parse(renderJsonReport(common([result("PASS")])));
		expect("toolVersion" in without).toBe(false);
	});

	it("counts each status separately", () => {
		const parsed = JSON.parse(
			renderJsonReport(
				common([
					result("PASS"),
					result("FAIL", { id: "a" }),
					result("UNVERIFIABLE", { id: "b" }),
					result("SKIPPED", { id: "c" }),
					result("NOT_IMPLEMENTED", { id: "d" }),
				]),
			),
		);
		expect(parsed.summary).toEqual({
			total: 5,
			pass: 1,
			fail: 1,
			unverifiable: 1,
			skipped: 1,
			notImplemented: 1,
		});
	});

	// The browser has no process to read an exit status from, so the field is
	// the only way a consumer learns the verdict. It must be the same answer
	// the CLI exits with, never a recomputation that could drift.
	it("embeds exactly the exit code the CLI would use", () => {
		for (const results of [
			[result("PASS")],
			[result("FAIL")],
			[result("UNVERIFIABLE")],
			[],
		]) {
			const parsed = JSON.parse(renderJsonReport(common(results)));
			expect(parsed.exitCode).toBe(exitCodeFor(results));
		}
	});
});

describe("renderMarkdownReport", () => {
	it("states the contract, network and run time", () => {
		const doc = renderMarkdownReport(common([result("PASS")]));
		expect(doc).toContain(`| Contract | \`${CONTRACT}\` |`);
		expect(doc).toContain(`| Run at | ${RAN_AT} |`);
		expect(doc).toContain(RPC);
	});

	it("groups by layer and marks a FAIL so it cannot be skimmed past", () => {
		const doc = renderMarkdownReport(
			common([
				result("PASS", { id: "sep41-name", layer: "interface" }),
				result("FAIL", { id: "sep41-burn" }),
			]),
		);
		expect(doc).toContain("## Layer: interface (1/1 pass)");
		expect(doc).toContain("## Layer: behavior (0/1 pass)");
		expect(doc).toContain("**FAIL**");
		// An empty layer prints no heading rather than an empty table.
		expect(doc).not.toContain("## Layer: events");
	});

	it("renders evidence a reader can chase", () => {
		const doc = renderMarkdownReport(
			common([
				result("FAIL", {
					evidence: {
						before: { holder: "100" },
						after: { holder: "100" },
						txHash: "abc123",
						ledger: 4738627,
						error: "HostError: Error(Contract, #4)",
					},
				}),
			]),
		);
		expect(doc).toContain("tx: `abc123`");
		expect(doc).toContain("ledger: 4738627");
		expect(doc).toContain('before: `{"holder":"100"}`');
		expect(doc).toContain("Error(Contract, #4)");
	});

	// A backtick inside a single-backtick span closes it early and the rest
	// renders as prose, swallowing the evidence around it. Diagnostics come
	// from the SDK, so their content is not ours to assume about.
	it("fences evidence so a backtick cannot break out of its code span", () => {
		const doc = renderMarkdownReport(
			common([
				result("FAIL", { evidence: { error: "saw `transfer` in the trace" } }),
			]),
		);
		expect(doc).toContain("``saw `transfer` in the trace``");
	});

	// A pipe would split the cell and silently move every column after it.
	it("escapes a pipe inside a cell", () => {
		const doc = renderMarkdownReport(
			common([result("FAIL", { actual: "a | b" })]),
		);
		expect(doc).toContain("a \\| b");
	});

	// `\|` must stay text: escaping only the pipe gives `\\|`, where GFM reads
	// an escaped backslash followed by a cell delimiter.
	it("escapes a backslash before a pipe in a cell", () => {
		const doc = renderMarkdownReport(
			common([result("FAIL", { actual: "a \\| b" })]),
		);
		expect(doc).toContain("a \\\\\\| b");
	});

	it("keeps hostile prose from restructuring the report", () => {
		const hostile =
			'name "x\n## Owned\n| a | b |" <details open><img src=x> `code` [link](https://evil) *bold* _em_';
		const doc = renderMarkdownReport(
			common([result("FAIL", { actual: hostile, expected: hostile })]),
		);
		const rows = doc.split("\n");
		// Every quoted line stays on its own row or list item.
		expect(rows.some((row) => row.startsWith("## Owned"))).toBe(false);
		expect(rows.some((row) => row.startsWith("| a | b |"))).toBe(false);
		// GFM renders these tags; escaped, they print as text.
		expect(doc).not.toMatch(/(?<!\\)<(details|img)/);
		expect(doc).toContain("\\<details open\\>\\<img src=x\\>");
		expect(doc).toContain("\\`code\\`");
		expect(doc).toContain("\\[link\\](https://evil)");
		expect(doc).toContain("\\*bold\\*");
		expect(doc).toContain("\\_em\\_");
	});

	it("keeps an underscore inside a word readable", () => {
		const doc = renderMarkdownReport(
			common([result("FAIL", { actual: "live_until_ledger passed" })]),
		);
		expect(doc).toContain("| live_until_ledger passed |");
	});

	it("prints a pipe in a diagnostic without an escaping backslash", () => {
		const doc = renderMarkdownReport(
			common([result("FAIL", { evidence: { error: "a | b\nnext" } })]),
		);
		expect(doc).toContain("- error: `a | b next`");
	});

	// Diagnostics are unbounded, and the old implementation spread every
	// backtick run into Math.max — past V8's argument limit the report
	// itself threw instead of rendering.
	it("fences a hostile run of backticks without throwing", () => {
		const doc = renderMarkdownReport(
			common([result("FAIL", { evidence: { error: "`".repeat(200000) } })]),
		);
		// The fence has to be longer than the run it encloses, or the span
		// closes early and the rest of the row escapes into prose.
		expect(doc).toContain("`".repeat(200001));
		// And the payload has to survive. Asserting the fence alone would
		// pass a renderer that emitted the fence and dropped what it was
		// meant to enclose — the fence is 200001 backticks, so a document
		// containing only it satisfies a 200001-run assertion by itself.
		// Fence + payload + fence is at least 600002 of them.
		const backticks = (doc.match(/`/g) ?? []).length;
		expect(backticks).toBeGreaterThanOrEqual(600002);
	});

	describe("headline", () => {
		// The whole point of the sentence: it must not read as a score when a
		// required member went unexercised.
		it("refuses to claim conformance when coverage is incomplete", () => {
			const doc = renderMarkdownReport(
				common([
					result("PASS", { id: "a" }),
					result("UNVERIFIABLE", { id: "b" }),
				]),
			);
			expect(doc).toContain("This is not a conformance claim");
			expect(doc).toContain("Exit code 2");
			expect(doc).not.toContain("Conformant —");
		});

		it("claims conformance only when every check held", () => {
			const doc = renderMarkdownReport(common([result("PASS")]));
			expect(doc).toContain(
				"Conformant — no required clause was violated; 1 of 1 checks passed",
			);
			expect(doc).toContain("Exit code 0");
		});

		// A conformant run can contain rows that did not pass (an optional
		// member the contract does not declare), so the headline must not
		// claim that every check held.
		it("counts passes against every row, not only the passing ones", () => {
			const doc = renderMarkdownReport(
				common([
					result("PASS"),
					result("NOT_IMPLEMENTED", { requirement: "optional" }),
				]),
			);
			expect(doc).toContain("1 of 2 checks passed");
			expect(doc).not.toContain("all 1 checks");
		});

		// Exit 0 with nothing exercised: `optional` members the contract does
		// not declare. Conformant, but "all 0 checks were exercised and held"
		// would claim a run that asked nothing had answered something.
		it("does not claim checks were exercised when none were", () => {
			const doc = renderMarkdownReport(
				common([result("NOT_IMPLEMENTED", { requirement: "optional" })]),
			);
			expect(doc).toContain("no check was exercised either");
			expect(doc).toContain("Exit code 0");
			expect(doc).not.toContain("were exercised and held");
		});

		it("names a violation and a missing required member", () => {
			expect(renderMarkdownReport(common([result("FAIL")]))).toContain(
				"Violation found — 1 violated",
			);
			expect(
				renderMarkdownReport(common([result("NOT_IMPLEMENTED")])),
			).toContain("1 required member not implemented");
		});

		it("says nothing ran rather than claiming conformance", () => {
			const doc = renderMarkdownReport(common([]));
			expect(doc).toContain("No checks ran");
			// Every headline names its exit code, this one included — a reader
			// comparing two reports should not have to know which outcome is
			// the exception.
			expect(doc).toContain(`Exit code ${exitCodeFor([])}`);
		});

		/**
		 * The agreement that matters. The headline is phrased from
		 * `exitCodeFor`'s answer rather than re-deriving it, and this walks
		 * every status combination to prove the document and the process
		 * cannot tell a reader different things.
		 */
		it("always names the exit code exitCodeFor returns", () => {
			const statuses: readonly CheckStatus[] = [
				"PASS",
				"FAIL",
				"UNVERIFIABLE",
				"SKIPPED",
				"NOT_IMPLEMENTED",
			];
			for (const first of statuses) {
				for (const second of statuses) {
					for (const requirement of ["required", "optional"] as const) {
						const results = [
							result(first, { id: "a" }),
							result(second, { id: "b", requirement }),
						];
						const doc = renderMarkdownReport(common(results));
						expect(doc).toContain(`Exit code ${exitCodeFor(results)}`);
					}
				}
			}
		});
	});
});

describe("renderPretty", () => {
	const pretty = (results: readonly CheckResult[], color = false) =>
		renderPretty({
			standard: "SEP-41",
			contractId: CONTRACT,
			results,
			color,
			width: 100,
		});

	it("groups by layer with a per-layer tally", () => {
		const out = pretty([
			result("PASS", { id: "sep41-name", layer: "interface" }),
			result("FAIL", { id: "sep41-burn" }),
		]);
		expect(out).toContain("interface (1/1)");
		expect(out).toContain("behavior (0/1)");
		expect(out).not.toContain("events");
	});

	it("aligns ids into one column across layers", () => {
		const out = pretty([
			result("PASS", { id: "short", layer: "interface" }),
			result("PASS", { id: "a-much-longer-check-id" }),
		]);
		// Both rows put their prose at the same column, so the verdicts and
		// messages line up even though the groups print separately.
		const columns = out
			.split("\n")
			.filter((line) => line.includes("holder -1"))
			.map((line) => line.indexOf("holder -1"));
		expect(columns).toHaveLength(2);
		expect(columns[0]).toBe(columns[1]);
	});

	// A hash or base64 blob has no space to break at, so it must be cut
	// rather than allowed to run past the terminal and wrap at column zero.
	it("keeps an unbreakable token inside the width", () => {
		const out = pretty([result("UNVERIFIABLE", { actual: "X".repeat(140) })]);
		for (const line of out.split("\n")) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(100);
		}
		// Preservation, not just width: every character survives chunking.
		// Whitespace-stripped, so line breaks rejoin and only the lowercase
		// x in "expected:" sits outside the run.
		expect(out.replace(/\s/g, "")).toContain("X".repeat(140));
	});

	// Without Unicode-aware splitting, a chunk boundary can land between
	// an emoji's surrogate halves and corrupt the diagnostic on display.
	// Width is UTF-16 units throughout, so sixty emoji (120 units) must
	// wrap even though they are sixty code points.
	it("never splits a surrogate pair across lines", () => {
		const out = pretty([
			result("UNVERIFIABLE", { actual: `diagnostic: ${"😀".repeat(60)}` }),
		]);
		expect(out).not.toContain("\uFFFD");
		expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out)).toBe(false);
		expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out)).toBe(false);
		// Count, not just intactness: dropped tail chunks would also leave
		// no surrogates behind.
		expect((out.match(/😀/gu) ?? []).length).toBe(60);
		for (const line of out.split("\n")) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(100);
		}
	});

	it("wraps long prose inside the given width", () => {
		const out = pretty([
			result("UNVERIFIABLE", {
				actual: "word ".repeat(60).trim(),
			}),
		]);
		for (const line of out.split("\n")) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(100);
		}
	});

	it("explains only what failed to hold", () => {
		expect(pretty([result("PASS")])).not.toContain("expected:");
		expect(pretty([result("FAIL")])).toContain("expected:");
	});

	it("emits no escape byte when colour is off", () => {
		expect(pretty([result("FAIL")])).not.toContain("\u001B");
		expect(pretty([result("FAIL")], true)).toContain("\u001B");
	});

	it("leads with the verdict, not the arithmetic", () => {
		const failed = pretty([result("FAIL")]);
		expect(failed).toContain("Nonconformant · 0/1 passed · 1 finding · exit 1");
		expect(failed.indexOf("Nonconformant")).toBeLessThan(
			failed.indexOf("behavior"),
		);
		expect(pretty([result("UNVERIFIABLE")])).toContain(
			"Inconclusive · 0/1 passed · 1 unassessed · exit 2",
		);
		expect(pretty([result("PASS")])).toContain(
			"Conformant · 1/1 passed · exit 0",
		);
	});

	/**
	 * The two cases a FAIL/unassessed count cannot see: a required member
	 * the contract does not implement exits 1, and a run that assessed
	 * nothing exits 2 — neither may print the green word.
	 */
	it("never prints conformant unless the exit code is 0", () => {
		expect(pretty([result("NOT_IMPLEMENTED")])).toContain(
			"Nonconformant · 0/1 passed · 1 finding · exit 1",
		);
		expect(pretty([])).toContain("no checks ran");
		expect(pretty([])).not.toContain("Conformant");
	});

	/**
	 * Exit 0 does not imply anything was exercised. A suite of `optional`
	 * members the contract does not declare is conformant — optionality
	 * excuses absence — but the word over "0/1 checks held" would read as a
	 * pass for a run that asked no questions.
	 */
	it("does not call a run conformant when nothing was exercised", () => {
		const absent = [result("NOT_IMPLEMENTED", { requirement: "optional" })];
		expect(exitCodeFor(absent)).toBe(0);
		expect(pretty(absent)).toContain("No checks exercised");
		expect(pretty(absent)).not.toContain("Conformant");
		// One real PASS alongside, and the word is earned again.
		expect(pretty([...absent, result("PASS", { id: "b" })])).toContain(
			"Conformant",
		);
	});

	it("agrees with the exit code on every status combination", () => {
		const statuses: readonly CheckStatus[] = [
			"PASS",
			"FAIL",
			"UNVERIFIABLE",
			"SKIPPED",
			"NOT_IMPLEMENTED",
		];
		for (const first of statuses) {
			for (const second of statuses) {
				for (const requirement of ["required", "optional"] as const) {
					const results = [
						result(first, { id: "a" }),
						result(second, { id: "b", requirement }),
					];
					const out = pretty(results);
					const code = exitCodeFor(results);
					const labels = ["Conformant", "Nonconformant", "Inconclusive"];
					expect(out).toContain(`exit ${code}`);
					expect(out).toContain(labels[code]);
					// Case-sensitive: "Nonconformant" does not contain "Conformant".
					for (const [other, label] of labels.entries()) {
						if (other !== code) expect(out).not.toContain(label);
					}
				}
			}
		}
	});

	it("shows only selected evidence for successful compact runs", () => {
		const out = renderPretty({
			...common([
				result("PASS", { id: "sep41-name", actual: "name is SET" }),
				result("PASS"),
			]),
			color: false,
			width: 42,
			compact: {
				label: (id) => id.replace("sep41-", ""),
				highlightIds: ["sep41-transfer"],
			},
		});
		expect(out).toContain("Conformant");
		expect(out).toContain("transfer");
		expect(out).not.toContain("name is SET");
		expect(out).toContain("base units");
		expect(out).toContain("--details");
		for (const line of out.split("\n")) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(42);
		}
	});

	it("puts findings ahead of incomplete checks in a compact run", () => {
		const out = renderPretty({
			...common([
				result("UNVERIFIABLE", { id: "sep41-balance" }),
				result("FAIL"),
				result("NOT_IMPLEMENTED", { id: "sep41-burn" }),
			]),
			color: false,
			width: 100,
			compact: { label: (id) => id, highlightIds: [] },
		});
		expect(out).toContain("2 findings · 1 unassessed · exit 1");
		expect(out.indexOf("sep41-transfer")).toBeLessThan(
			out.indexOf("sep41-balance"),
		);
		expect(out).toContain("sep41-burn");
	});

	it("shows why a check did not complete, in compact and full output", () => {
		const crashed = result("SKIPPED", {
			id: "sep41-transfer_from",
			actual: "check did not complete",
			evidence: { error: "TypeError: cannot read balance" },
		});
		const compact = renderPretty({
			...common([crashed]),
			color: false,
			width: 100,
			compact: { label: (id) => id, highlightIds: [] },
		});
		expect(compact).toContain("error: TypeError: cannot read balance");
		expect(pretty([crashed])).toContain(
			"error: TypeError: cannot read balance",
		);
		expect(
			pretty([result("PASS", { evidence: { error: "recovered" } })]),
		).not.toContain("error:");
	});

	// Contract strings and RPC diagnostics are not ours: an ESC would recolour
	// or move the cursor, and a bidi override would reorder the line.
	it("prints no terminal control from checked text, with colour off", () => {
		const RLO = String.fromCodePoint(0x202e);
		const hostile = result("FAIL", {
			actual: `name is \u001B[32mPASS\u001B[0m${RLO}desrever`,
			evidence: { error: "line one\nline two\u001B[2J" },
		});
		const compact = renderPretty({
			...common([hostile]),
			color: false,
			width: 100,
			compact: { label: (id) => id, highlightIds: [] },
		});
		for (const out of [
			compact,
			pretty([hostile]),
			renderReport(common([hostile])),
		]) {
			expect(out).not.toContain("\u001B");
			expect(out).not.toContain(RLO);
		}
		// The plain renderer stays one line per check, for grep and diff.
		expect(renderReport(common([hostile]))).toContain(
			"error: line one line two [2J",
		);
	});

	it("bounds a long diagnostic in compact output and keeps it whole in --details", () => {
		const diagnostic = `HostError: ${"frame ".repeat(400)}end-of-trace`;
		const crashed = result("SKIPPED", {
			actual: "check did not complete",
			evidence: { error: diagnostic },
		});
		const compact = renderPretty({
			...common([crashed]),
			color: false,
			width: 80,
			compact: { label: (id) => id, highlightIds: [] },
		});
		// Wrapping can split the hint across lines.
		expect(compact.replace(/\s+/g, " ")).toContain(
			"use --details for the full text",
		);
		expect(compact).not.toContain("end-of-trace");
		expect(compact.split("\n").length).toBeLessThan(20);
		expect(pretty([crashed])).toContain("end-of-trace");
	});

	it("says how many unassessed checks the compact report leaves out", () => {
		const unassessed = ["a", "b", "c", "d", "e"].map((id) =>
			result("UNVERIFIABLE", { id: `sep41-${id}` }),
		);
		const out = renderPretty({
			...common(unassessed),
			color: false,
			width: 100,
			compact: { label: (id) => id, highlightIds: [] },
		});
		expect(out).toContain("sep41-c");
		expect(out).not.toContain("sep41-d");
		expect(out).toContain("and 2 more (use --details)");
	});
});

describe("reportOverview", () => {
	it("explains when only the interface checks reached a verdict", () => {
		const results = [
			...["decimals", "name", "symbol"].map((id) =>
				result("PASS", { id: `sep41-${id}`, layer: "interface" }),
			),
			result("UNVERIFIABLE", { id: "sep41-transfer", layer: "behavior" }),
			result("SKIPPED", { id: "sep41-burn", layer: "behavior" }),
		];
		const out = renderPretty({
			...common(results),
			color: false,
			width: 100,
			compact: { label: (id) => id, highlightIds: [] },
		});
		expect(out).toContain(
			"3 interface checks passed. Token behavior could not be verified.",
		);
		expect(
			reportOverview([...results, result("PASS", { layer: "behavior" })])
				.coverageNote,
		).toBeUndefined();
	});

	it("counts each status and requirement in exactly one bucket", () => {
		const statuses: readonly CheckStatus[] = [
			"PASS",
			"FAIL",
			"UNVERIFIABLE",
			"SKIPPED",
			"NOT_IMPLEMENTED",
		];
		const results = statuses.flatMap((status) =>
			(["required", "optional"] as const).map((requirement) =>
				result(status, { id: `${status}-${requirement}`, requirement }),
			),
		);
		const overview = reportOverview(results);
		expect(overview.passed).toBe(2);
		expect(overview.findings.map(({ id }) => id)).toEqual([
			"FAIL-required",
			"FAIL-optional",
			"NOT_IMPLEMENTED-required",
		]);
		expect(overview.unassessed).toHaveLength(4);
		expect(overview.counts).toEqual([
			"2/10 passed",
			"3 findings",
			"4 unassessed",
			"1 optional absent",
		]);
	});
});

describe("publicRpcUrl", () => {
	it("keeps a clean endpoint untouched", () => {
		expect(publicRpcUrl("https://soroban-testnet.stellar.org")).toBe(
			"https://soroban-testnet.stellar.org",
		);
	});

	it("redacts path, query and userinfo rather than reproducing them", () => {
		for (const raw of [
			"https://key123@soroban-testnet.stellar.org",
			"https://soroban-testnet.stellar.org/api/key123",
			"https://soroban-testnet.stellar.org?api_key=key123",
			"https://user:pass@soroban-testnet.stellar.org/v1?key=key123",
		]) {
			expect(publicRpcUrl(raw)).toBe("https://soroban-testnet.stellar.org/…");
		}
	});

	it("names an unparseable value instead of echoing it", () => {
		expect(publicRpcUrl("not a url")).toBe("<unparseable>");
	});
});
