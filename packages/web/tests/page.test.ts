import type { CheckResult } from "soroban-guard/src/core/types.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEMO_CONTRACT } from "../src/data/demo.ts";
import { WALLET_URL } from "../src/data/links.ts";
import { REQUIRED_IDS } from "../src/scripts/checker-ids.ts";
import type { Cleanup, RunOutcome } from "../src/scripts/run.ts";

/**
 * The page's own handlers, clicked in order: what the next request is held
 * to after a status check or a faucet claim, and what happens to the
 * temporary account's key when Run is pressed with a cleanup still owed.
 * The page script reads its elements on import, so each test builds a
 * document of stand-ins first; the wallet and the network are stubbed one
 * layer down, in `run.ts` and `freighter.ts`.
 */
vi.mock("../src/scripts/freighter.ts", async (importActual) => ({
	...(await importActual<typeof import("../src/scripts/freighter.ts")>()),
	connect: vi.fn(async () => WALLET),
	isFreighterInstalled: vi.fn(async () => true),
	walletNetwork: vi.fn(async () => ({
		network: "TESTNET",
		networkPassphrase: "Test SDF Network ; September 2015",
	})),
	freighterSigner: vi.fn(),
}));
vi.mock("../src/scripts/run.ts", async (importActual) => ({
	...(await importActual<typeof import("../src/scripts/run.ts")>()),
	runChecks: vi.fn(),
	inspectTarget: vi.fn(),
	tokenBalance: vi.fn(),
	claimDemoTokens: vi.fn(),
	transactionStatus: vi.fn(),
	spendableXlm: vi.fn(),
}));

const WALLET = "GAFD36WZNOJ4NBHB25QL6XRU2OYNIQC3IEUAXPIQ7FVDYLJE5H5ZVQ5G";
const HASH = "ef".repeat(32);

/** Where focus is, as the page's `document.activeElement` sees it. */
let activeElement: Stand | undefined;

/** An element as far as the page script uses one. */
class Stand {
	readonly attributes = new Map<string, string>();
	readonly listeners = new Map<string, ((event: unknown) => unknown)[]>();
	readonly dataset: Record<string, string> = {};
	children: unknown[] = [];
	disabled = false;
	hidden = false;
	value = "";
	className = "";
	type = "";
	id = "";
	title = "";
	href = "";
	rel = "";
	target = "";
	#text = "";
	get textContent(): string {
		return this.#text;
	}
	/** As in the DOM, setting the text replaces the children. */
	set textContent(text: string) {
		this.#text = text;
		this.children = [];
	}
	setAttribute(name: string, value: string): void {
		this.attributes.set(name, value);
	}
	removeAttribute(name: string): void {
		this.attributes.delete(name);
	}
	addEventListener(type: string, listener: (event: unknown) => unknown): void {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
	}
	dispatchEvent(event: { type: string }): boolean {
		for (const listener of this.listeners.get(event.type) ?? []) {
			void listener(event);
		}
		return true;
	}
	append(...nodes: unknown[]): void {
		this.children.push(...nodes);
	}
	replaceChildren(...nodes: unknown[]): void {
		this.children = nodes;
	}
	/** The browser moves focus here, as `document.activeElement` reports. */
	focus(): void {
		activeElement = this;
	}
	/** Selects a field's contents, as the copy fallback does. */
	select(): void {}
	removed = false;
	remove(): void {
		this.removed = true;
	}
	style: Record<string, string> = {};
	/** Run every listener for `type` to the end. */
	async fire(type: string): Promise<void> {
		// As in a browser: a hidden or disabled control does not receive the
		// click, so a handler's guard cannot be the only thing holding it.
		if (this.hidden || this.disabled) {
			return;
		}
		await Promise.all(
			(this.listeners.get(type) ?? []).map((listener) =>
				listener({ type, preventDefault() {} }),
			),
		);
	}
}

describe("the stand-in element", () => {
	it("delivers no click to a hidden or disabled control", async () => {
		for (const state of ["hidden", "disabled"] as const) {
			const control = new Stand();
			control[state] = true;
			const listener = vi.fn();
			control.addEventListener("click", listener);
			await control.fire("click");
			expect(listener, state).not.toHaveBeenCalled();
		}
	});
});

let elements: Map<string, Stand>;
const element = (id: string): Stand => {
	const found = elements.get(id);
	if (found === undefined) {
		throw new Error(`no stand-in for ${id}`);
	}
	return found;
};

/** The button the cleanup report offers, when it offers one. */
const retryButton = (): Stand | undefined =>
	element("progress").children.find(
		(child): child is Stand => child instanceof Stand,
	);

/** Press the cleanup's button, which must be on offer. */
async function pressRetry(): Promise<void> {
	const button = retryButton();
	if (button === undefined) {
		throw new Error("the cleanup offers no button");
	}
	await button.fire("click");
}

let run: typeof import("../src/scripts/run.ts");

beforeEach(async () => {
	// The same map the page renders and the script looks up, so a rename
	// cannot leave this test building stand-ins for ids nothing uses.
	elements = new Map(
		Object.values(REQUIRED_IDS).map((id) => [id, new Stand()]),
	);
	activeElement = undefined;
	const documentListeners = new Map<string, ((event: unknown) => unknown)[]>();
	vi.stubGlobal("document", {
		getElementById: (id: string) => elements.get(id) ?? null,
		createElement: () => new Stand(),
		get activeElement() {
			return activeElement;
		},
		body: new Stand(),
		addEventListener(type: string, listener: (event: unknown) => unknown) {
			documentListeners.set(type, [
				...(documentListeners.get(type) ?? []),
				listener,
			]);
		},
		dispatchEvent(event: { type: string }) {
			for (const listener of documentListeners.get(event.type) ?? []) {
				void listener(event);
			}
			return true;
		},
	});
	vi.resetModules();
	run = await import("../src/scripts/run.ts");
	vi.mocked(run.spendableXlm).mockResolvedValue(10_000_000_000n);
	vi.mocked(run.tokenBalance).mockResolvedValue(100n);
	vi.mocked(run.inspectTarget).mockResolvedValue({
		kind: "native",
		stellarAsset: false,
	});
	await import("../src/scripts/checker.ts");
	element("contract").value = DEMO_CONTRACT;
	await element("connect").fire("click");
});

afterEach(() => {
	vi.unstubAllGlobals();
	// `resetModules` rebuilds the mocked modules for the next test; clearing
	// the call history as well keeps each test's own, whatever that does.
	vi.clearAllMocks();
	vi.restoreAllMocks();
});

/** A run whose cleanup waits on `HASH`; its status check answers `next`. */
function owing(next: () => Promise<Cleanup>, settledThrough = 130): RunOutcome {
	return {
		results: [],
		exitCode: 0,
		settledThrough,
		cleanup: {
			failed: `the transfer back could not be confirmed. Transaction ${HASH} may still apply.`,
			pendingTxHash: HASH,
			settledThrough,
			retry: next,
		},
	};
}

