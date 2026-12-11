import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REQUIRED_IDS } from "../src/scripts/checker-ids.ts";

/**
 * The built `/run` page, as a browser receives it.
 *
 * `page.test.ts` drives `checker.ts` against stand-in elements, which cannot
 * prove the Astro component renders the ids and attributes the script looks
 * up. This reads the real build output, so it runs only when
 * `SOROBAN_GUARD_BUILT=1` is set — the CI step immediately after
 * `astro build` sets it. Without the flag the ordinary test run skips this
 * file, so a stale local `dist/` can neither pass nor fail it.
 */
const built = new URL("../dist/run.html", import.meta.url);
const html = existsSync(built) ? readFileSync(built, "utf8") : undefined;
const runBuilt = process.env.SOROBAN_GUARD_BUILT === "1";

/** The opening tag carrying `id`, whatever order its attributes are in. */
function openingTag(page: string, tag: string, id: string): string {
	const match = page.match(new RegExp(`<${tag}[^>]*id="${id}"[^>]*>`));
	expect(match, id).not.toBeNull();
	return match?.[0] ?? "";
}

describe.skipIf(!runBuilt || html === undefined)("the built /run page", () => {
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
			[
				"input",
				REQUIRED_IDS.spender,
				'name="spender"',
				'type="text"',
				'aria-describedby="spender-hint"',
			],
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
				expect(opening, `${id} ${attribute}`).toContain(attribute);
			}
		}
	});
});
