/**
 * Turning results into the two things a caller acts on: text for a human,
 * and an exit code for a machine. Both are pure functions over
 * `CheckResult[]` — nothing here prints, writes, or exits, so the CLI owns
 * every side effect and both are testable without a terminal.
 *
 * The exit code is the load-bearing half. It is tri-state on purpose: a run
 * that could not reach the network must not be indistinguishable from a
 * contract that violated the spec.
 */
import { terminalText } from "./ansi.ts";
import {
	type CheckResult,
	type CheckStatus,
	type Evidence,
	LAYER_ORDER,
	STATUS_GLYPH,
} from "./types.ts";

export interface ReportInput {
	readonly standard: string;
	readonly contractId: string;
	readonly results: readonly CheckResult[];
}

/**
 * Evidence a reader needs to chase a non-PASS row: the transaction it
 * settled as, the ledger it landed in, and the same receipt for a second,
 * confirming write. The error is opt-out because the pretty renderer
 * prints it itself, clipped and wrapped; the text renderer takes it here.
 * Order matches the markdown report (tx, ledger, confirmation, error).
 */
export function evidenceLines(
	evidence: Evidence,
	{ includeError = true }: { readonly includeError?: boolean } = {},
): readonly string[] {
	const lines: string[] = [];
	if (evidence.txHash !== undefined && evidence.txHash !== "") {
		lines.push(`tx: ${evidence.txHash}`);
	}
	if (evidence.ledger !== undefined) {
		lines.push(`ledger: ${evidence.ledger}`);
	}
	if (evidence.setupTxHash !== undefined && evidence.setupTxHash !== "") {
		lines.push(`setup tx: ${evidence.setupTxHash}`);
	}
	if (evidence.setupLedger !== undefined) {
		lines.push(`setup ledger: ${evidence.setupLedger}`);
	}
	if (evidence.confirmTxHash !== undefined && evidence.confirmTxHash !== "") {
		lines.push(`confirm tx: ${evidence.confirmTxHash}`);
	}
	if (evidence.confirmLedger !== undefined) {
		lines.push(`confirm ledger: ${evidence.confirmLedger}`);
	}
	if (evidence.confirmAfter !== undefined) {
		lines.push(`confirm after: ${JSON.stringify(evidence.confirmAfter)}`);
	}
	if (includeError && evidence.error !== undefined) {
		lines.push(`error: ${evidence.error}`);
	}
	return lines;
}

/**
 * Render a terminal report. Pure function — takes results, returns text,
 * prints nothing. Non-passing checks print their expectation, evidence and
 * diagnostic on indented follow-ups. The CHECKS.md emitter shares this
 * shape.
 */
export function renderReport(input: ReportInput): string {
	const lines = [`${input.standard} Conformance — ${input.contractId}`, ""];
	for (const result of input.results) {
		lines.push(
			`  ${STATUS_GLYPH[result.status]} ${result.id}  ${terminalText(result.actual)}`,
		);
		if (result.status !== "PASS") {
			lines.push(`    expected: ${terminalText(result.expected)}`);
			for (const line of evidenceLines(result.evidence)) {
				lines.push(`    ${terminalText(line)}`);
			}
		}
	}
	const count = (status: CheckStatus): number =>
		input.results.filter((result) => result.status === status).length;
	lines.push(
		"",
		`${count("PASS")} pass, ${count("FAIL")} fail, ${count("SKIPPED")} skipped, ` +
			`${count("UNVERIFIABLE")} unverifiable, ${count("NOT_IMPLEMENTED")} not implemented ` +
			`(${input.results.length} checks)`,
	);
	const layerParts: string[] = [];
	for (const layer of LAYER_ORDER) {
		const inLayer = input.results.filter((result) => result.layer === layer);
		if (inLayer.length > 0) {
			const layerPassed = inLayer.filter(
				(result) => result.status === "PASS",
			).length;
			layerParts.push(`${layer} ${layerPassed}/${inLayer.length} pass`);
		}
	}
	if (layerParts.length > 0) {
		lines.push(`by layer: ${layerParts.join(" · ")}`);
	}
	return lines.join("\n");
}

/**
 * Tri-state exit code. 0 means verified conformant, 1 means verified
 * violation, 2 means unknown — the run itself failed or nothing conclusive
 * was established. Collapsing these (e.g. exiting 1 for SKIPPED) makes the
 * exit code lie about which of the three happened.
 */
export function exitCodeFor(results: readonly CheckResult[]): number {
	if (results.length === 0) {
		return 2;
	}
	if (results.some((result) => result.status === "FAIL")) {
		return 1;
	}
	if (
		results.some(
			(result) =>
				result.status === "NOT_IMPLEMENTED" &&
				result.requirement === "required",
		)
	) {
		return 1;
	}
	if (
		results.some(
			(result) =>
				result.status === "SKIPPED" || result.status === "UNVERIFIABLE",
		)
	) {
		return 2;
	}
	return 0;
}

/**
 * The RPC endpoint as it may appear in a persisted report.
 *
 * Hosted providers put API keys in the path or query string, and some
 * endpoints carry `user:pass@` credentials — while the md report is meant
 * to be committed and the json one to travel through CI artifacts. The
 * origin identifies the network; everything after it is redacted rather
 * than reproduced.
 */
export function publicRpcUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return "<unparseable>";
	}
	if (
		url.pathname === "/" &&
		url.search === "" &&
		url.username === "" &&
		url.password === ""
	) {
		return url.origin;
	}
	return `${url.origin}/…`;
}

/**
 * Remove an RPC URL from text that is about to be printed.
 *
 * The SDK quotes the endpoint it could not use, and an endpoint can carry a
 * key in its userinfo, path or query. The raw string and its normalized
 * forms are replaced with the same redacted form the report uses, longest
 * first so a full href is not left half-replaced.
 */
export function redactRpcUrl(text: string, raw: string): string {
	const safe = publicRpcUrl(raw);
	const forms = new Set([raw]);
	try {
		const url = new URL(raw);
		forms.add(url.href);
		forms.add(`${url.origin}${url.pathname}${url.search}${url.hash}`);
	} catch {
		// An unparseable value has no normalized form; the raw string is all
		// there is to remove.
	}
	let out = text;
	for (const form of [...forms].sort((a, b) => b.length - a.length)) {
		if (form === "" || form === safe) {
			continue;
		}
		out = out.split(form).join(safe);
	}
	return out;
}