const submit = () => element("run-form").fire("submit");
const floorOfRun = (call: number) =>
	vi.mocked(run.runChecks).mock.calls[call]?.[0].minLedger;

it("leads with a finding and links to its row and evidence", async () => {
	const finding: CheckResult = {
		id: "sep41-transfer",
		clause: "SEP-41 §transfer",
		layer: "behavior",
		requirement: "required",
		status: "FAIL",
		expected: "Both balances change by 1 base unit.",
		actual: "The recipient received 2 base units.",
		evidence: {
			before: { recipient: "0" },
			after: { recipient: "2" },
			txHash: HASH,
			ledger: 123,
		},
		durationMs: 8,
	};
	vi.mocked(run.runChecks).mockResolvedValueOnce({
		results: [
			{ ...finding, id: "sep41-burn", status: "UNVERIFIABLE" },
			finding,
		],
		exitCode: 1,
	});

	await submit();

	expect(element("report-overview").hidden).toBe(false);
	expect(element("summary").textContent).toBe("Nonconformant");
	expect(element("summary-meta").textContent).toContain(
		"1 finding · 1 unassessed · exit 1",
	);
	expect(element("report-highlights").children).toHaveLength(2);
	const highlight = element("report-highlights").children[0] as Stand;
	expect(highlight.children[0]).toMatchObject({ href: "#live-check-transfer" });
	const row = element("rows").children[1] as Stand;
	expect(row.id).toBe("live-check-transfer");
	const details = row.children[3] as Stand;
	const drawer = row.children[4] as Stand;
	await details.fire("click");
	expect(details.attributes.get("aria-expanded")).toBe("true");
	expect(drawer.hidden).toBe(false);
	const evidence = drawer.children[0] as Stand;
	expect(
		evidence.children.map((child) => (child as Stand).textContent),
	).toContain("0 → 2");
});

it("shows the confirming approval's transaction, ledger and state", async () => {
	const confirm = "ab".repeat(32);
	const result: CheckResult = {
		id: "sep41-approve",
		clause: "SEP-41 §approve",
		layer: "behavior",
		requirement: "required",
		status: "PASS",
		expected: "approve sets the spender's allowance to the given amount",
		actual: "allowance is 2 after approving 2 over 1",
		evidence: {
			before: { allowance: "0" },
			after: { allowance: "1" },
			txHash: HASH,
			ledger: 123,
			confirmTxHash: confirm,
			confirmLedger: 124,
			confirmAfter: { allowance: "2" },
		},
		durationMs: 8,
	};
	vi.mocked(run.runChecks).mockResolvedValueOnce({
		results: [result],
		exitCode: 0,
	});

	await submit();

	const row = element("rows").children[0] as Stand;
	await (row.children[3] as Stand).fire("click");
	const evidence = (row.children[4] as Stand).children[0] as Stand;
	const cells = evidence.children.filter(
		(child): child is Stand => child instanceof Stand,
	);
	const link = cells
		.flatMap((cell) => cell.children)
		.find(
			(child): child is Stand =>
				child instanceof Stand && child.href.includes(confirm),
		);
	expect(link?.href).toBe(
		`https://stellar.expert/explorer/testnet/tx/${confirm}`,
	);
	expect(cells.map((cell) => cell.textContent)).toContain("CONFIRM LEDGER");
	expect(cells.map((cell) => cell.textContent)).toContain("124");
	expect(cells.map((cell) => cell.textContent)).toContain(
		"allowance (confirm after, base units)",
	);
	expect(cells.map((cell) => cell.textContent)).toContain("2");
});

it("shows the setup approval's transaction and ledger", async () => {
	const setup = "cd".repeat(32);
	const result: CheckResult = {
		id: "sep41-transfer_from",
		clause: "SEP-41 §transfer_from",
		layer: "behavior",
		requirement: "required",
		status: "PASS",
		expected: "transfer_from moves the amount and draws down the allowance",
		actual: "moved 1 and drew the allowance down to 0",
		evidence: {
			before: { allowance: "1" },
			after: { allowance: "0" },
			setupTxHash: setup,
			setupLedger: 120,
			txHash: HASH,
			ledger: 123,
		},
		durationMs: 8,
	};
	vi.mocked(run.runChecks).mockResolvedValueOnce({
		results: [result],
		exitCode: 0,
	});

	await submit();

	const row = element("rows").children[0] as Stand;
	await (row.children[3] as Stand).fire("click");
	const evidence = (row.children[4] as Stand).children[0] as Stand;
	const cells = evidence.children.filter(
		(child): child is Stand => child instanceof Stand,
	);
	const links = cells
		.flatMap((cell) => cell.children)
		.filter((child): child is Stand => child instanceof Stand)
		.map((link) => link.href);
	expect(links).toContain(
		`https://stellar.expert/explorer/testnet/tx/${setup}`,
	);
	expect(links).toContain(`https://stellar.expert/explorer/testnet/tx/${HASH}`);
	const text = cells.map((cell) => cell.textContent);
	expect(text).toContain("SETUP TRANSACTION");
	expect(text).toContain("SETUP LEDGER");
	expect(text).toContain("120");
});

describe("an invalid field", () => {
	it("points at its own error element and restores its hint when valid", async () => {
		const contract = element("contract");
		contract.value = WALLET;
		await contract.fire("input");
		expect(contract.attributes.get("aria-invalid")).toBe("true");
		expect(contract.attributes.get("aria-describedby")).toBe("contract-error");
		expect(element("contract-error").textContent).toContain(
			"account address (it starts with G)",
		);

		contract.value = DEMO_CONTRACT;
		await contract.fire("input");
		expect(contract.attributes.has("aria-invalid")).toBe(false);
		expect(contract.attributes.get("aria-describedby")).toBe("contract-hint");
		expect(element("contract-error").textContent).toBe("");
	});

	it("does the same for the counterparty on submit", async () => {
		const spender = element("spender");
		spender.value = "not-an-address";
		await submit();
		expect(spender.attributes.get("aria-invalid")).toBe("true");
		expect(spender.attributes.get("aria-describedby")).toBe("spender-error");
		expect(element("spender-error").textContent).toContain(
			"counterparty must be an account address",
		);

		spender.value = "";
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });
		await submit();
		expect(spender.attributes.has("aria-invalid")).toBe(false);
		expect(spender.attributes.get("aria-describedby")).toBe("spender-hint");
		expect(element("spender-error").textContent).toBe("");
	});

	it("clears the counterparty error on valid input without resubmitting", async () => {
		const spender = element("spender");
		spender.value = "not-an-address";
		await submit();
		expect(spender.attributes.get("aria-invalid")).toBe("true");
		expect(element("spender-error").textContent).toContain(
			"counterparty must be an account address",
		);

		// Correcting the field clears the error immediately, no submit needed.
		spender.value = "GDMEI62DG7T56E2CRGHQBK66ZT73ITHV5VMNCUZUQLO53RHUAPVDGCDU";
		await spender.fire("input");
		expect(spender.attributes.has("aria-invalid")).toBe(false);
		expect(spender.attributes.get("aria-describedby")).toBe("spender-hint");
		expect(element("spender-error").textContent).toBe("");
		// The status line repeated the field's error; it goes with it.
		expect(element("wallet-state").textContent).not.toContain(
			"counterparty must be an account address",
		);
		// And a submit now runs the suite.
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });
		await submit();
		expect(run.runChecks).toHaveBeenCalled();
	});

	it("leaves another status message alone when the counterparty is corrected", async () => {
		const spender = element("spender");
		spender.value = "not-an-address";
		await submit();
		element("contract").value = WALLET;
		await element("contract").fire("input");
		const contractMessage = element("wallet-state").textContent;
		expect(contractMessage).toContain("account address (it starts with G)");

		spender.value = "";
		await spender.fire("input");
		expect(element("wallet-state").textContent).toBe(contractMessage);
	});

	it("keeps the field error when a later status message arrives", async () => {
		vi.mocked(run.runChecks).mockResolvedValue({
			results: [
				{
					id: "sep41-transfer",
					clause: "SEP-41 §transfer",
					layer: "behavior" as const,
					requirement: "required" as const,
					status: "PASS" as const,
					expected: "one unit moves",
					actual: "holder -1, recipient +1",
					evidence: {},
					durationMs: 1,
				},
			],
			exitCode: 0,
		});
		await submit();

		const spender = element("spender");
		spender.value = "not-an-address";
		await submit();
		const errorText = element("spender-error").textContent;
		expect(errorText).toContain("counterparty must be an account address");

		vi.stubGlobal("navigator", {
			clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
		});
		await element("copy-md").fire("click");
		await vi.waitFor(() =>
			expect(element("wallet-state").textContent).toContain(
				"Copied the report to the clipboard",
			),
		);

		expect(element("spender-error").textContent).toBe(errorText);
		expect(spender.attributes.get("aria-describedby")).toBe("spender-error");
	});
});

