import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONFORMANCE_RUNS } from "../src/data/conformance-table.ts";
import { REQUIRED_IDS } from "../src/scripts/checker-ids.ts";

/**
 * The built `/run` page, as a browser receives it.
 *
 * `page.test.ts` drives `checker.ts` against stand-in elements. Those
 * stand-ins cannot prove the Astro component renders the ids and
 * attributes the script looks up. This test reads the real build output.
 * It runs only when `SOROBAN_GUARD_BUILT=1` is set. The CI step right
 * after `astro build` sets that flag. Without the flag the ordinary test
 * run skips the built page checks. A stale local `dist/` then has no
 * effect on the result. With the flag set and no build output present,
 * the file fails instead of skipping.
 */
const built = new URL("../dist/run.html", import.meta.url);
const html = existsSync(built) ? readFileSync(built, "utf8") : undefined;
const runBuilt = process.env.SOROBAN_GUARD_BUILT === "1";
if (runBuilt && html === undefined) {
	throw new Error(
		"SOROBAN_GUARD_BUILT is set but packages/web/dist/run.html does not exist. Run pnpm --filter @soroban-guard/web build first.",
	);
}

describe("attribute matching", () => {
	it("matches whole attribute names only", () => {
		const tag = `<button aria-hidden="true" aria-disabled="true">`;
		expect(hasAttribute(tag, "hidden")).toBe(false);
		expect(hasAttribute(tag, "disabled")).toBe(false);
		expect(hasAttribute(tag, 'aria-hidden="true"')).toBe(true);
		expect(hasAttribute(tag, 'aria-disabled="true"')).toBe(true);
		expect(hasAttribute(`<button hidden disabled>`, "hidden")).toBe(true);
		expect(hasAttribute(`<button hidden disabled>`, "disabled")).toBe(true);
	});
});

/**
 * The attributes of an opening tag, by whole name. A valueless attribute
 * maps to `undefined`. Names come from the tag text itself, so
 * `aria-hidden` never counts as `hidden`.
 */
function parseAttributes(tag: string): Map<string, string | undefined> {
	const inner = tag.replace(/^<[a-zA-Z][a-zA-Z0-9-]*/, "").replace(/\/?>$/, "");
	const attributes = new Map<string, string | undefined>();
	for (const match of inner.matchAll(
		/([^\s=/>]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/g,
	)) {
		const name = match[1] ?? "";
		const raw = match[2];
		attributes.set(
			name,
			raw === undefined
				? undefined
				: raw.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1"),
		);
	}
	return attributes;
}

/** Whether a tag carries an attribute, given as a name or as `name="value"`. */
function hasAttribute(tag: string, attribute: string): boolean {
	const attributes = parseAttributes(tag);
	const eq = attribute.indexOf("=");
	if (eq === -1) {
		return attributes.has(attribute);
	}
	const name = attribute.slice(0, eq);
	const value = attribute
		.slice(eq + 1)
		.replace(/^"(.*)"$/, "$1")
		.replace(/^'(.*)'$/, "$1");
	return attributes.get(name) === value;
}

/** The opening tag carrying `id`, whatever order its attributes are in. */
function openingTag(page: string, tag: string, id: string): string {
	const match = page.match(new RegExp(`<${tag}[^>]*id="${id}"[^>]*>`));
	expect(match, id).not.toBeNull();
	return match?.[0] ?? "";
}

describe.skipIf(!runBuilt)("the built /run page", () => {
	it("renders every required id exactly once", () => {
		for (const id of Object.values(REQUIRED_IDS)) {
			const count = (html ?? "").match(new RegExp(`id="${id}"`, "g"))?.length;
			expect(count, id).toBe(1);
		}
		// The inputs start out describing their hints, and the checker
		// points them at `#wallet-state` instead while they are invalid.
		for (const id of ["contract-hint", "spender-hint"]) {
			const count = (html ?? "").match(new RegExp(`id="${id}"`, "g"))?.length;
			expect(count, id).toBe(1);
		}
	});

	it("keeps the elements and attributes the checker relies on", () => {
		const page = html ?? "";
		const expected: readonly (readonly [string, string, ...string[]])[] = [
			["section", REQUIRED_IDS.section],
			["form", REQUIRED_IDS.form, "novalidate"],
			[
				"input",
				REQUIRED_IDS.contract,
				'name="contract"',
				'type="text"',
				'aria-describedby="contract-hint"',
			],
			["p", REQUIRED_IDS.contractError],
			[
				"input",
				REQUIRED_IDS.spender,
				'name="spender"',
				'type="text"',
				'aria-describedby="spender-hint"',
			],
			["p", REQUIRED_IDS.spenderError],
			["button", REQUIRED_IDS.connect, 'type="button"'],
			["button", REQUIRED_IDS.runButton, 'type="submit"', "disabled"],
			["button", REQUIRED_IDS.faucet, 'type="button"', "hidden"],
			["p", REQUIRED_IDS.walletState, 'role="status"', 'aria-live="polite"'],
			["div", REQUIRED_IDS.report, "hidden"],
			["div", REQUIRED_IDS.overview, "hidden"],
			["h2", REQUIRED_IDS.summary, 'aria-live="polite"', 'tabindex="-1"'],
			["p", REQUIRED_IDS.summaryMeta],
			["ul", REQUIRED_IDS.highlights, "hidden"],
			["button", REQUIRED_IDS.copyMarkdown, 'type="button"'],
			["button", REQUIRED_IDS.copyJson, 'type="button"'],
			[
				"p",
				REQUIRED_IDS.progress,
				'role="status"',
				'aria-live="polite"',
				'tabindex="-1"',
			],
			["ol", REQUIRED_IDS.rows, 'aria-label="All check results"'],
			["button", REQUIRED_IDS.useDemo, 'type="button"'],
		];
		for (const [tag, id, ...attributes] of expected) {
			const opening = openingTag(page, tag, id);
			for (const attribute of attributes) {
				expect(hasAttribute(opening, attribute), `${id} ${attribute}`).toBe(
					true,
				);
			}
		}
	});
});

/**
 * The built `/results` page links every confirming approval its reports
 * recorded. The loader keeps the hash (conformance-table.test.ts); this
 * proves the page renders it.
 */
const results = new URL("../dist/results.html", import.meta.url);

describe.skipIf(!runBuilt)("the built /results page", () => {
	it("links each recorded confirmation transaction", () => {
		const page = readFileSync(results, "utf8");
		const confirmations = CONFORMANCE_RUNS.flatMap((run) =>
			Object.values(run.cells).flatMap((cell) =>
				cell.confirmTxHash === undefined ? [] : [cell.confirmTxHash],
			),
		);
		expect(confirmations.length).toBeGreaterThan(0);
		for (const hash of confirmations) {
			expect(page).toContain(
				`href="https://stellar.expert/explorer/testnet/tx/${hash}"`,
			);
		}
	});
});
