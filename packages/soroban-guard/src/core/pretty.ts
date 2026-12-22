import { displayWidth, padVisible, style, terminalText } from "./ansi.ts";
import { evidenceLines } from "./report.ts";
import { reportOverview } from "./report-overview.ts";
import {
	type CheckResult,
	countByStatus,
	LAYER_ORDER,
	STATUS_GLYPH,
} from "./types.ts";
import { VERDICT_COLOR } from "./verdict-color.ts";

export interface PrettyInput {
	readonly standard: string;
	readonly contractId: string;
	readonly results: readonly CheckResult[];
	readonly color: boolean;
	/** Terminal columns. Long prose wraps to this rather than the terminal's
	 * own wrapping, which breaks mid-word and ignores indentation. */
	readonly width: number;
	readonly compact?: {
		readonly label: (id: string) => string;
		readonly highlightIds: readonly string[];
	};
}

/**
 * Cut a long token into chunks no wider than `room`.
 *
 * Width is display columns — the same measure `visibleWidth` and the
 * packing below use — while iteration is by code point, so the cut can
 * never land between an emoji's surrogate halves. Counting points but
 * measuring units would let a chunk of `room` emoji or CJK run double-wide
 * past the margin.
 */
function chunkByWidth(word: string, room: number): string[] {
	const chunks: string[] = [];
	let chunk = "";
	let width = 0;
	for (const point of word) {
		const pointWidth = displayWidth(point);
		if (width + pointWidth > room && chunk !== "") {
			chunks.push(chunk);
			chunk = "";
			width = 0;
		}
		chunk += point;
		width += pointWidth;
	}
	// The loop only pushes a finished chunk, so the tail is still local —
	// without this a 64-char hash would render truncated, silently.
	if (chunk !== "") {
		chunks.push(chunk);
	}
	return chunks;
}

/**
 * Wrap prose to `width`, indenting continuations to `indent`.
 *
 * Done here rather than left to the terminal because the terminal wraps at
 * column zero: a two-line diagnostic would start flush against the left
 * margin and read as a new row rather than a continuation of this one.
 */

function wrap(text: string, width: number, indent: number): readonly string[] {
	const room = Math.max(2, width - indent);
	const pad = " ".repeat(indent);
	const lines: string[] = [];
	let current = "";
	// A token wider than the room has no break point of its own — a 64-char
	// hash or a base64 blob in an SDK diagnostic — so it is cut to fit
	// rather than allowed to run past the terminal and wrap at column zero,
	// which is exactly the ragged left edge this function exists to avoid.
	const words = terminalText(text)
		.trim()
		.split(/\s+/)
		.flatMap((word) =>
			displayWidth(word) <= room ? [word] : chunkByWidth(word, room),
		);
	let currentWidth = 0;
	for (const word of words) {
		const wordWidth = displayWidth(word);
		if (current === "") {
			current = word;
			currentWidth = wordWidth;
		} else if (currentWidth + 1 + wordWidth <= room) {
			current += ` ${word}`;
			currentWidth += 1 + wordWidth;
		} else {
			lines.push(current);
			current = word;
			currentWidth = wordWidth;
		}
	}
	if (current !== "") {
		lines.push(current);
	}
	return lines.map((line, index) => (index === 0 ? line : pad + line));
}

/** Unassessed rows the compact report lists before pointing to --details. */
const UNASSESSED_SHOWN = 3;

/** Characters of a row's text the compact report shows; --details shows all. */
const COMPACT_TEXT_SHOWN = 240;

/** Indent of a transaction hash moved to its own line. */
const HASH_INDENT = 6;

function clip(text: string, limit: number): string {
	const points = Array.from(text);
	return points.length <= limit
		? text
		: `${points.slice(0, limit).join("").trimEnd()}… (use --details for the full text)`;
}