describe("the faucet button", () => {
	it("is hidden with no wallet, so a click claims nothing", async () => {
		const freighter = await import("../src/scripts/freighter.ts");
		vi.mocked(freighter.connect).mockRejectedValueOnce(new Error("no wallet"));
		await element("connect").fire("click");

		expect(element("faucet").hidden).toBe(true);
		await element("faucet").fire("click");
		expect(run.claimDemoTokens).not.toHaveBeenCalled();
	});

	it("is hidden during a run, so a click claims nothing", async () => {
		vi.mocked(run.runChecks).mockReturnValueOnce(new Promise(() => {}));
		const done = submit();
		await vi.waitFor(() => expect(run.runChecks).toHaveBeenCalled());

		expect(element("faucet").hidden).toBe(true);
		await element("faucet").fire("click");
		expect(run.claimDemoTokens).not.toHaveBeenCalled();
		done.catch(() => undefined);
	});
});

describe("the wallet network check", () => {
	it("stops waiting when the extension never answers", async () => {
		const freighter = await import("../src/scripts/freighter.ts");
		vi.mocked(freighter.walletNetwork).mockReturnValueOnce(
			new Promise(() => {}),
		);
		vi.useFakeTimers();
		try {
			const done = element("connect").fire("click");
			await vi.advanceTimersByTimeAsync(5_000);
			await done;
		} finally {
			vi.useRealTimers();
		}

		expect(element("wallet-state").textContent).toBe(freighter.WALLET_MISSING);
	});
});

describe("the copy buttons", () => {
	const oneResult = {
		results: [
			{
				id: "sep41-transfer",
				clause: "SEP-41 §transfer",
				layer: "behavior" as const,
				requirement: "required" as const,
				status: "PASS" as const,
				expected: "one unit moves",
				actual: "holder -1, recipient +1",
				evidence: {},
				durationMs: 1,
			},
		],
		exitCode: 0,
	};

	it("announces a successful copy", async () => {
		vi.mocked(run.runChecks).mockResolvedValueOnce(oneResult);
		await submit();
		vi.stubGlobal("navigator", {
			clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
		});

		await element("copy-md").fire("click");

		expect(element("wallet-state").textContent).toContain(
			"Copied the report to the clipboard",
		);
	});

	it("selects the text and says so when the clipboard is blocked", async () => {
		vi.mocked(run.runChecks).mockResolvedValueOnce(oneResult);
		await submit();
		vi.stubGlobal("navigator", {
			clipboard: { writeText: vi.fn().mockRejectedValue(new Error("blocked")) },
		});

		await element("copy-md").fire("click");

		expect(element("copy-md").textContent).toBe("Selected");
		expect(element("wallet-state").textContent).toContain(
			"Clipboard access was blocked",
		);
		expect(
			(document.body as unknown as Stand).children.some(
				(child) => child instanceof Stand,
			),
		).toBe(true);
	});

	it("reuses one fallback field when the clipboard stays blocked", async () => {
		vi.mocked(run.runChecks).mockResolvedValue(oneResult);
		await submit();
		vi.stubGlobal("navigator", {
			clipboard: { writeText: vi.fn().mockRejectedValue(new Error("blocked")) },
		});

		await element("copy-md").fire("click");
		await element("copy-md").fire("click");

		const fields = (document.body as unknown as Stand).children.filter(
			(child): child is Stand => child instanceof Stand,
		);
		expect(fields).toHaveLength(1);
		expect(new Set(fields).size).toBe(1);
		expect(fields[0]?.attributes.get("aria-label")).toBe(
			"Report text for manual copying",
		);
		expect(fields[0]?.attributes.get("aria-describedby")).toBe("wallet-state");
		expect(element("wallet-state").textContent).toContain(
			"press your browser's copy shortcut",
		);
	});

	/** The fallback fields a blocked copy has left on the page. */
	const fallbackFields = (): Stand[] =>
		(document.body as unknown as Stand).children.filter(
			(child): child is Stand => child instanceof Stand && child.value !== "",
		);

	it("removes the fallback field once a copy succeeds", async () => {
		vi.mocked(run.runChecks).mockResolvedValue(oneResult);
		await submit();
		const clipboard = vi
			.fn()
			.mockRejectedValueOnce(new Error("blocked"))
			.mockResolvedValueOnce(undefined)
			.mockRejectedValueOnce(new Error("blocked"));
		vi.stubGlobal("navigator", { clipboard: { writeText: clipboard } });

		await element("copy-md").fire("click");
		const [field] = fallbackFields();
		expect(field?.removed).toBe(false);

		await element("copy-md").fire("click");
		await vi.waitFor(() => expect(field?.removed).toBe(true));

		await element("copy-md").fire("click");
		const fresh = fallbackFields().filter((candidate) => candidate !== field);
		expect(fresh).toHaveLength(1);
		expect(fresh[0]?.removed).toBe(false);
	});

	it("removes the fallback field when a new run starts", async () => {
		vi.mocked(run.runChecks).mockResolvedValue(oneResult);
		await submit();
		vi.stubGlobal("navigator", {
			clipboard: { writeText: vi.fn().mockRejectedValue(new Error("blocked")) },
		});
		await element("copy-md").fire("click");
		const [field] = fallbackFields();
		expect(field?.removed).toBe(false);

		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });
		await submit();

		expect(field?.removed).toBe(true);
	});
});

