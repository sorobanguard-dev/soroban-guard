/**
 * The README's pictures, drawn as SVG from real data.
 *
 * Every number and line comes from a recorded run, and the hero is drawn
 * with the CLI's own progress and report renderers, so its lines are the
 * tool's own words for that run. Images are self-contained
 * dark cards: they read the same on GitHub's light and dark themes and on
 * npmjs.com, where external fonts and scripts never load.
 */
import { createCliProgress, shortCheckId } from "../src/cli-progress.ts";
import { renderPretty } from "../src/core/pretty.ts";
import { exitCodeFor } from "../src/core/report.ts";
import type { CheckResult } from "../src/core/types.ts";

const COLOR = {
	page: "#0b0b0c",
	panel: "#131517",
	border: "#25282c",
	text: "#e6e6e6",
	dim: "#8d8f94",
	faint: "#3a3e43",
	amber: "#f2a516",
	pass: "#3ddc84",
	fail: "#ff6b6b",
	blue: "#7aa7ff",
} as const;

const MONO =
	"ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";
const SANS =
	"-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";

/** The CLI's SGR codes (see core/ansi.ts) as fills. */
const SGR_FILL: Readonly<Record<string, string>> = {
	"31": COLOR.fail,
	"32": COLOR.pass,
	"33": COLOR.amber,
	"34": COLOR.blue,
	"90": COLOR.dim,
};

/**
 * Text and double-quoted attribute content. XML 1.0 forbids most control
 * characters outright, so they are dropped rather than escaped.
 */
function esc(text: string): string {
	return (
		text
			// biome-ignore lint/suspicious/noControlCharactersInRegex: the bytes XML forbids
			.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;")
			.replaceAll('"', "&quot;")
	);
}

function svgOpen(width: number, height: number, label: string): string {
	return `<svg xmlns="http://www.w3.org/2000/svg" width="100%" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(label)}" xml:space="preserve"><title>${esc(label)}</title>`;
}

/**
 * One terminal line with SGR colour codes as styled tspans. Other escape
 * sequences (cursor moves, line clears, hyperlinks) have no picture to
 * draw, so they are dropped.
 */
export function ansiLine(line: string): string {
	let fill: string | undefined;
	let bold = false;
	let dim = false;
	let out = "";
	let last = 0;
	const emit = (text: string): void => {
		if (text === "") return;
		const attrs = [
			fill === undefined ? undefined : `fill="${fill}"`,
			bold ? 'font-weight="700"' : undefined,
			dim && fill === undefined ? `fill="${COLOR.dim}"` : undefined,
		].filter((attr) => attr !== undefined);
		out +=
			attrs.length === 0
				? esc(text)
				: `<tspan ${attrs.join(" ")}>${esc(text)}</tspan>`;
	};
	const escapes =
		// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escapes are the input
		/\u001B\[([0-?]*)[ -/]*([@-~])|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\|$)|\r/g;
	for (const match of line.matchAll(escapes)) {
		emit(line.slice(last, match.index));
		last = match.index + match[0].length;
		if (match[2] !== "m" || !/^[\d;]*$/.test(match[1] ?? "")) continue;
		for (const code of (match[1] ?? "").split(";")) {
			const value = code === "" ? 0 : Number(code);
			if (value === 0) {
				fill = undefined;
				bold = false;
				dim = false;
			} else if (value === 1) bold = true;
			else if (value === 2) dim = true;
			else if (value === 22) {
				bold = false;
				dim = false;
			} else if (value === 39) fill = undefined;
			else fill = SGR_FILL[String(value)] ?? fill;
		}
	}
	emit(line.slice(last));
	return out;
}

/** The progress lines the CLI writes for a finished run, in order. */
function progressLines(results: readonly CheckResult[]): string[] {
	let written = "";
	const progress = createCliProgress(
		results,
		{
			columns: 100,
			write: (chunk: string) => {
				written += chunk;
				return true;
			},
		},
		{ interactive: false, color: true },
	);
	results.forEach((result, index) => {
		progress.check({
			kind: "finished",
			result,
			completed: index + 1,
			total: results.length,
		});
	});
	progress.stop();
	return written.split("\n").filter((line) => line !== "");
}

