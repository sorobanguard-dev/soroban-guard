/**
 * The element ids `Checker.astro` renders, `checker.ts` looks up, and the
 * lazy loader needs before the checker exists.
 *
 * One map rather than three copies: the component uses these values in its
 * markup, the page script looks each one up by name, and
 * `tests/checker-ids.test.ts` reads the component and fails if a required
 * id stops being rendered, so a rename cannot break /run only at runtime,
 * where nothing but a browser would see it.
 *
 * `section` is the scroll anchor the loader watches, not a control:
 * `run-button` is the button. `getElementById("run")` would find the
 * section and cast it to a button, leaving the control permanently
 * disabled without ever throwing.
 */
export const REQUIRED_IDS = {
	section: "run",
	form: "run-form",
	contract: "contract",
	contractError: "contract-error",
	spender: "spender",
	spenderError: "spender-error",
	connect: "connect",
	runButton: "run-button",
	walletState: "wallet-state",
	report: "report",
	progress: "progress",
	rows: "rows",
	overview: "report-overview",
	summary: "summary",
	summaryMeta: "summary-meta",
	highlights: "report-highlights",
	copyMarkdown: "copy-md",
	copyJson: "copy-json",
	useDemo: "use-demo",
	faucet: "faucet",
} as const;