describe("a run with none of the token held", () => {
	it("runs the reads only, without the owner's signer, on the second press", async () => {
		const freighter = await import("../src/scripts/freighter.ts");
		// A non-demo contract, so the demo faucet gate does not stop the
		// run before the reads-only confirmation.
		element("contract").value =
			"CDYOSYSK6C334LXIZULHLKOYRKF4HBQHLK7EIH5VEHQDCTJIBPZOHGXY";
		await element("contract").fire("input");
		vi.mocked(run.tokenBalance).mockResolvedValue(0n);
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		await submit();
		expect(run.runChecks).not.toHaveBeenCalled();
		expect(element("wallet-state").textContent).toContain(
			"press Run again to run the reads only",
		);

		vi.mocked(freighter.freighterSigner).mockClear();
		await submit();

		expect(run.runChecks).toHaveBeenCalledOnce();
		const request = vi.mocked(run.runChecks).mock.calls[0]?.[0];
		// No owner signer is held, so no write is signed with the wallet:
		// the write checks report the missing key instead.
		expect(request?.ownerSigner).toBeNull();
		expect(freighter.freighterSigner).not.toHaveBeenCalled();
	});

	// A switch in the wallet extension changes who would sign. The reads-only
	// prompt was for the first account, so the next Run must not turn into a
	// signed run for the second: it stops before any balance read or setup.
	it("stops when the wallet account changes between the reads-only offer and Run", async () => {
		const freighter = await import("../src/scripts/freighter.ts");
		element("contract").value =
			"CDYOSYSK6C334LXIZULHLKOYRKF4HBQHLK7EIH5VEHQDCTJIBPZOHGXY";
		await element("contract").fire("input");
		vi.mocked(run.tokenBalance).mockResolvedValue(0n);
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		await submit();
		expect(run.runChecks).not.toHaveBeenCalled();

		const other = "GDMEI62DG7T56E2CRGHQBK66ZT73ITHV5VMNCUZUQLO53RHUAPVDGCDU";
		vi.mocked(freighter.connect).mockResolvedValueOnce(other);
		vi.mocked(run.tokenBalance).mockClear();
		vi.mocked(freighter.freighterSigner).mockClear();
		await submit();

		expect(run.runChecks).not.toHaveBeenCalled();
		expect(run.tokenBalance).not.toHaveBeenCalled();
		expect(freighter.freighterSigner).not.toHaveBeenCalled();
		expect(element("wallet-state").textContent).toContain(
			"Since the reads-only offer",
		);
		expect(element("wallet-state").textContent).toContain("Nothing ran");
	});

	// The offer names a contract as well as an account: editing the field
	// after the prompt stops the run the same way, and when both changed
	// the message names both.
	it("stops when the contract changes between the reads-only offer and Run", async () => {
		const freighter = await import("../src/scripts/freighter.ts");
		const first = "CDYOSYSK6C334LXIZULHLKOYRKF4HBQHLK7EIH5VEHQDCTJIBPZOHGXY";
		const second = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
		element("contract").value = first;
		await element("contract").fire("input");
		vi.mocked(run.tokenBalance).mockResolvedValue(0n);
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		await submit();
		element("contract").value = second;
		await element("contract").fire("input");
		const other = "GDMEI62DG7T56E2CRGHQBK66ZT73ITHV5VMNCUZUQLO53RHUAPVDGCDU";
		vi.mocked(freighter.connect).mockResolvedValueOnce(other);
		vi.mocked(run.tokenBalance).mockClear();
		await submit();

		expect(run.runChecks).not.toHaveBeenCalled();
		expect(run.tokenBalance).not.toHaveBeenCalled();
		const said = element("wallet-state").textContent;
		expect(said).toContain(`the contract is now ${second}, not ${first}`);
		expect(said).toContain(`connected as ${other}`);
		expect(said).toContain("Nothing ran");
	});

	it("asks again when a later run holds none after a full run", async () => {
		element("contract").value =
			"CDYOSYSK6C334LXIZULHLKOYRKF4HBQHLK7EIH5VEHQDCTJIBPZOHGXY";
		await element("contract").fire("input");
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		vi.mocked(run.tokenBalance).mockResolvedValue(100n);
		await submit();
		expect(run.runChecks).toHaveBeenCalledOnce();
		expect(
			vi.mocked(run.runChecks).mock.calls[0]?.[0].ownerSigner,
		).toBeUndefined();

		vi.mocked(run.tokenBalance).mockResolvedValue(0n);
		await submit();
		expect(run.runChecks).toHaveBeenCalledOnce();
		expect(element("wallet-state").textContent).toContain(
			"press Run again to run the reads only",
		);
	});

	// The confirmation is for one click, and that click is reads-only even
	// if the balance changed in between: offered as no signing and no setup,
	// it must never become a signed run.
	it("binds the confirmed click to reads-only when the balance turned positive (0 → 100 → 100)", async () => {
		const freighter = await import("../src/scripts/freighter.ts");
		element("contract").value =
			"CDYOSYSK6C334LXIZULHLKOYRKF4HBQHLK7EIH5VEHQDCTJIBPZOHGXY";
		await element("contract").fire("input");
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		vi.mocked(run.tokenBalance).mockResolvedValue(0n);
		await submit();
		expect(run.runChecks).not.toHaveBeenCalled();

		vi.mocked(run.tokenBalance).mockResolvedValue(100n);
		vi.mocked(freighter.freighterSigner).mockClear();
		await submit();

		expect(run.runChecks).toHaveBeenCalledOnce();
		const readsOnly = vi.mocked(run.runChecks).mock.calls[0]?.[0];
		expect(readsOnly?.ownerSigner).toBeNull();
		expect(readsOnly?.spenderAddress).toBeUndefined();
		expect(freighter.freighterSigner).not.toHaveBeenCalled();

		// A third press starts a fresh question, and now it is a full run.
		await submit();
		expect(run.runChecks).toHaveBeenCalledTimes(2);
		const signed = vi.mocked(run.runChecks).mock.calls[1]?.[0];
		expect(signed?.ownerSigner).toBeUndefined();
	});

	// The original sequence: the confirmation is spent on the reads-only
	// click, so a third press holding none again asks afresh rather than
	// running anything.
	it("asks afresh on the third click of 0 → 100 → 0 after a reads-only run", async () => {
		const freighter = await import("../src/scripts/freighter.ts");
		element("contract").value =
			"CDYOSYSK6C334LXIZULHLKOYRKF4HBQHLK7EIH5VEHQDCTJIBPZOHGXY";
		await element("contract").fire("input");
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		vi.mocked(run.tokenBalance).mockResolvedValue(0n);
		await submit();
		expect(run.runChecks).not.toHaveBeenCalled();
		expect(element("wallet-state").textContent).toContain(
			"press Run again to run the reads only",
		);

		vi.mocked(run.tokenBalance).mockResolvedValue(100n);
		vi.mocked(freighter.freighterSigner).mockClear();
		await submit();
		expect(run.runChecks).toHaveBeenCalledOnce();
		const readsOnly = vi.mocked(run.runChecks).mock.calls[0]?.[0];
		expect(readsOnly?.ownerSigner).toBeNull();
		expect(readsOnly?.spenderAddress).toBeUndefined();
		expect(freighter.freighterSigner).not.toHaveBeenCalled();

		element("wallet-state").textContent = "";
		vi.mocked(run.tokenBalance).mockResolvedValue(0n);
		await submit();
		expect(run.runChecks).toHaveBeenCalledOnce();
		expect(freighter.freighterSigner).not.toHaveBeenCalled();
		expect(element("wallet-state").textContent).toContain(
			"press Run again to run the reads only",
		);
	});

	it("binds the confirmed click to reads-only when the balance is unreadable (0 → unknown → unknown)", async () => {
		const freighter = await import("../src/scripts/freighter.ts");
		element("contract").value =
			"CDYOSYSK6C334LXIZULHLKOYRKF4HBQHLK7EIH5VEHQDCTJIBPZOHGXY";
		await element("contract").fire("input");
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		vi.mocked(run.tokenBalance).mockResolvedValue(0n);
		await submit();
		expect(run.runChecks).not.toHaveBeenCalled();

		vi.mocked(run.tokenBalance).mockResolvedValue(undefined);
		vi.mocked(freighter.freighterSigner).mockClear();
		await submit();

		expect(run.runChecks).toHaveBeenCalledOnce();
		const readsOnly = vi.mocked(run.runChecks).mock.calls[0]?.[0];
		expect(readsOnly?.ownerSigner).toBeNull();
		expect(readsOnly?.spenderAddress).toBeUndefined();
		expect(freighter.freighterSigner).not.toHaveBeenCalled();

		await submit();
		expect(run.runChecks).toHaveBeenCalledTimes(2);
		expect(
			vi.mocked(run.runChecks).mock.calls[1]?.[0].ownerSigner,
		).toBeUndefined();
	});

	// A confirmed click needs no balance to decide its mode, so a balance
	// request that throws must not stop the reads it promised.
	it("runs the confirmed reads when the balance request throws", async () => {
		element("contract").value =
			"CDYOSYSK6C334LXIZULHLKOYRKF4HBQHLK7EIH5VEHQDCTJIBPZOHGXY";
		await element("contract").fire("input");
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		vi.mocked(run.tokenBalance).mockResolvedValue(0n);
		await submit();
		expect(run.runChecks).not.toHaveBeenCalled();

		vi.mocked(run.tokenBalance).mockRejectedValue(new Error("timeout"));
		await submit();

		expect(run.runChecks).toHaveBeenCalledOnce();
		expect(vi.mocked(run.runChecks).mock.calls[0]?.[0].ownerSigner).toBeNull();
		expect(element("wallet-state").textContent).not.toContain("Could not run");
	});

	// Binding the click is not the same as hiding the change: the visitor
	// is told the balance moved and how to get the full run.
	it("says the balance changed when it runs a confirmed reads-only click", async () => {
		element("contract").value =
			"CDYOSYSK6C334LXIZULHLKOYRKF4HBQHLK7EIH5VEHQDCTJIBPZOHGXY";
		await element("contract").fire("input");
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		vi.mocked(run.tokenBalance).mockResolvedValue(0n);
		await submit();
		vi.mocked(run.tokenBalance).mockResolvedValue(100n);
		await submit();

		expect(vi.mocked(run.runChecks).mock.calls[0]?.[0].ownerSigner).toBeNull();
		expect(element("wallet-state").textContent).toContain(
			"now holds 100 of this token",
		);
		expect(element("wallet-state").textContent).toContain(
			"press Run again for a full run",
		);
	});

	it("holds the owner's signer when the wallet holds the token", async () => {
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		await submit();

		const request = vi.mocked(run.runChecks).mock.calls[0]?.[0];
		expect(request?.ownerSigner).toBeUndefined();
	});

	it("does not run the half-XLM fee gate for a reads-only run", async () => {
		element("contract").value =
			"CDYOSYSK6C334LXIZULHLKOYRKF4HBQHLK7EIH5VEHQDCTJIBPZOHGXY";
		await element("contract").fire("input");
		vi.mocked(run.tokenBalance).mockResolvedValue(0n);
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		// The account exists but holds nothing above its reserve: too little
		// for a signed run's fees, and no obstacle to reads.
		vi.mocked(run.spendableXlm).mockResolvedValue(0n);

		await submit();
		expect(run.runChecks).not.toHaveBeenCalled();

		// Second press: confirmed reads-only — the fee gate does not stop it.
		await submit();
		expect(run.runChecks).toHaveBeenCalledOnce();
		const request = vi.mocked(run.runChecks).mock.calls[0]?.[0];
		expect(request?.ownerSigner).toBeNull();
		expect(element("wallet-state").textContent).not.toContain(
			"XLM available above the account reserve",
		);
	});

	// Reads need the account too. A new wallet gets the Friendbot advice,
	// not the token read's "Account not found".
	it("tells a wallet with no Testnet account to use Friendbot before reading", async () => {
		vi.mocked(run.spendableXlm).mockResolvedValue(null);
		vi.mocked(run.tokenBalance).mockRejectedValue(
			new Error("Account not found: G…"),
		);
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		await submit();

		expect(run.runChecks).not.toHaveBeenCalled();
		expect(run.tokenBalance).not.toHaveBeenCalled();
		expect(element("wallet-state").textContent).toContain(
			"does not exist on Testnet yet. Fund it with Friendbot",
		);
	});

	it("runs the half-XLM fee gate for a signed run", async () => {
		vi.mocked(run.spendableXlm).mockResolvedValue(0n);
		vi.mocked(run.tokenBalance).mockResolvedValue(100n);
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		await submit();

		expect(run.runChecks).not.toHaveBeenCalled();
		expect(element("wallet-state").textContent).toContain(
			"This wallet has 0.00 XLM available above the account reserve",
		);
	});

	it("runs the fee gate for a signed run whose token balance is unreadable", async () => {
		vi.mocked(run.spendableXlm).mockResolvedValue(0n);
		vi.mocked(run.tokenBalance).mockResolvedValue(undefined);
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		await submit();

		// An unreadable balance does not prove the wallet cannot pay fees:
		// the run would still sign, so the gate decides first.
		expect(run.runChecks).not.toHaveBeenCalled();
		expect(vi.mocked(run.spendableXlm)).toHaveBeenCalled();
		expect(element("wallet-state").textContent).toContain(
			"This wallet has 0.00 XLM available above the account reserve",
		);
	});
});

