import { readFileSync } from "node:fs";
import { Account, Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RPC_TIMEOUT_MS } from "../../src/core/invoke.ts";
import * as spec from "../../src/core/spec.ts";
import { okResponse, sequencedServer, stubSubmit } from "./fixtures.ts";
import { runLibraryExample } from "./library-example.ts";

/**
 * docs/library.md's example, exercised from library-example.ts: the
 * function there takes the server, the keys, the contract id and the
 * RPC URL as arguments, and the lines between its library-example
 * markers are the documented block with one tab of indentation
 * removed. The doc block adds an import block (with the package
 * specifier in place of the relative one used here) and five setup
 * lines for those arguments (the RPC URL, the server, the two keys
 * and the contract id); the comparison below removes exactly those
 * lines from the doc block. Every other line must match byte for
 * byte.
 */
let stub: ReturnType<typeof stubSubmit> | undefined;

afterEach(() => {
	stub?.mockRestore();
	stub = undefined;
	vi.restoreAllMocks();
});

describe("running the suite from code", () => {
	it("documents the CLI's RPC timeout for caller-built servers", () => {
		// RPC_TIMEOUT_MS stays internal (exports.test.ts pins that), so
		// the doc passes its value directly and this pins the two equal.
		expect(RPC_TIMEOUT_MS).toBe(30_000);
		const doc = readFileSync(
			new URL("../../../../docs/library.md", import.meta.url),
			"utf8",
		);
		expect(doc).toContain("timeout: 30_000");
		expect(doc.replaceAll(/\s+/g, " ")).toContain(
			"moves units, burns them, or changes allowances",
		);
	});

	it("runs the documented example against the stub server", async () => {
		stub = stubSubmit({
			kind: "timeout",
			txHash: "af".repeat(32),
		});
		const server = sequencedServer([
			okResponse(xdr.ScVal.scvU32(7)),
			okResponse(20n),
			okResponse(0n),
			okResponse("Example"),
			okResponse("EX"),
			okResponse(0n),
			okResponse(20n),
			okResponse(0n),
		]);
		const owner = Keypair.random();
		const spender = Keypair.random();
		const contractId = Address.contract(new Uint8Array(32)).toString();
		Object.assign(server, {
			getAccount: async () => new Account(owner.publicKey(), "1"),
			getContractInstance: async () => ({
				executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
			}),
		});

		const { results, json, markdown, text } = await runLibraryExample(
			server,
			owner,
			spender,
			contractId,
			"https://soroban-testnet.stellar.org",
		);

		expect(results).toHaveLength(16);
		expect(results[0]?.id).toBe("sep41-decimals");
		const parsed = JSON.parse(json) as {
			schema: string;
			contractId: string;
			results: unknown[];
		};
		expect(parsed.schema).toBe("soroban-guard/report@1");
		expect(parsed.contractId).toBe(contractId);
		expect(parsed.results).toHaveLength(16);
		expect(markdown).toContain("# SEP-41 Conformance Report");
		expect(text).toContain(contractId);
	});

	it("stops before any call when the contract is missing", async () => {
		const submit = stubSubmit({
			kind: "timeout",
			txHash: "af".repeat(32),
		});
		const server = sequencedServer([]);
		const owner = Keypair.random();
		const spender = Keypair.random();
		const contractId = Address.contract(new Uint8Array(32)).toString();
		Object.assign(server, {
			getAccount: async () => new Account(owner.publicKey(), "1"),
			getContractInstance: async () => {
				throw Object.assign(new Error("not found"), { code: 404 });
			},
		});

		await expect(
			runLibraryExample(
				server,
				owner,
				spender,
				contractId,
				"https://soroban-testnet.stellar.org",
			),
		).rejects.toThrow(`no contract found at ${contractId}`);
		expect(submit).not.toHaveBeenCalled();
	});

	it("passes a partial WASM spec so undeclared members report NOT_IMPLEMENTED", async () => {
		const submit = stubSubmit({
			kind: "timeout",
			txHash: "af".repeat(32),
		});
		const server = sequencedServer([
			okResponse(xdr.ScVal.scvU32(7)),
			okResponse(20n),
			okResponse(0n),
			okResponse("Example"),
			okResponse("EX"),
			okResponse(0n),
			okResponse(20n),
			okResponse(0n),
		]);
		const owner = Keypair.random();
		const spender = Keypair.random();
		const contractId = Address.contract(new Uint8Array(32)).toString();
		Object.assign(server, {
			getAccount: async () => new Account(owner.publicKey(), "1"),
		});

		// inspectContract is mocked to return a partial spec listing only
		// `decimals`, so `balance` is NOT_IMPLEMENTED without a call.
		vi.spyOn(spec, "inspectContract").mockResolvedValue({
			kind: "wasm",
			functions: ["decimals"],
		});

		const { results } = await runLibraryExample(
			server,
			owner,
			spender,
			contractId,
			"https://soroban-testnet.stellar.org",
		);

		expect(results).toHaveLength(16);
		expect(results[0]?.id).toBe("sep41-decimals");
		// balance is not declared in the partial spec: NOT_IMPLEMENTED.
		expect(results.find((r) => r.id === "sep41-balance")?.status).toBe(
			"NOT_IMPLEMENTED",
		);
		expect(submit).not.toHaveBeenCalled();
	});

	it("matches the example block in library.md, apart from its setup lines", () => {
		const doc = readFileSync(
			new URL("../../../../docs/library.md", import.meta.url),
			"utf8",
		);
		const block = [...doc.matchAll(/```ts\n([\s\S]*?)```/g)]
			.map((match) => match[1] ?? "")
			.find((text) => text.includes("runSuite(sep41Suite, ctx)"));
		expect(block, "the fenced example block").toBeDefined();
		const setup = new Set([
			'const rpcUrl = "https://soroban-testnet.stellar.org";',
			"const server = new rpc.Server(rpcUrl, { timeout: 30_000 });",
			'const owner = Keypair.fromSecret("S... holder secret key");',
			'const spender = Keypair.fromSecret("S... spender secret key");',
			'const contractId = "C... contract id";',
		]);
		const docLines = (block ?? "")
			.split("\n")
			.filter((line) => !setup.has(line));
		const bodyStart = docLines.indexOf("const passphrase = Networks.TESTNET;");
		const fromDoc = docLines.slice(bodyStart);
		while (fromDoc.at(-1) === "") fromDoc.pop();

		const file = readFileSync(
			new URL("./library-example.ts", import.meta.url),
			"utf8",
		).split("\n");
		const start = file.findIndex((line) =>
			line.includes("library-example:start"),
		);
		const end = file.findIndex((line) => line.includes("library-example:end"));
		expect(start).toBeGreaterThan(-1);
		expect(end).toBeGreaterThan(start);
		const fromFile = file
			.slice(start + 1, end)
			.map((line) => line.replace(/^\t/, ""));

		expect(fromDoc).toEqual(fromFile);

		// The import blocks differ in specifier only (the package name
		// in the doc, a relative path in the tested file), so compare
		// the imported names per specifier pair.
		const names = (text: string, specifier: string): string[] => {
			const found = new Set<string>();
			for (const match of text.matchAll(
				/import \{([^}]*)\} from "([^"]+)";/gs,
			)) {
				if (match[2] !== specifier) continue;
				for (const part of (match[1] ?? "").split(",")) {
					const name = part.trim().replace(/^type\s+/, "");
					if (name !== "") found.add(name);
				}
			}
			return [...found].sort();
		};
		const fileText = file.join("\n");
		expect(names(doc, "soroban-guard")).toEqual(
			names(fileText, "../../src/index.ts"),
		);
		expect(names(doc, "@stellar/stellar-sdk")).toEqual(
			names(fileText, "@stellar/stellar-sdk"),
		);
		expect(names(doc, "@stellar/stellar-sdk/contract")).toEqual(
			names(fileText, "@stellar/stellar-sdk/contract"),
		);
	});

	it("is linked from usage.md", () => {
		const usage = readFileSync(
			new URL("../../../../docs/usage.md", import.meta.url),
			"utf8",
		);
		expect(usage).toContain("(library.md)");
	});
});
