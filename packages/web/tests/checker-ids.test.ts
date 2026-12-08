import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { REQUIRED_IDS } from "../src/scripts/checker-ids.ts";

/**
 * The ids are one map shared by `Checker.astro`, `checker.ts` and the
 * loader. Reading the component here is what keeps the markup half honest:
 * a rename on either side would otherwise only fail in a browser, on /run,
 * when the page script looks up an id the page no longer renders.
 */
const checker = readFileSync(
	new URL("../src/components/Checker.astro", import.meta.url),
	"utf8",
);

describe("CHECKER_IDS", () => {
	it("is rendered by Checker.astro for every id the page script needs", () => {
		for (const [key, id] of Object.entries(REQUIRED_IDS)) {
			expect(checker, `${key} (#${id})`).toContain(`id={REQUIRED_IDS.${key}}`);
		}
	});

	it("has one distinct element per id", () => {
		const ids = Object.values(REQUIRED_IDS);
		expect(new Set(ids).size).toBe(ids.length);
	});
});