describe("the page after a run left a cleanup owed", () => {
	it("holds the next run to the ledger a status check confirmed the send-back in", async () => {
		vi.mocked(run.runChecks)
			.mockResolvedValueOnce(
				owing(async () => ({ returned: 5n, settledThrough: 150 })),
			)
			.mockResolvedValue({ results: [], exitCode: 0 });

		await submit();
		await pressRetry();
		expect(element("run-button").disabled).toBe(false);
		await submit();

		expect(run.runChecks).toHaveBeenCalledTimes(2);
		expect(floorOfRun(1)).toBe(150);
	});

	// The case that separates the two questions, through the page: the
	// transaction can no longer land, so Run opens again; whether it landed
	// is open, so the first press only warns and the key stays; the second
	// discards it, as the warning says, and the run is held to the ledger.
	it("opens Run once the transaction can no longer land, and discards the key only on the second press", async () => {
		const checked: Cleanup = {
			failed: `the transfer back could not be confirmed. Transaction ${HASH} can no longer apply: ledger 200 closed after its deadline. Whether it applied before then is not yet known.`,
			pendingTxHash: HASH,
			closedAfterDeadline: 200,
			settledThrough: 130,
			retry: vi.fn(),
		};
		vi.mocked(run.runChecks)
			.mockResolvedValueOnce(owing(async () => checked))
			.mockResolvedValue({ results: [], exitCode: 0 });

		await submit();
		expect(element("run-button").disabled).toBe(true);
		expect(element("faucet").hidden).toBe(true);
		await pressRetry();
		expect(element("run-button").disabled).toBe(false);
		expect(element("faucet").hidden).toBe(false);

		await submit();
		expect(run.runChecks).toHaveBeenCalledOnce();
		expect(element("wallet-state").textContent).toMatch(
			/outcome is not yet known\. Press “Check transaction status” below — or press Run again to start a new run, which discards the temporary account's key/,
		);
		expect(retryButton()?.textContent).toBe("Check transaction status");

		await submit();
		expect(run.runChecks).toHaveBeenCalledTimes(2);
		expect(floorOfRun(1)).toBe(200);
		expect(checked.retry).not.toHaveBeenCalled();
		expect(retryButton()).toBeUndefined();
	});

	// The run's own first question is whether the contract exists, but it
	// used to be asked after the key was abandoned. An undeployed address
	// must stop the page while the retry is still available.
	it("keeps the send-back's retry when the contract is not deployed", async () => {
		const checked: Cleanup = {
			failed: `the transfer back could not be confirmed. Transaction ${HASH} can no longer apply: ledger 200 closed after its deadline. Whether it applied before then is not yet known.`,
			pendingTxHash: HASH,
			closedAfterDeadline: 200,
			settledThrough: 130,
			retry: vi.fn(),
		};
		vi.mocked(run.runChecks)
			.mockResolvedValueOnce({
				results: [],
				exitCode: 0,
				cleanup: checked,
			})
			.mockResolvedValue({ results: [], exitCode: 0 });

		await submit();
		expect(retryButton()?.textContent).toBe("Check transaction status");

		// The first press with a key still held only warns; the second would
		// start the run, which is where the contract is now inspected.
		await submit();
		vi.mocked(run.inspectTarget).mockResolvedValue({ kind: "missing" });
		await submit();

		expect(run.runChecks).toHaveBeenCalledOnce();
		expect(element("wallet-state").textContent).toContain(
			`No contract found at ${DEMO_CONTRACT}`,
		);
		// The retry lives in the report, so the finally block re-shows it.
		expect(element("report").hidden).toBe(false);
		expect(retryButton()?.textContent).toBe("Check transaction status");
	});

	it("hides the opened report when the contract does not exist", async () => {
		vi.mocked(run.inspectTarget).mockResolvedValue({ kind: "missing" });

		await submit();

		expect(element("report").hidden).toBe(true);
		expect(run.runChecks).not.toHaveBeenCalled();
	});

	it("hides the opened report when a gate stops the run", async () => {
		const freighter = await import("../src/scripts/freighter.ts");
		vi.mocked(freighter.walletNetwork).mockResolvedValueOnce({
			network: "PUBLIC",
			networkPassphrase: "Public Global Stellar Network ; September 2015",
		});

		await submit();

		expect(element("report").hidden).toBe(true);
		expect(element("wallet-state").textContent).toContain(
			"Switch it to Testnet",
		);
	});
});