/**
 * The hero: a signed run as the terminal shows it. The command, the
 * signed-run notice, one progress line per check, then the compact report,
 * appearing in that order once when the image loads. Renderers without
 * animation, and readers who reduce motion, get the finished frame.
 */
export function heroSvg(
	results: readonly CheckResult[],
	contractId: string,
): string {
	const report = renderPretty({
		standard: "SEP-41",
		contractId,
		results,
		color: true,
		width: 78,
		compact: {
			label: shortCheckId,
			highlightIds: ["sep41-transfer", "sep41-transfer_from", "sep41-burn"],
		},
	})
		.replace(/\n+$/, "")
		.split("\n");
	// Who signed, read from which writes settled: the holder signs
	// transfer, approve and burn; the spender signs the two `_from` spends.
	const settled = (pattern: RegExp) =>
		results.some(
			(result) =>
				pattern.test(result.id) && result.evidence?.txHash !== undefined,
		);
	const holder = settled(/^sep41-(transfer|approve|burn)$/);
	const spender = settled(/^sep41-(transfer_from|burn_from)$/);
	const signed = holder || spender;
	// The CLI's own mode line (src/cli.ts).
	const mode = holder
		? spender
			? "signed run: holder and spender keys"
			: "signed run: holder key"
		: spender
			? "signed run: spender key"
			: "read-only run: no signing keys; writes report UNVERIFIABLE";
	const passed = results.filter((result) => result.status === "PASS").length;
	const label = `A ${signed ? "signed" : "read-only"} soroban-guard run on Stellar Testnet: ${passed} of ${results.length} checks passed, exit ${exitCodeFor(results)}`;
	const lines: { body: string; delay: number }[] = [
		{
			body: `<tspan fill="${COLOR.dim}">$</tspan> npx soroban-guard ${esc(contractId)}`,
			delay: 150,
		},
		{
			body: `<tspan fill="${COLOR.dim}">${mode}</tspan>`,
			delay: 650,
		},
		...progressLines(results).map((line, index) => ({
			body: ansiLine(line),
			delay: 950 + index * 110,
		})),
		...report.map((line, index) => ({
			body: ansiLine(line),
			delay: 950 + results.length * 110 + 300 + index * 70,
		})),
	];
	const width = 780;
	const top = 46;
	const lineHeight = 21;
	const height = top + 14 + lines.length * lineHeight + 18;
	const rows = lines
		.map(
			({ body, delay }, index) =>
				`<text class="l" x="26" y="${top + 14 + (index + 1) * lineHeight - 5}" style="animation-delay:${delay}ms">${body}</text>`,
		)
		.join("");
	// Lines are visible by default; only a reader whose renderer runs
	// animations and who has not asked for reduced motion sees them arrive.
	return `${svgOpen(width, height, label)}<style>
text{font-family:${MONO};font-size:13.5px;fill:${COLOR.text};white-space:pre}
@media (prefers-reduced-motion: no-preference){.l{animation:in 320ms cubic-bezier(0.23,1,0.32,1) both}}
@keyframes in{from{opacity:.6;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}
</style><rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="${COLOR.page}" stroke="${COLOR.border}"/><circle cx="24" cy="22" r="5" fill="${COLOR.faint}"/><circle cx="42" cy="22" r="5" fill="${COLOR.faint}"/><circle cx="60" cy="22" r="5" fill="${COLOR.faint}"/><text x="${width / 2}" y="26" text-anchor="middle" style="font-family:${SANS};font-size:12px;fill:${COLOR.dim}">soroban-guard · ${signed ? "signed" : "read-only"} run on Stellar Testnet</text><line x1="0" y1="${top - 2}" x2="${width}" y2="${top - 2}" stroke="${COLOR.border}"/>${rows}</svg>\n`;
}

