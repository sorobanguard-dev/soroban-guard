import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readmeImages } from "../../scripts/readme-images.ts";
import {
	ansiLine,
	heroSvg,
	type RecordedSummary,
	resultsSvg,
} from "../../scripts/readme-svg.ts";
import type { CheckResult } from "../../src/core/types.ts";
import { sep41Suite } from "../../src/sep41/index.ts";

/**
 * The README's pictures are drawn from recorded runs and the suite itself,
 * never typed by hand, and the committed files must be exactly what the
 * generator draws: a changed result with a stale picture would show readers
 * a run that did not happen.
 */
const results = new URL("../../../web/src/data/results/", import.meta.url);
const committed = new URL("../../../../docs/readme/", import.meta.url);
const readme = new URL("../../../../README.md", import.meta.url);

interface Recorded {
	readonly contractId: string;
	readonly summary: RecordedSummary;
	readonly results: CheckResult[];
}
const recorded = (name: string): Recorded =>
	JSON.parse(readFileSync(new URL(`${name}.json`, results), "utf8"));
const set = recorded("set");

describe("README images", () => {
	it("match the committed files exactly", () => {
		for (const [file, svg] of Object.entries(readmeImages())) {
			expect(svg, file).toBe(readFileSync(new URL(file, committed), "utf8"));
		}
	});

	it("are all generated", () => {
		expect(Object.keys(readmeImages()).sort()).toEqual([
			"hero.svg",
			"results.svg",
		]);
	});

	it("scale to the reader's width", () => {
		for (const [file, svg] of Object.entries(readmeImages())) {
			const root = svg.slice(svg.indexOf("<svg"), svg.indexOf(">") + 1);
			expect(root, file).toContain('width="100%"');
			expect(root, file).toMatch(/viewBox="0 0 \d+ \d+"/);
		}
	});
});

describe("README alt text", () => {
	it("says what each image's own label says", () => {
		const text = readFileSync(readme, "utf8");
		for (const [file, svg] of Object.entries(readmeImages())) {
			const label = svg.match(/<svg\b[^>]*\baria-label="([^"]*)"/)?.[1];
			expect(label, file).toBeDefined();
			expect(text, file).toContain(`![${label}](docs/readme/${file})`);
		}
	});
});

describe("heroSvg", () => {
	const hero = heroSvg(set.results, set.contractId);

	it("shows the recorded verdict and every check's progress line", () => {
		expect(hero).toContain("Conformant · 16/16 passed · exit 0");
		expect(hero).toContain("[16/16]");
		expect(hero).toContain("npx soroban-guard CDABMBRI");
	});

	it("shows every line where animation does not run", () => {
		// Static renderers ignore media queries and animations alike, so the
		// lines may only change inside the motion query.
		const style = hero
			.slice(hero.indexOf("<style>"), hero.indexOf("</style>"))
			.replaceAll(/\s+/g, "");
		const motion = style.indexOf(
			"@media(prefers-reduced-motion:no-preference)",
		);
		expect(motion).toBeGreaterThan(-1);
		expect(style.slice(0, motion)).not.toContain("opacity");
		// A renderer that runs the animation but snapshots its first frame
		// (thumbnails, previews) must still find every line readable.
		const from = Number(style.match(/from\{opacity:([\d.]+)/)?.[1]);
		expect(from).toBeGreaterThanOrEqual(0.6);
	});

	it("names the run's verdict from its results", () => {
		const failed = set.results.map((result, index) =>
			index === 0 ? { ...result, status: "FAIL" as const } : result,
		);
		const svg = heroSvg(failed, set.contractId);
		const label = svg.slice(
			svg.indexOf('aria-label="'),
			svg.indexOf('" xml:space'),
		);
		expect(label).toContain("15 of 16 checks passed");
		expect(label).toContain("exit 1");
		expect(hero).toContain("16 of 16 checks passed, exit 0");
	});

	it("names the keys the run signed with, as the CLI does", () => {
		const holderOnly = set.results.map((result) =>
			/^sep41-(transfer_from|burn_from)$/.test(result.id)
				? { ...result, evidence: { ...result.evidence, txHash: undefined } }
				: result,
		);
		expect(heroSvg(holderOnly, set.contractId)).toContain(
			"signed run: holder key<",
		);
		expect(hero).toContain("signed run: holder and spender keys<");
	});

	it("escapes markup characters in what it quotes", () => {
		const svg = heroSvg(set.results, 'A&B<C>"D');
		expect(svg).toContain("A&amp;B&lt;C&gt;&quot;D");
		expect(svg).not.toContain('A&B<C>"D');
	});

	it("words its mode line exactly as the CLI does", () => {
		const cli = readFileSync(
			new URL("../../src/cli.ts", import.meta.url),
			"utf8",
		);
		const mode = hero.match(/>((?:signed|read-only) run: [^<]+)</)?.[1];
		expect(mode).toBeDefined();
		expect(cli).toContain(`"${mode}"`);
	});

	it("never emits control characters, whatever the input", () => {
		const svg = heroSvg(set.results, "C\u0001\u001B[2KD");
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the bytes under test
		expect(svg).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/);
	});

	it("contains no terminal escape bytes", () => {
		expect(hero).not.toContain("\u001B");
	});

	it("fits its longest line inside the viewBox width", () => {
		const width = Number(hero.match(/viewBox="0 0 (\d+) \d+"/)?.[1]);
		expect(width).toBeGreaterThan(0);
		const lines = [...hero.matchAll(/<text\b[^>]*>(.*?)<\/text>/gs)].map(
			(match) =>
				(match[1] ?? "")
					.replaceAll(/<[^>]+>/g, "")
					.replaceAll("&lt;", "<")
					.replaceAll("&gt;", ">")
					.replaceAll("&quot;", '"')
					.replaceAll("&amp;", "&"),
		);
		expect(lines.length).toBeGreaterThan(0);
		for (const line of lines) {
			// 13.5px mono at roughly 7.5px per character, from x=26.
			expect(26 + line.length * 7.5, line).toBeLessThanOrEqual(width);
		}
	});
});

