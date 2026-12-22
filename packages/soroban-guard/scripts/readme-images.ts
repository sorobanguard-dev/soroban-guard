/**
 * Generate the README's pictures into docs/readme/ from recorded runs.
 *
 * Run `pnpm --filter soroban-guard readme:images` after a recorded result
 * changes; tests/unit/readme-images.test.ts fails until the committed files
 * match what this draws.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CheckResult } from "../src/core/types.ts";
import { heroSvg, type RecordedSummary, resultsSvg } from "./readme-svg.ts";

const RESULTS = new URL("../../web/src/data/results/", import.meta.url);
const OUT = new URL("../../../docs/readme/", import.meta.url);

/** The recorded tokens, in the order the README lists them. */
const TOKENS = ["set", "ozpt", "test", "xlm"] as const;

interface Recorded {
	readonly contractId: string;
	readonly summary: RecordedSummary;
	readonly results: CheckResult[];
}

function recorded(name: string): Recorded {
	return JSON.parse(readFileSync(new URL(`${name}.json`, RESULTS), "utf8"));
}

/** Every README image, by file name. */
export function readmeImages(): Record<string, string> {
	const set = recorded("set");
	return {
		"hero.svg": heroSvg(set.results, set.contractId),
		"results.svg": resultsSvg(
			TOKENS.map((name) => {
				const run = recorded(name);
				return {
					name,
					summary: run.summary,
					failing: run.results
						.filter((result) => result.status === "FAIL")
						.map((result) => result.id.replace(/^sep41-/, "")),
				};
			}),
		),
	};
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	mkdirSync(OUT, { recursive: true });
	for (const [file, svg] of Object.entries(readmeImages())) {
		writeFileSync(new URL(file, OUT), svg);
		console.log(`wrote ${fileURLToPath(new URL(file, OUT))}`);
	}
}