const LABELS: Readonly<Record<string, string>> = {
	set: "Soroban Example Token (SET)",
	ozpt: "OpenZeppelin Pausable Token (OZPT)",
	test: "Custom-asset SAC (TEST)",
	xlm: "Native XLM (SAC)",
};

export interface RecordedSummary {
	readonly total: number;
	readonly pass: number;
	readonly fail: number;
	readonly unverifiable: number;
	readonly skipped: number;
	readonly notImplemented: number;
}

/** Each verdict's share of a run, in the order the bar draws them. */
function verdicts(summary: RecordedSummary) {
	return [
		{ count: summary.pass, word: "pass", fill: COLOR.pass },
		{ count: summary.fail, word: "fail", fill: COLOR.fail },
		{ count: summary.unverifiable, word: "unverifiable", fill: COLOR.amber },
		{ count: summary.skipped, word: "skipped", fill: COLOR.dim },
		{
			count: summary.notImplemented,
			word: "not implemented",
			fill: COLOR.faint,
		},
	].filter(({ count, word }) => count > 0 || word === "pass");
}

/** One bar per recorded token, split by verdict. */
export function resultsSvg(
	reports: readonly {
		name: string;
		summary: RecordedSummary;
		/** Short ids of the checks that failed, when the caller has them. */
		failing?: readonly string[];
	}[],
): string {
	const width = 780;
	const left = 26;
	const right = width - 26;
	const rowHeight = 72;
	const top = 58;
	const height = top + reports.length * rowHeight + 12;
	const barWidth = right - left;
	const rows = reports
		.map(({ name, summary, failing }, index) => {
			const y = top + index * rowHeight;
			const parts = verdicts(summary);
			let x = left;
			const bar =
				summary.total > 0
					? parts
							.filter(({ count }) => count > 0)
							.map(({ count, fill }) => {
								const start = Math.min(x, right - 2);
								const end = Math.min(
									x + (count / summary.total) * barWidth,
									right,
								);
								x = end;
								const width = Math.max(end - start - 3, 2);
								return `<rect x="${start}" y="${y + 24}" width="${Math.min(width, right - start)}" height="8" rx="4" fill="${fill}"/>`;
							})
							.join("")
					: "";
			const counts = parts
				.map(({ count, word }) => `${count} ${word}`)
				.join(" · ");
			const note =
				failing !== undefined && failing.length > 0
					? `fails ${failing.join(" and ")}`
					: undefined;
			return `<text class="t" x="${left}" y="${y + 14}">${esc(LABELS[name] ?? name)}</text><text class="c" x="${right}" y="${y + 14}" text-anchor="end">${esc(counts)}</text>${bar}${note === undefined ? "" : `<text class="s" x="${left}" y="${y + 52}">${esc(note)}</text>`}`;
		})
		.join("");
	const totals = new Set(reports.map(({ summary }) => summary.total));
	const each =
		totals.size === 1 ? `${reports[0]?.summary.total} CHECKS EACH` : "";
	const verb = (word: string): string =>
		word === "pass" ? "passed" : word === "fail" ? "failed" : word;
	const label = `Recorded Testnet runs. ${reports
		.map(
			({ name, summary }) =>
				`${LABELS[name] ?? name}: ${verdicts(summary)
					.map(({ count, word }) => `${count} ${verb(word)}`)
					.join(", ")} of ${summary.total}.`,
		)
		.join(" ")}`;
	return `${svgOpen(width, height, label)}<style>
text{font-family:${SANS};fill:${COLOR.text}}
.h{font-size:12px;fill:${COLOR.dim};letter-spacing:.06em}
.t{font-size:14.5px;font-weight:600}
.c{font-family:${MONO};font-size:13px}
.s{font-size:12px;fill:${COLOR.dim}}
</style><rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="${COLOR.page}" stroke="${COLOR.border}"/><text class="h" x="${left}" y="32">SIGNED RUNS ON STELLAR TESTNET</text><text class="h" x="${right}" y="32" text-anchor="end">${each}</text>${rows}</svg>\n`;
}