describe("ansiLine", () => {
	it("ends a colour at its selective reset", () => {
		expect(ansiLine("a\u001B[31mb\u001B[39mc")).toBe(
			'a<tspan fill="#ff6b6b">b</tspan>c',
		);
		expect(ansiLine("\u001B[1mb\u001B[22mc")).toBe(
			'<tspan font-weight="700">b</tspan>c',
		);
	});

	it("treats an empty parameter as a reset and drops other escapes", () => {
		expect(ansiLine("\u001B[31ma\u001B[mb")).toBe(
			'<tspan fill="#ff6b6b">a</tspan>b',
		);
		expect(ansiLine("a\u001B[2Kb\u001B]8;;x\u0007c")).toBe("abc");
		expect(ansiLine("a\u001B[?25lb\rc")).toBe("abc");
		expect(ansiLine("a\u001B]8;;http://x")).toBe("a");
	});
});

describe("README check table", () => {
	it("names every check in the suite exactly once", () => {
		const text = readFileSync(readme, "utf8");
		const section = text.slice(
			text.indexOf("## The 16 checks"),
			text.indexOf("\n## ", text.indexOf("## The 16 checks") + 1),
		);
		const listed = [...section.matchAll(/`([a-z_-]+)`/g)].map((m) => m[1]);
		expect(listed.sort()).toEqual(
			sep41Suite.checks.map(({ id }) => id.replace(/^sep41-/, "")).sort(),
		);
	});
});

/** The "What changed" cell for one recorded result, from its before/after. */
function expectedChange(result: CheckResult): string {
	const evidence = result.evidence;
	const before = evidence?.before;
	const after = evidence?.after;
	if (before === undefined || after === undefined) {
		throw new Error(`${result.id} has no before/after evidence`);
	}
	if (JSON.stringify(before) === JSON.stringify(after)) {
		return "nothing, as required";
	}
	// approve settled twice; the cell states the endpoints, says the
	// change took two approvals, and names the ledger's owner.
	if (evidence?.confirmTxHash !== undefined) {
		return `allowance ${before.allowance} → ${after.allowance} over two approvals (the ledger is the first one's)`;
	}
	const parts: string[] = [];
	for (const key of ["holder", "recipient", "spender", "allowance"]) {
		const from = before[key];
		const to = after[key];
		if (from === undefined || to === undefined) continue;
		const delta = BigInt(to) - BigInt(from);
		if (delta === 0n) continue;
		parts.push(delta > 0n ? `${key} +${delta}` : `${key} −${-delta}`);
	}
	return parts.join(", ");
}

