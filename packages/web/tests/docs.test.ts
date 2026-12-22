import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseChangelog, RELEASES } from "../src/data/changelog.ts";
import {
	CHECK_REFERENCE,
	parseCheckReference,
} from "../src/data/check-reference.ts";
import { type Block, blocks, inline } from "../src/data/markdown.ts";
import { RECORDED_CONTRACT, RECORDED_RUN } from "../src/data/recorded-run.ts";

/**
 * The /changelog and /checks pages are built from the repository's own
 * Markdown. These pin the parse against the real files, so an edit to
 * either that the parser cannot read fails here rather than shipping a
 * page with a missing release or raw asterisks.
 */

function allHtml(list: readonly Block[]): string[] {
	return list.flatMap((block) =>
		block.kind === "p" ? [block.html] : block.items.flat(),
	);
}

describe("inline", () => {
	it("renders code, bold, emphasis and links", () => {
		expect(
			inline(
				"**must** refuse *before* `x` — see [SEP-41](https://example.org/sep)",
			),
		).toBe(
			'<strong>must</strong> refuse <em>before</em> <code>x</code> — see <a href="https://example.org/sep" rel="noopener">SEP-41</a>',
		);
	});

	it("leaves asterisks inside code alone", () => {
		expect(inline("set `*_ADDRESS` and `i128::MAX`")).toBe(
			"set <code>*_ADDRESS</code> and <code>i128::MAX</code>",
		);
	});

	it("escapes HTML, so a doc cannot inject markup", () => {
		expect(inline("a <b> & `<c>`")).toBe(
			"a &lt;b&gt; &amp; <code>&lt;c&gt;</code>",
		);
	});

	it("shows check ids without the standard prefix", () => {
		expect(inline("`sep41-transfer-self`")).toBe("<code>transfer-self</code>");
	});

	// The changelog names the 0.1.0 command; it must read as it was.
	it("keeps a prefix that is not a check id", () => {
		expect(inline("`sep41-guard`")).toBe("<code>sep41-guard</code>");
	});

	it("does not read arithmetic as emphasis", () => {
		expect(inline("balance + 1 and 2 * 3 * 4")).toBe(
			"balance + 1 and 2 * 3 * 4",
		);
	});
});

describe("blocks", () => {
	it("keeps a list item's indented second paragraph inside the item", () => {
		const result = blocks(
			"- First line\n  wrapped.\n\n  Second para.\n- Next\n\nAfter.",
		);
		expect(result).toEqual([
			{
				kind: "ul",
				items: [["First line wrapped.", "Second para."], ["Next"]],
			},
			{ kind: "p", html: "After." },
		]);
	});
});

