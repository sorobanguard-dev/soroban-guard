import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { explainFailure, forBrowser } from "../src/data/wording.ts";

/**
 * Every hint the checks can print, read from their source rather than
 * copied here — so a new message that names a CLI setting fails this test
 * until the browser has words for it.
 */
const checksDir = fileURLToPath(
	new URL("../../soroban-guard/src/sep41/checks/", import.meta.url),
);

const MESSAGES = [
	...new Set(
		readdirSync(checksDir)
			.filter((name) => name.endsWith(".ts"))
			.flatMap((name) => {
				const source = readFileSync(`${checksDir}${name}`, "utf8");
				return (
					[
						...source.matchAll(
							/["`]([^"`]*(?:OWNER|SPENDER)_(?:SECRET|ADDRESS)[^"`]*)["`]/g,
						),
					]
						.flatMap((match) => (match[1] === undefined ? [] : [match[1]]))
						// A hint is a sentence; a bare `SPENDER_SECRET` is a code
						// comment naming the variable, which no visitor sees.
						.filter((text) => text.includes(" "))
				);
			}),
	),
];

describe("forBrowser", () => {
	it("finds the hints it has to translate", () => {
		expect(MESSAGES.length).toBeGreaterThan(20);
	});

	it.each(MESSAGES)("leaves no CLI setting in: %s", (message) => {
		expect(forBrowser(message)).not.toMatch(/(OWNER|SPENDER)_(SECRET|ADDRESS)/);
	});

	const BOTH_KEYS_HINT =
		"expired-allowance needs both keys: OWNER_SECRET to grant the allowance and SPENDER_SECRET to attempt the spend";

	// A signed run reaches this hint only with a counterparty named, so the
	// remedy is to clear that field.
	it("rewrites the both-keys hint for a signed run as a whole sentence", () => {
		expect(forBrowser(BOTH_KEYS_HINT)).toBe(
			"expired-allowance needs a second signing account for the spender. Leave the counterparty field empty and the page supplies one, or use the CLI with both keys.",
		);
	});

	it("rewrites the both-keys hint for a reads-only run as a whole sentence", () => {
		expect(forBrowser(BOTH_KEYS_HINT, { readsOnly: true })).toBe(
			"expired-allowance needs a second signing account for the spender. A reads-only run cannot supply one: run signed with the counterparty field empty, or use the CLI with both keys.",
		);
	});

	// A counterparty typed into the page cannot sign, so an issuer spender
	// in burn_from is only fixable from the CLI.
	it("sends an issuer spender to the CLI, not to the counterparty field", () => {
		const hint = forBrowser(
			"spender is the asset issuer (balance reads i64::MAX); its balance does not move with a burn, so the untouched-spender assertion proves nothing — point SPENDER_SECRET at a non-issuer account",
		);
		expect(hint).toContain(
			"use the CLI with a spender key for an account that is not the issuer",
		);
		expect(hint).not.toContain("counterparty");
	});

	it("leaves text without CLI settings alone", () => {
		expect(forBrowser("allowance is 2 after approving 2 over 1")).toBe(
			"allowance is 2 after approving 2 over 1",
		);
	});

	it("tells a signed run to connect a wallet that holds the token", () => {
		expect(
			forBrowser("point OWNER_SECRET at a holding account", {
				readsOnly: false,
			}),
		).toBe("connect a wallet that holds this token");
	});

	it("states the mode for a reads-only run instead of naming a CLI holder setting", () => {
		expect(
			forBrowser("point OWNER_SECRET at a holding account", {
				readsOnly: true,
			}),
		).toBe("This run was reads only. Use a funded holder for a signed run.");
	});

	it("rewrites a whole sentence that opens with set OWNER_SECRET", () => {
		expect(
			forBrowser("set OWNER_SECRET to an account that holds the token", {
				readsOnly: true,
			}),
		).toBe("This run was reads only. Use a funded holder for a signed run.");
		expect(
			forBrowser("set OWNER_SECRET to an account that holds the token"),
		).toBe("connect a wallet that holds this token");
	});

	// The rewrite covers the setting's own clause, so advice after it stays.
	it("keeps the sentence that follows a set OWNER_SECRET clause", () => {
		const hint = "set OWNER_SECRET to the holder. Run the check again after.";
		expect(forBrowser(hint)).toBe(
			"connect a wallet that holds this token. Run the check again after.",
		);
		expect(forBrowser(hint, { readsOnly: true })).toBe(
			"This run was reads only. Use a funded holder for a signed run. Run the check again after.",
		);
	});
});

describe("explainFailure", () => {
	// Verbatim from a visitor's run: a wallet holding exactly its 1 XLM
	// reserve, every write refused before it reached the ledger.
	const refused =
		'Sending the transaction to the network failed!\n{ "status": "ERROR", "hash": "2c9cd2c7f8a4e31bdd83e7fb7b8d2f16368c2fd0d827f360f37e1135292f5aa3", "latestLedger": 4951784, "latestLedgerCloseTime": "1790782507", "errorResult": { "fee_charged": "134010", "result": "tx_insufficient_balance", "ext": "v0" } }';

	it("names an underfunded wallet in the wallet's terms", () => {
		expect(explainFailure(refused)).toMatch(/too little XLM/);
	});

	// Verbatim shape from the suite's declined-send error: the decoded
	// result code in camelCase, not the JSON dump's snake_case.
	it("names a declined send by its camelCase result code", () => {
		const declinedSend = `the network did not accept transaction ${"ab".repeat(32)} (ERROR: txInsufficientFee)`;
		expect(explainFailure(declinedSend)).toMatch(/fee was lowered/);
	});

	it("reads a camelCase code in the JSON form too", () => {
		expect(
			explainFailure(
				'{ "errorResult": { "result": "txInsufficientBalance" } }',
			),
		).toMatch(/too little XLM/);
	});

	it("says nothing about an error it does not recognise", () => {
		expect(explainFailure("fetch failed")).toBeUndefined();
		expect(
			explainFailure('{ "errorResult": { "result": "tx_something_new" } }'),
		).toBeUndefined();
	});
});