describe("the page after a faucet claim", () => {
	// The reads-only prompt offers the faucet as the way to a full run, so a
	// claim withdraws the prompt: the next Run is a full run, not the
	// confirmation of reads only.
	it("runs a full run after the faucet, not the reads-only confirmation", async () => {
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });
		vi.mocked(run.claimDemoTokens).mockResolvedValue({ landed: 145 });

		vi.mocked(run.tokenBalance).mockResolvedValue(0n);
		await submit();
		expect(run.runChecks).not.toHaveBeenCalled();
		expect(element("wallet-state").textContent).toContain(
			"press Run again to run the reads only",
		);

		await element("faucet").fire("click");
		expect(run.claimDemoTokens).toHaveBeenCalledOnce();
		vi.mocked(run.tokenBalance).mockResolvedValue(5n);
		await submit();

		expect(run.runChecks).toHaveBeenCalledOnce();
		expect(
			vi.mocked(run.runChecks).mock.calls[0]?.[0].ownerSigner,
		).toBeUndefined();
	});

	it("reads the balance, and holds the next run, from the claim's ledger", async () => {
		vi.mocked(run.runChecks)
			.mockResolvedValueOnce({ results: [], exitCode: 0, settledThrough: 130 })
			.mockResolvedValue({ results: [], exitCode: 0 });
		vi.mocked(run.claimDemoTokens).mockResolvedValue({ landed: 145 });

		await submit();
		await element("faucet").fire("click");
		expect(vi.mocked(run.claimDemoTokens).mock.calls[0]?.[0].minLedger).toBe(
			130,
		);
		expect(vi.mocked(run.tokenBalance).mock.calls.at(-1)?.[0].minLedger).toBe(
			145,
		);
		await submit();

		expect(floorOfRun(1)).toBe(145);
	});

	const OPEN = {
		txHash: "cd".repeat(32),
		window: { validUntil: 1_000, earliestLedger: 121 },
	};

	// Sent and not confirmed, the claim may still land under a run's checks:
	// Run waits, and the faucet button looks it up again, whatever the
	// contract field now says. Once it can no longer land, the page goes on
	// from the ledger that rules it out.
	it("holds Run on a claim that may still land, until it can no longer land", async () => {
		vi.mocked(run.claimDemoTokens).mockResolvedValue({ unresolved: OPEN });
		vi.mocked(run.transactionStatus)
			.mockResolvedValueOnce({ unresolved: OPEN })
			.mockResolvedValueOnce({
				unresolved: { ...OPEN, closedAfterDeadline: 210 },
			});
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		await element("faucet").fire("click");
		expect(element("run-button").disabled).toBe(true);
		expect(element("run-button").textContent).toBe(
			"Check the faucet claim first",
		);
		expect(element("faucet").textContent).toBe("Check the faucet claim");
		await submit();
		expect(run.runChecks).not.toHaveBeenCalled();

		// Looked up as it was sent, whatever the field now says.
		element("contract").value = "not the demo token";
		await element("contract").fire("input");
		expect(element("faucet").hidden).toBe(false);
		await element("faucet").fire("click");
		expect(vi.mocked(run.transactionStatus).mock.calls[0]).toEqual([
			expect.objectContaining({ contractId: DEMO_CONTRACT }),
			OPEN,
		]);
		expect(element("run-button").disabled).toBe(true);
		element("contract").value = DEMO_CONTRACT;
		await element("contract").fire("input");
		await element("faucet").fire("click");
		expect(run.transactionStatus).toHaveBeenCalledTimes(2);
		expect(element("run-button").disabled).toBe(false);
		expect(element("faucet").textContent).toBe("Get 5 test VULN");
		expect(vi.mocked(run.tokenBalance).mock.calls.at(-1)?.[0].minLedger).toBe(
			210,
		);

		await submit();
		expect(floorOfRun(0)).toBe(210);
		expect(run.claimDemoTokens).toHaveBeenCalledOnce();
	});

	// A claim that failed on the ledger was applied there, fee and all; one
	// proven expired never was, so it leaves the floor where it was.
	it.each([
		[
			"failed on the ledger",
			{ failed: "the faucet transaction failed on the ledger", ledger: 207 },
			207,
		],
		[
			"expired without landing",
			{ failed: "the faucet transaction expired without landing" },
			undefined,
		],
	])(
		"opens Run again once a status check finds the claim %s",
		async (_case, found, floor) => {
			vi.mocked(run.claimDemoTokens).mockResolvedValue({ unresolved: OPEN });
			vi.mocked(run.transactionStatus).mockResolvedValue(found);
			vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

			await element("faucet").fire("click");
			await element("faucet").fire("click");
			expect(element("wallet-state").textContent).toBe(
				`The faucet call did not go through: ${found.failed}`,
			);
			expect(element("run-button").disabled).toBe(false);
			await submit();

			expect(floorOfRun(0)).toBe(floor);
		},
	);

	it("holds the next run to the ledger a status check found the claim in", async () => {
		vi.mocked(run.claimDemoTokens).mockResolvedValue({ unresolved: OPEN });
		vi.mocked(run.transactionStatus).mockResolvedValue({ landed: 205 });
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		await element("faucet").fire("click");
		await element("faucet").fire("click");
		await submit();

		expect(floorOfRun(0)).toBe(205);
	});

	// A claim checked after the visitor switched wallets is still the first
	// wallet's: the message names that wallet, not whichever is connected.
	it("names the wallet a claim was for, after a switch", async () => {
		const freighter = await import("../src/scripts/freighter.ts");
		const OTHER = "GBAMZ2D6RMSA4OQQ6CZ2L4UQOE2RL2PEOI5O7MTN3UUCQFJS6KCGRKUQ";
		vi.mocked(run.claimDemoTokens).mockResolvedValue({ unresolved: OPEN });
		vi.mocked(run.transactionStatus).mockResolvedValue({ landed: 205 });
		vi.mocked(run.tokenBalance).mockResolvedValue(5n);

		await element("faucet").fire("click");
		vi.mocked(freighter.connect).mockResolvedValue(OTHER);
		await element("connect").fire("click");
		await element("faucet").fire("click");

		expect(vi.mocked(run.tokenBalance).mock.calls.at(-1)?.[1]).toBe(WALLET);
		expect(element("wallet-state").textContent).toBe(
			`Received 5 units of VULN — ${WALLET} now holds 5. Run the checks.`,
		);
	});

	// The floor is the latest of what the page has seen: a ledger reported
	// after a later one does not take it back.
	it("keeps the floor when a lower ledger is reported after a higher one", async () => {
		vi.mocked(run.runChecks)
			.mockResolvedValueOnce({ results: [], exitCode: 0, settledThrough: 200 })
			.mockResolvedValue({ results: [], exitCode: 0 });
		vi.mocked(run.claimDemoTokens).mockResolvedValue({ landed: 150 });

		await submit();
		await element("faucet").fire("click");
		await submit();

		expect(floorOfRun(1)).toBe(200);
	});
});