describe("CHANGELOG.md", () => {
	it("yields every numbered entry, newest first", () => {
		const numbered = RELEASES.filter(
			(release) => release.version !== "Unreleased",
		);
		expect(numbered.map((r) => r.version)).toEqual([
			"0.5.4",
			"0.5.3",
			"0.5.2",
			"0.5.1",
			"0.5.0",
			"0.4.5",
			"0.4.4",
			"0.4.3",
			"0.4.2",
			"0.4.1",
			"0.4.0",
			"0.2.0",
			"0.1.0",
		]);
	});

	it("dates every numbered entry and leaves Unreleased undated", () => {
		for (const release of RELEASES) {
			if (release.version === "Unreleased") {
				expect(release.date).toBeUndefined();
			} else {
				expect(release.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
			}
		}
	});

	it("leaves no Markdown syntax unrendered", () => {
		for (const release of RELEASES) {
			expectFullyRendered([
				...allHtml(release.summary),
				...release.sections.flatMap((s) => allHtml(s.blocks)),
			]);
		}
	});

	it("includes Unreleased when it has content", () => {
		const releases = parseChangelog(
			"# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- A thing.\n\n## [0.4.1] — 2026-09-29\n\n### Fixed\n\n- Another.\n",
		);
		expect(releases.map((r) => r.version)).toEqual(["Unreleased", "0.4.1"]);
		expect(releases[0]?.date).toBeUndefined();
	});

	it("leaves out an empty unreleased section", () => {
		const releases = parseChangelog(
			"# Changelog\n\n## [Unreleased]\n\n## [0.4.1] — 2026-09-29\n\n### Fixed\n\n- Another.\n",
		);
		expect(releases.map((r) => r.version)).toEqual(["0.4.1"]);
	});
});

/**
 * Markdown the renderer does not handle — tables, `*` or numbered lists,
 * images, stray headings — would otherwise pass through as literal text
 * with every other test green. Anything that looks like leftover syntax in
 * the output fails here, so the parser stays closed to what it can render.
 */
function expectFullyRendered(html: readonly string[]): void {
	for (const fragment of html) {
		// Code is shown as written — `--format text|md|json` is a real pipe.
		const prose = fragment.replace(/<code>[^<]*<\/code>/g, "");
		expect(prose).not.toMatch(
			// `&gt;` because the renderer escapes before this sees it: a
			// blockquote line reaches here as "&gt; …", never as "> …".
			/\*\*|(^|\s)\*\S|`|\]\(|\||^\s*(\d+\.|\*|#{1,6}|&gt;|>)\s/,
		);
	}
}

describe("check-reference.md", () => {
	const checks = CHECK_REFERENCE.groups.flatMap((group) => group.checks);

	it("describes all sixteen checks, each once", () => {
		expect(checks).toHaveLength(16);
		expect(new Set(checks.map((c) => c.id)).size).toBe(16);
	});

	// The report and the reference must name the same checks, or a row's
	// link to its entry would lead nowhere.
	it("covers exactly the checks the report prints", () => {
		expect(new Set(checks.map((c) => c.id))).toEqual(
			new Set(RECORDED_RUN.map((row) => row.id)),
		);
	});

	it("groups them as reads and writes", () => {
		expect(CHECK_REFERENCE.groups.map((g) => g.title)).toEqual([
			"Reads",
			"Writes",
		]);
	});

	it("gives every check a body", () => {
		for (const check of checks) {
			expect(check.body.length).toBeGreaterThan(0);
		}
	});

	it("leaves no Markdown syntax unrendered", () => {
		expectFullyRendered([
			...allHtml(CHECK_REFERENCE.method),
			...CHECK_REFERENCE.groups.flatMap((group) => [
				...allHtml(group.intro),
				...group.checks.flatMap((check) => allHtml(check.body)),
			]),
		]);
	});

	it("refuses to drop a section it does not know", () => {
		expect(() =>
			parseCheckReference(
				"# Checks reference\n\nIntro.\n\n## Premises\n\nProse only.\n",
			),
		).toThrow(/Premises/);
	});

	// The guard itself, on a construct the renderer does not handle: a
	// blockquote reaches the page as literal "&gt; …" text, and must fail.
	it("catches a blockquote the renderer would leave as text", () => {
		expect(() => expectFullyRendered([inline("> quoted")])).toThrow();
		expect(() => expectFullyRendered(allHtml(blocks("> quoted")))).toThrow();
	});

	it("drops the verdicts section by name", () => {
		expect(
			parseCheckReference("# Checks reference\n\n## Verdicts\n\n- `PASS`\n")
				.groups,
		).toEqual([]);
	});
});

describe("the recorded run", () => {
	// The rows of the 2026-09-27 run against `fixtures/vulnerable-token`
	// whose check settled a write on the ledger. Every other row read,
	// was refused at simulation, or stopped on a premise before writing,
	// so a transaction link on one of those would claim a write it never
	// made.
	const SETTLED_A_WRITE = new Set([
		"sep41-transfer-zero-amount",
		"sep41-transfer-self",
		"sep41-transfer-negative-amount",
		"sep41-approve",
		"sep41-burn",
	]);

	// `docs/verification.md` logs each live run under its contract, with
	// the transactions that run produced. The recorded run's contract is
	// `CDYOSYSK…`; the log's per-check transaction table belongs to the
	// TEST asset contract logged before it.
	const log = readFileSync(
		new URL("../../../docs/verification.md", import.meta.url),
		"utf8",
	);
	const hashesIn = (section: string): Set<string> =>
		new Set(section.match(/[0-9a-f]{64}/g) ?? []);
	const sectionFor = (contract: string): string => {
		const at = log.indexOf(contract);
		const next = log.indexOf("\n## Run of", at + contract.length);
		return at === -1 ? "" : log.slice(at, next === -1 ? undefined : next);
	};

	// No row carries a hash today: the log of this run prints no per-check
	// transactions, so there is no hash of this contract's to link. Pinned
	// here so the guards below cannot pass by looping over nothing.
	it("carries no transaction hash on any row", () => {
		expect(RECORDED_RUN.every((row) => row.txHash === undefined)).toBe(true);
	});

	it("links a transaction only from a row whose check settled a write", () => {
		for (const row of RECORDED_RUN) {
			if (row.txHash !== undefined) {
				expect(SETTLED_A_WRITE.has(row.id), row.id).toBe(true);
			}
		}
	});

	it("links no transaction from another contract's run", () => {
		const recordedSection = sectionFor(RECORDED_CONTRACT);
		const otherRun = sectionFor(
			"CARQGEM3RDSWA2SRZDL6LDBOEQWQHS74BOL5V62QXIGMOBIMIX5YTYYN",
		);
		expect(recordedSection).not.toBe("");
		expect(otherRun).not.toBe("");
		for (const row of RECORDED_RUN) {
			if (row.txHash === undefined) {
				continue;
			}
			expect(hashesIn(otherRun).has(row.txHash), row.id).toBe(false);
			expect(hashesIn(recordedSection).has(row.txHash), row.id).toBe(true);
		}
	});
});

describe("the checker warning", () => {
	it("says a named counterparty can keep its allowance after the run", () => {
		const astro = readFileSync(
			new URL("../src/components/Checker.astro", import.meta.url),
			"utf8",
		).replace(/\s+/g, " ");
		expect(astro).toContain(
			"approve check overwrites any standing allowance. A named counterparty cannot sign here, so the expiry test cannot run and the counterparty may retain up to 2 units of spending authority for 17,280 ledgers. Use a spender you control, and afterwards check the grant or revoke it by signing approve with an amount of 0 from your wallet",
		);
	});
});