describe("README evidence table", () => {
	it("links every transaction the hero's run recorded, as recorded", () => {
		const text = readFileSync(readme, "utf8");
		const rows = [
			...text.matchAll(/^\| `([a-z_-]+)` \| (\d+) \| (.+) \| (.+) \|$/gm),
		].map(([, name, ledger, change, cell]) => ({
			change: change?.trim(),
			name,
			ledger: Number(ledger),
			hashes: [
				...(cell ?? "").matchAll(
					/\[([0-9a-f]{8})…\]\(https:\/\/stellar\.expert\/explorer\/testnet\/tx\/([0-9a-f]{64})\)/g,
				),
			].map(([, short, hash]) => {
				expect(hash?.startsWith(short ?? "-"), hash).toBe(true);
				return hash;
			}),
		}));
		const recordedRows = set.results
			.filter((result) => result.evidence?.txHash !== undefined)
			.map((result) => ({
				name: result.id.replace(/^sep41-/, ""),
				ledger: result.evidence?.ledger,
				change: expectedChange(result),
				hashes: [
					result.evidence?.txHash,
					result.evidence?.confirmTxHash,
				].filter((hash) => hash !== undefined),
			}));
		expect(recordedRows.some(({ hashes }) => hashes.length === 2)).toBe(true);
		expect(rows).toEqual(recordedRows);
	});
});

describe("resultsSvg", () => {
	const summary = {
		total: 16,
		pass: 13,
		fail: 1,
		unverifiable: 0,
		skipped: 1,
		notImplemented: 1,
	};

	it("counts every check, including skipped and missing ones", () => {
		const svg = resultsSvg([{ name: "set", summary }]);
		expect(svg).toContain("13 pass · 1 fail · 1 skipped · 1 not implemented");
		expect(svg).toContain(
			'aria-label="Recorded Testnet runs. Soroban Example Token (SET): 13 passed, 1 failed, 1 skipped, 1 not implemented of 16."',
		);
	});

	it("keeps every segment inside the bar, even for an inconsistent summary", () => {
		const svg = resultsSvg([
			{ name: "set", summary: { ...summary, pass: 16, fail: 16 } },
			{
				name: "xlm",
				summary: { ...summary, total: 10000, pass: 9999, fail: 1 },
			},
		]);
		for (const [, x, width] of svg.matchAll(
			/<rect x="([\d.]+)" y="\d+" width="([\d.]+)" height="8"/g,
		)) {
			expect(Number(x) + Number(width)).toBeLessThanOrEqual(754);
		}
	});

	it("draws no bar for a run with no checks", () => {
		const svg = resultsSvg([
			{
				name: "set",
				summary: {
					...summary,
					total: 0,
					pass: 0,
					fail: 0,
					skipped: 0,
					notImplemented: 0,
				},
			},
		]);
		expect(svg).not.toContain("NaN");
	});

	it("derives its note from the failing checks", () => {
		const failing = recorded("xlm")
			.results.filter((result) => result.status === "FAIL")
			.map((result) => result.id.replace(/^sep41-/, ""));
		const svg = resultsSvg([
			{ name: "xlm", summary: recorded("xlm").summary, failing },
		]);
		expect(svg).toContain("fails burn and burn_from");
		expect(svg).not.toContain("by design");
		const bare = resultsSvg([
			{ name: "xlm", summary: recorded("xlm").summary },
		]);
		expect(bare).not.toContain("fails burn");
	});

	it("shows each recorded token's counts", () => {
		const names = ["set", "xlm", "test", "ozpt"];
		const svg = resultsSvg(
			names.map((name) => ({
				name,
				summary: recorded(name).summary,
				failing: recorded(name)
					.results.filter((result) => result.status === "FAIL")
					.map((result) => result.id.replace(/^sep41-/, "")),
			})),
		);
		for (const name of names) {
			const { pass, fail } = recorded(name).summary;
			expect(svg, name).toContain(`${pass} pass`);
			if (fail > 0) expect(svg, name).toContain(`${fail} fail`);
		}
	});
});