// A run's write whose outcome stayed unknown, with no cleanup to wait on
// it, may still land under the next run: Run itself looks it up instead,
// and the faucet waits, until it can no longer land.
describe("the page after a run left a write unresolved", () => {
	const WRITE = {
		txHash: "ab".repeat(32),
		window: { validUntil: 1_000, earliestLedger: 121 },
	};

	it("looks the write up from Run, and runs again once it can no longer land", async () => {
		vi.mocked(run.runChecks)
			.mockResolvedValueOnce({
				results: [],
				exitCode: 0,
				unresolvedWrite: WRITE,
			})
			.mockResolvedValue({ results: [], exitCode: 0 });
		vi.mocked(run.transactionStatus)
			.mockResolvedValueOnce({ unresolved: WRITE })
			.mockResolvedValueOnce({
				unresolved: { ...WRITE, closedAfterDeadline: 230 },
			});

		await submit();
		expect(element("run-button").disabled).toBe(false);
		expect(element("run-button").textContent).toBe(
			"Check the last run's transaction",
		);
		expect(element("faucet").hidden).toBe(true);
		expect(element("wallet-state").textContent).toContain(WRITE.txHash);

		await submit();
		expect(run.runChecks).toHaveBeenCalledOnce();
		expect(vi.mocked(run.transactionStatus).mock.calls[0]?.[1]).toBe(WRITE);
		expect(element("run-button").textContent).toBe(
			"Check the last run's transaction",
		);

		await submit();
		expect(run.runChecks).toHaveBeenCalledOnce();
		expect(element("run-button").textContent).toBe("Run 16 checks");
		expect(element("faucet").hidden).toBe(false);

		await submit();
		expect(run.runChecks).toHaveBeenCalledTimes(2);
		expect(floorOfRun(1)).toBe(230);
	});

	it("shows a looked-up write that did not go through as an error", async () => {
		vi.mocked(run.runChecks)
			.mockResolvedValueOnce({
				results: [],
				exitCode: 0,
				settledThrough: 130,
				unresolvedWrite: WRITE,
			})
			.mockResolvedValue({ results: [], exitCode: 0 });
		vi.mocked(run.transactionStatus).mockResolvedValue({
			failed: "the run's transaction failed on the ledger",
			ledger: 240,
		});

		await submit();
		await submit();

		expect(element("wallet-state").textContent).toBe(
			`The run's transaction ${WRITE.txHash} did not go through: the run's transaction failed on the ledger.`,
		);
		expect(element("wallet-state").dataset.tone).toBe("error");
	});

	it("runs again from the ledger the write landed in", async () => {
		vi.mocked(run.runChecks)
			.mockResolvedValueOnce({
				results: [],
				exitCode: 0,
				settledThrough: 130,
				unresolvedWrite: WRITE,
			})
			.mockResolvedValue({ results: [], exitCode: 0 });
		vi.mocked(run.transactionStatus).mockResolvedValue({ landed: 140 });

		await submit();
		await submit();
		expect(element("wallet-state").textContent).toBe(
			`The run's transaction ${WRITE.txHash} landed in ledger 140.`,
		);
		await submit();

		expect(floorOfRun(1)).toBe(140);
	});
});

