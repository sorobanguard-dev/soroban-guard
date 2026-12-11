import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * docs/usage.md is where a reader looks up an option, so every flag and
 * environment variable `--help` prints must be documented there too.
 */
const cli = readFileSync(new URL("../../src/cli.ts", import.meta.url), "utf8");
const usage = readFileSync(
	new URL("../../../../docs/usage.md", import.meta.url),
	"utf8",
);

const help = cli.slice(
	cli.indexOf("const HELP"),
	cli.indexOf("`;", cli.indexOf("const HELP")),
);

describe("docs/usage.md", () => {
	it("documents every option and variable --help lists", () => {
		const names = new Set(
			[
				...help.matchAll(/^\s+(--[a-z-]+)/gm),
				...help.matchAll(/^\s+([A-Z][A-Z_]{4,})\s/gm),
			].map((match) => match[1] ?? ""),
		);
		expect(names.size).toBeGreaterThan(10);
		for (const name of names) {
			expect(usage, name).toContain(`\`${name}`);
		}
	});
});
