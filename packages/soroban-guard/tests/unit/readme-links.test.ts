import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { absoluteLinks } from "../../scripts/readme-links.ts";

/**
 * The published README: npmjs.com resolves a relative link against the
 * package, where `docs/` and `CONTRIBUTING.md` do not exist, so every
 * repository path must point at GitHub and nothing else may move.
 */
const REPO = "https://github.com/o/r/blob/main/";
// A blob URL serves a GitHub page, which an <img> cannot display; images
// need the raw file.
const RAW = "https://raw.githubusercontent.com/o/r/main/";

describe("absoluteLinks", () => {
	it("points repository paths at GitHub", () => {
		expect(absoluteLinks("[ref](docs/check-reference.md)", REPO, RAW)).toEqual({
			text: `[ref](${REPO}docs/check-reference.md)`,
			changed: 1,
		});
	});

	it("drops a leading ./", () => {
		expect(absoluteLinks("[c](./CONTRIBUTING.md)", REPO, RAW).text).toBe(
			`[c](${REPO}CONTRIBUTING.md)`,
		);
	});

	it("points Markdown images at the raw file", () => {
		expect(absoluteLinks("![hero](docs/readme/hero.svg)", REPO, RAW).text).toBe(
			`![hero](${RAW}docs/readme/hero.svg)`,
		);
	});

	it("points a linked image at the raw file and its link at GitHub", () => {
		expect(
			absoluteLinks("[![results](docs/r.svg)](docs/usage.md)", REPO, RAW),
		).toEqual({
			text: `[![results](${RAW}docs/r.svg)](${REPO}docs/usage.md)`,
			changed: 2,
		});
	});

	it("points a relative HTML img src at the raw file", () => {
		expect(
			absoluteLinks('<img src="docs/readme/checks.svg" alt="c">', REPO, RAW),
		).toEqual({
			text: `<img src="${RAW}docs/readme/checks.svg" alt="c">`,
			changed: 1,
		});
		const absolute = '<img src="https://x.dev/y.svg" alt="y">';
		expect(absoluteLinks(absolute, REPO, RAW).text).toBe(absolute);
	});

	it("points a relative HTML href at GitHub and leaves the rest alone", () => {
		expect(
			absoluteLinks(
				'<a href="docs/usage.md">Docs</a> <a href="#quickstart">Q</a> <a href="https://x.dev">X</a> <a href="mailto:a@b.c">M</a>',
				REPO,
				RAW,
			),
		).toEqual({
			text: `<a href="${REPO}docs/usage.md">Docs</a> <a href="#quickstart">Q</a> <a href="https://x.dev">X</a> <a href="mailto:a@b.c">M</a>`,
			changed: 1,
		});
	});

	it("leaves absolute, anchor and mailto links alone", () => {
		const readme =
			"[a](https://x.dev) [b](http://x.dev) [c](#usage) [d](mailto:a@b.c)";
		expect(absoluteLinks(readme, REPO, RAW)).toEqual({
			text: readme,
			changed: 0,
		});
	});

	it("counts every rewrite in a document", () => {
		const readme = "[a](one.md) and [b](two.md#part) and [c](#local)";
		const { text, changed } = absoluteLinks(readme, REPO, RAW);
		expect(changed).toBe(2);
		expect(text).toBe(
			`[a](${REPO}one.md) and [b](${REPO}two.md#part) and [c](#local)`,
		);
	});

	it("leaves tel:, data: and protocol-relative targets alone", () => {
		const readme =
			'[t](tel:+1) ![d](data:image/png;base64,AA) ![p](//cdn.x/a.png) <a href="tel:+1">t</a> <img src="//cdn.x/b.png">';
		expect(absoluteLinks(readme, REPO, RAW)).toEqual({
			text: readme,
			changed: 0,
		});
	});

	it("leaves no relative reference in the real README", () => {
		const readme = readFileSync(
			new URL("../../../../README.md", import.meta.url),
			"utf8",
		);
		const { text } = absoluteLinks(readme, REPO, RAW);
		const relative = [
			...text.matchAll(/\]\((?!https?:|#|mailto:)([^)]+)\)/g),
			...text.matchAll(
				/\b(?:href|src)=["'](?!https?:|#|mailto:)([^"']+)["']/gi,
			),
			...text.matchAll(/^\s*\[[^\]]+\]:\s*(?!https?:|#)(\S+)/gm),
		].map((match) => match[1]);
		expect(relative).toEqual([]);
	});
});