export function renderPretty(input: PrettyInput): string {
	const { color, compact, results } = input;
	const width = Math.max(24, input.width);
	const {
		label,
		exitCode,
		counts,
		findings,
		unassessed,
		passed,
		coverageNote,
	} = reportOverview(results);
	const tone =
		exitCode === 1 ? "red" : exitCode === 0 && passed > 0 ? "green" : "yellow";
	const headline = [label, ...counts, `exit ${exitCode}`].join(" · ");
	const lines = [
		"",
		`  ${style(`${input.standard} Conformance`, "bold", color)}`,
		...wrap(headline, width, 2).map((line, index) =>
			style(index === 0 ? `  ${line}` : line, tone, color),
		),
		...wrap(coverageNote ?? "", width, 2).map((line, index) =>
			index === 0 ? `  ${line}` : line,
		),
		...wrap(`Contract ${input.contractId}`, width, 2).map((line, index) =>
			index === 0 ? `  ${line}` : line,
		),
		"",
	];

	const labelFor = compact?.label ?? ((id: string) => id);
	const shown = (text: string) =>
		compact === undefined ? text : clip(text, COMPACT_TEXT_SHOWN);
	const idWidth = Math.max(
		12,
		...results.map((result) => labelFor(result.id).length),
	);
	const column = 6 + idWidth + 2;
	const stacked = width - column < 24;

	function appendDetail(text: string, indent: number) {
		const [first = "", ...continuation] = wrap(text, width, indent);
		lines.push(
			...[`${" ".repeat(indent)}${first}`, ...continuation].map((line) =>
				style(line, "dim", color),
			),
		);
	}

	// A transaction hash is only useful if it can be copied whole. When it
	// does not fit beside the row's indent, it goes on its own line closer
	// to the margin. Only a terminal too narrow even for that falls back to
	// cutting it.
	function appendEvidence(line: string, indent: number) {
		const hash = /^((?:\w+ )?tx): (\S+)$/.exec(line);
		const label = hash?.[1];
		const value = hash?.[2];
		if (
			label !== undefined &&
			value !== undefined &&
			displayWidth(value) > width - indent &&
			displayWidth(value) <= width - HASH_INDENT
		) {
			appendDetail(`${label}:`, indent);
			appendDetail(value, HASH_INDENT);
			return;
		}
		appendDetail(line, indent);
	}

	function appendRows(
		title: string,
		rows: readonly CheckResult[],
		{ showExpected = true, hidden = 0 } = {},
	) {
		if (rows.length === 0) return;
		lines.push(`  ${style(title, "blue", color)}`);
		for (const result of rows) {
			const glyph = style(
				STATUS_GLYPH[result.status],
				VERDICT_COLOR[result.status],
				color,
			);
			const id = labelFor(result.id);
			const indent = stacked ? 6 : column;
			const [first = "", ...rest] = wrap(shown(result.actual), width, indent);
			if (stacked) {
				const [name = "", ...nameContinuation] = wrap(id, width, indent);
				lines.push(
					`    ${glyph} ${name}`,
					...nameContinuation,
					`${" ".repeat(indent)}${first}`,
					...rest,
				);
			} else {
				lines.push(
					`    ${glyph} ${padVisible(id, idWidth)}  ${first}`,
					...rest,
				);
			}
			if (result.status !== "PASS") {
				if (showExpected) {
					appendDetail(`expected: ${result.expected}`, indent);
				}
				// A settled write that failed, or one skipped because an earlier
				// transaction may still apply, is only chaseable by its hash and
				// ledger. The error is printed below instead: it is the one part
				// that needs clipping in compact mode.
				for (const line of evidenceLines(result.evidence, {
					includeError: false,
				})) {
					appendEvidence(line, indent);
				}
				// The cause of a SKIPPED row lives only here: its `actual` is the
				// runner's generic "check did not complete".
				if (result.evidence.error !== undefined) {
					appendDetail(`error: ${shown(result.evidence.error)}`, indent);
				}
			}
		}
		if (hidden > 0) {
			lines.push(
				`    ${style(`and ${hidden} more (use --details)`, "dim", color)}`,
			);
		}
		lines.push("");
	}

	if (compact === undefined) {
		for (const layer of LAYER_ORDER) {
			const rows = results.filter((result) => result.layer === layer);
			appendRows(
				`${layer} (${countByStatus(rows, "PASS")}/${rows.length})`,
				rows,
			);
		}
	} else {
		appendRows("Findings", findings);
		appendRows("Unassessed checks", unassessed.slice(0, UNASSESSED_SHOWN), {
			showExpected: false,
			hidden: Math.max(0, unassessed.length - UNASSESSED_SHOWN),
		});

		if (exitCode === 0) {
			const highlights = results.filter(
				(result) =>
					result.status === "PASS" && compact.highlightIds.includes(result.id),
			);
			appendRows("Evidence", highlights);
			if (highlights.length > 0) {
				lines.push(
					...wrap(
						"Balance and allowance changes are in base units.",
						width,
						2,
					).map((line, index) => (index === 0 ? `  ${line}` : line)),
					"",
				);
			}
		}
		if (results.length > 0) lines.push("  Use --details for every check.", "");
	}
	return lines.join("\n");
}