// Every action, against each kind of transaction the page may still be
// waiting on. An action that may send must not start while another
// transaction may land; the way to settle each pending one must stay in
// reach.
describe("every action, while a transaction may still land", () => {
	const TX = {
		txHash: "ef".repeat(32),
		window: { validUntil: 1_000, earliestLedger: 121 },
	};
	const tryEverything = async () => {
		await submit();
		await element("faucet").fire("click");
	};

	it("a cleanup's send-back: only its own status check runs", async () => {
		const pending: Cleanup = {
			failed: `the transfer back could not be confirmed. Transaction ${HASH} may still apply.`,
			pendingTxHash: HASH,
			retry: vi.fn(async () => pending),
		};
		vi.mocked(run.runChecks).mockResolvedValue({
			results: [],
			exitCode: 0,
			cleanup: pending,
		});

		await submit();
		await tryEverything();
		expect(run.runChecks).toHaveBeenCalledOnce();
		expect(run.claimDemoTokens).not.toHaveBeenCalled();
		await pressRetry();
		expect(pending.retry).toHaveBeenCalledOnce();
	});

	it("a retry that throws offers the same retry again", async () => {
		const failing: Cleanup = {
			failed: "the transfer back was not applied (rejected)",
			retry: vi.fn(async () => {
				throw new Error("Request failed: ECONNRESET");
			}),
		};
		vi.mocked(run.runChecks).mockResolvedValue({
			results: [],
			exitCode: 0,
			cleanup: failing,
		});

		await submit();
		await pressRetry();
		expect(element("progress").textContent).toContain("ECONNRESET");
		expect(retryButton()?.textContent).toBe("Try sending them back again");
		await pressRetry();
		expect(failing.retry).toHaveBeenCalledTimes(2);
	});

	it("a faucet claim: the cleanup's retry waits too, and the claim stays checkable", async () => {
		const retryable: Cleanup = {
			failed: "the transfer back was not applied (rejected)",
			retry: vi.fn(),
		};
		vi.mocked(run.runChecks).mockResolvedValue({
			results: [],
			exitCode: 0,
			cleanup: retryable,
		});
		vi.mocked(run.claimDemoTokens).mockResolvedValue({ unresolved: TX });
		vi.mocked(run.transactionStatus).mockResolvedValue({ unresolved: TX });

		await submit();
		await element("faucet").fire("click");
		await pressRetry();
		expect(retryable.retry).not.toHaveBeenCalled();
		expect(element("wallet-state").textContent).toContain(
			"Check the faucet claim",
		);
		await tryEverything();
		expect(run.runChecks).toHaveBeenCalledOnce();
		expect(run.claimDemoTokens).toHaveBeenCalledOnce();
		expect(run.transactionStatus).toHaveBeenCalledOnce();
	});

	it("a run's write: Run looks it up, and nothing that sends starts", async () => {
		vi.mocked(run.runChecks).mockResolvedValue({
			results: [],
			exitCode: 0,
			unresolvedWrite: TX,
		});
		vi.mocked(run.transactionStatus).mockResolvedValue({ unresolved: TX });

		await submit();
		await tryEverything();
		expect(run.runChecks).toHaveBeenCalledOnce();
		expect(run.claimDemoTokens).not.toHaveBeenCalled();
		expect(run.transactionStatus).toHaveBeenCalledOnce();
	});
});

// A disabled button cannot keep focus, so a run has to put it somewhere
// useful: the error when one stopped it, the summary otherwise. A visitor
// who moved focus during the run keeps it.
describe("where focus goes after a run", () => {
	it("moves to the wallet state when it carries the error", async () => {
		// The fee gate is one of the paths that leaves its error there and
		// clears progress.
		vi.mocked(run.spendableXlm).mockResolvedValue(0n);

		element("run-button").focus();
		await submit();

		expect(element("wallet-state").attributes.get("tabindex")).toBe("-1");
		expect(activeElement).toBe(element("wallet-state"));
	});

	it("moves to the summary when the run reports one", async () => {
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		element("run-button").focus();
		await submit();

		expect(activeElement).toBe(element("summary"));
		expect(element("wallet-state").attributes.has("tabindex")).toBe(false);
	});

	it("leaves focus alone when the visitor moved it during the run", async () => {
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		element("run-button").focus();
		const done = submit();
		element("contract").focus();
		await done;

		expect(activeElement).toBe(element("contract"));
	});

	it("leaves focus alone when the visitor clicked during the run", async () => {
		vi.mocked(run.runChecks).mockResolvedValue({ results: [], exitCode: 0 });

		element("run-button").focus();
		const done = submit();
		// A click on non-focusable content leaves activeElement on body, which
		// looks like it never moved unless the interaction is recorded.
		document.dispatchEvent(new Event("pointerdown"));
		await done;

		expect(activeElement).toBe(element("run-button"));
	});
});

// A wallet or RPC error reaches the status line as text from outside the
// page, so it passes the same boundary as a run's results.
describe("an error on the status line", () => {
	it("carries no secret key and no text-reordering characters", async () => {
		const freighter = await import("../src/scripts/freighter.ts");
		const seed = `S${"A".repeat(55)}`;
		vi.mocked(freighter.connect).mockRejectedValueOnce(
			new Error(`node said ${seed}\u202Edone`),
		);

		await element("connect").fire("click");

		expect(element("wallet-state").textContent).toBe(
			"node said <redacted secret key> done",
		);
	});
});

// The wallet's install page must come with the message wherever the
// extension is found missing: at load, and again if Connect is pressed.
describe("the link to the wallet's install page", () => {
	const linkShown = (): Stand | undefined =>
		element("wallet-state").children.find(
			(child): child is Stand => child instanceof Stand && child.href !== "",
		);

	it("is beside the message when Connect finds the wallet missing", async () => {
		const freighter = await import("../src/scripts/freighter.ts");
		vi.mocked(freighter.connect).mockRejectedValueOnce(
			new freighter.WalletError(freighter.WALLET_MISSING),
		);

		await element("connect").fire("click");

		expect(element("wallet-state").textContent).toBe(freighter.WALLET_MISSING);
		expect(linkShown()?.href).toBe(WALLET_URL);
		expect(linkShown()?.textContent).toBe("varialwallet.com");
	});

	it("is beside the message when the wallet is missing on load", async () => {
		vi.resetModules();
		elements = new Map(
			Object.values(REQUIRED_IDS).map((id) => [id, new Stand()]),
		);
		activeElement = undefined;
		const freighter = await import("../src/scripts/freighter.ts");
		vi.mocked(freighter.isFreighterInstalled).mockResolvedValue(false);

		await import("../src/scripts/checker.ts");
		await vi.waitFor(() => expect(linkShown()).toBeDefined());

		expect(element("wallet-state").textContent).toBe(freighter.WALLET_MISSING);
		expect(linkShown()?.href).toBe(WALLET_URL);
	});
});
