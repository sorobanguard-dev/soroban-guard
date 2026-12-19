import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";

// Every test here waits on child processes, some on seven in a row. The
// processes' own 60-second limit catches a hang, so vitest's 5-second
// default would only fail a busy machine's slow but correct run.
vi.setConfig({ testTimeout: 60_000 });

/** Exercise the CLI in a subprocess with an isolated environment. */
const CLI = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
const CONTRACT = "CBDMISFO47JSINAYSIPLDLJ6RZMP2L3MVLQPBSJ6YQO64V4XERIZZR54";

function run(
	args: string[],
	env: Record<string, string> = {},
	preload?: string,
) {
	const imports = preload === undefined ? [] : ["--import", preload];
	const result = spawnSync(process.execPath, [...imports, CLI, ...args], {
		encoding: "utf8",
		// Only what is passed: a developer's own OWNER_SECRET or RPC URL must
		// not leak in and change which path the CLI takes.
		env: { PATH: process.env.PATH ?? "", ...env },
		// spawnSync blocks the worker, so vitest's own timeout cannot fire:
		// a regression that reaches the network would otherwise hang CI.
		// The limit only has to catch a hang. A full-suite run takes about a
		// second, but a busy machine can stretch it far past that, and a
		// tight limit then fails a run that was merely slow.
		timeout: 60_000,
	});
	if (result.status === null) {
		throw new Error(
			`cli did not exit (${result.signal ?? result.error?.message}): ${result.stderr}`,
		);
	}
	return { code: result.status, out: result.stdout, err: result.stderr };
}

/**
 * Run the CLI with a reader that stops draining stdout for a moment.
 *
 * A pipe holds only so much, so a writer that exits without waiting is cut
 * at the buffer boundary. Pausing the read end makes that boundary arrive
 * while the child is still writing, which is the failure the drain has to
 * survive.
 */
function runWithPausedStdout(
	args: string[],
	pauseMs: number,
): Promise<{ code: number | null; out: string; err: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [CLI, ...args], {
			env: { PATH: process.env.PATH ?? "" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			out += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			err += chunk;
		});
		child.stdout.pause();
		setTimeout(() => child.stdout.resume(), pauseMs);
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, out, err }));
	});
}

describe("cli progress", () => {
	// Exercise the real CLI, runner and renderer without a network or keys.
	const source = `
		import { rpc, SorobanDataBuilder, xdr } from ${JSON.stringify(import.meta.resolve("@stellar/stellar-sdk"))};
		rpc.Server.prototype.getContractInstance = async () => ({ executable: xdr.ContractExecutable.contractExecutableStellarAsset() });
		rpc.Server.prototype.getLedgerEntry = async () => ({ val: { type: "account", account: { seqNum: 1n } } });
		rpc.Server.prototype.simulateTransaction = async (tx) => ({
			_parsed: true, latestLedger: 100, events: [], transactionData: new SorobanDataBuilder(),
			result: { retval: tx.operations[0].func.invokeContract.functionName.toString() === "decimals" ? xdr.ScVal.scvU32(7) : xdr.ScVal.scvVoid() },
		});
		if (process.env.TEST_TTY) Object.defineProperty(process.stderr, "isTTY", { value: true });
		if (process.env.TEST_STDOUT_TTY) {
			Object.defineProperty(process.stdout, "isTTY", { value: true });
			Object.defineProperty(process.stdout, "columns", { value: 100 });
		}
	`;
	const preload = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
	const args = [CONTRACT, "--format", "json"];

	it("keeps piped stderr quiet by default", () => {
		const { code, out, err } = run(args, {}, preload);
		expect(code).toBe(1);
		expect(JSON.parse(out)).toMatchObject({
			exitCode: code,
			summary: { total: 16 },
		});
		expect(err).toBe("");
	});

	it("prints plain progress on stderr with --progress and leaves stdout as JSON", () => {
		const { code, out, err } = run([...args, "--progress"], {}, preload);
		const report = JSON.parse(out);
		expect(report).toMatchObject({
			schema: "soroban-guard/report@1",
			exitCode: code,
		});
		expect(report.results[0].id).toBe("sep41-decimals");
		const rows = err.split("\n").filter((row) => row.startsWith("["));
		expect(rows).toHaveLength(16);
		expect(rows[0]).toMatch(/^\[ 1\/16\] decimals +\(\d+\.\d+s\) {2}PASS$/);
		expect(rows[1]).toMatch(/^\[ 2\/16\] balance +\(\d+\.\d+s\) {2}FAIL$/);
		expect(rows[15]).toMatch(/^\[16\/16\] transfer_from-expired /);
		expect(new Set(rows.map((row) => row.lastIndexOf(" "))).size).toBe(1);
		expect(err).not.toContain("sep41-");
		expect(err).not.toContain("\u001B");
	});

	it("shows a live line with terminal stderr and accepts --no-progress", () => {
		const env = { TEST_TTY: "1" };
		const interactive = run(args, env, preload);
		expect(JSON.parse(interactive.out).summary.total).toBe(16);
		expect(interactive.err).toContain("\r\u001B[2K0/16 complete");
		expect(run([...args, "--no-progress"], env, preload).err).toBe("");
	});

	it("colors only the trailing verdict on terminal stderr", () => {
		const { out, err } = run(args, { TEST_TTY: "1" }, preload);
		const rows = err.replaceAll("\r\u001B[2K", "\n").split("\n");
		expect(
			rows.find((row) => row.startsWith("[ 1/16]"))?.split("\u001B"),
		).toEqual([
			expect.stringMatching(/^\[ 1\/16\] decimals +\(\d+\.\d+s\) {2}$/),
			"[32mPASS",
			"[0m",
		]);
		expect(
			rows.find((row) => row.startsWith("[ 2/16]"))?.split("\u001B"),
		).toEqual([
			expect.stringMatching(/^\[ 2\/16\] balance +\(\d+\.\d+s\) {2}$/),
			"[31mFAIL",
			"[0m",
		]);
		expect(out).not.toContain("\u001B");
	});

	it.each([
		["NO_COLOR", [], { NO_COLOR: "" }],
		["--no-color", ["--no-color"], {}],
	] as const)("keeps progress verdicts plain with %s", (_case, flags, env) => {
		const { err } = run(
			[...args, ...flags],
			{ ...env, TEST_TTY: "1" },
			preload,
		);
		expect(err).toMatch(/\[ 1\/16\] decimals +\(\d+\.\d+s\) {2}PASS\n/);
		expect(err).not.toContain("\u001B[32m");
	});

	// stdout is what selects the pretty renderer; NO_COLOR only drops the
	// escape bytes, so the layout under test is the real terminal one.
	it("renders the compact report by default on a terminal stdout", () => {
		const { code, out } = run(
			[CONTRACT],
			{ TEST_STDOUT_TTY: "1", NO_COLOR: "" },
			preload,
		);
		expect(code).toBe(1);
		expect(out).toContain("SEP-41 Conformance");
		expect(out).toContain("Nonconformant");
		expect(out).toContain("Findings");
		expect(out).toContain("Use --details for every check.");
		// Compact: the per-layer listing stays behind --details.
		expect(out).not.toMatch(/interface \(/);
	});

	it("shows every check with --details on a terminal stdout", () => {
		const { out } = run(
			[CONTRACT, "--details"],
			{ TEST_STDOUT_TTY: "1", NO_COLOR: "" },
			preload,
		);
		expect(out).toMatch(/interface \(\d+\/\d+\)/);
		expect(out).toMatch(/behavior \(\d+\/\d+\)/);
		expect(out).not.toContain("Use --details for every check.");
	});

	it("says once that --details is ignored by a non-text format", () => {
		const { out, err } = run([...args, "--details"], {}, preload);
		expect(JSON.parse(out).summary.total).toBe(16);
		expect(err.match(/--details/g)).toHaveLength(1);
		expect(err).toContain("ignored with --format json");
	});
});

describe("cli arguments", () => {
	it("prints the manifest version and exits 0 for --version", () => {
		const { code, out } = run(["--version"]);
		expect(code).toBe(0);
		expect(out.trim()).toMatch(/^\d+\.\d+\.\d+$/);
	});

	it("prints the version even alongside a contract id", () => {
		const { code, out } = run(["--version", CONTRACT]);
		expect(code).toBe(0);
		expect(out.trim()).toMatch(/^\d+\.\d+\.\d+$/);
	});

	it("prints usage and exits 0 for --help", () => {
		const { code, out } = run(["--help"]);
		expect(code).toBe(0);
		expect(out).toMatch(/^usage: soroban-guard <contract-id>/);
		// The tail proves the piped write drained instead of exiting early.
		expect(out.trimEnd()).toMatch(
			/Exit codes: 0 conformant, 1 finding, 2 evidence incomplete or the run could not finish\.$/,
		);
	});

	it("prints a machine-readable error for --format json", () => {
		const { code, out, err } = run([
			CONTRACT,
			"--format",
			"json",
			"--rpc-url",
			"not a url",
		]);
		expect(code).toBe(2);
		expect(err).toBe("");
		expect(JSON.parse(out)).toEqual({
			schema: "soroban-guard/error@1",
			error:
				"invalid RPC URL: expected an absolute URL, for example https://soroban-testnet.stellar.org",
			exitCode: 2,
		});
		expect(out).not.toContain("not a url");
	});

	it("prints a JSON error for an invalid contract ID and a bad secret", () => {
		const contract = run(["not-a-contract", "--format", "json"]);
		expect(contract.code).toBe(2);
		expect(JSON.parse(contract.out)).toEqual({
			schema: "soroban-guard/error@1",
			error:
				"invalid contract ID: expected a 56-character contract address starting with C",
			exitCode: 2,
		});
		const secret = run([CONTRACT, "--format", "json"], {
			OWNER_SECRET: "S-not-a-key",
		});
		expect(secret.code).toBe(2);
		expect(JSON.parse(secret.out)).toEqual({
			schema: "soroban-guard/error@1",
			error: "invalid OWNER_SECRET: not a valid S... secret key",
			exitCode: 2,
		});
	});

	it("exits 2 with usage when no contract is given", () => {
		const { code, err } = run([]);
		expect(code).toBe(2);
		expect(err).toMatch(/usage:/);
	});

	it("exits 2 for a second positional", () => {
		expect(run([CONTRACT, "extra"]).code).toBe(2);
	});

	// `--help extra-garbage` once slipped through as a help request.
	it("treats --help with a positional as a usage error", () => {
		expect(run(["--help", CONTRACT]).code).toBe(2);
	});

	// Every usage error honours the requested format, including the ones
	// raised before a contract ID is known and the parseArgs failure.
	it.each([
		["missing contract ID", ["--format", "json"]],
		["extra positional", [CONTRACT, "extra", "--format", "json"]],
		["unknown flag", [CONTRACT, "--colour", "--format", "json"]],
		["--help with a positional", ["--help", CONTRACT, "--format", "json"]],
	] as const)(
		"emits error@1 for a usage error with --format json (%s)",
		(_case, args) => {
			const { code, out, err } = run([...args]);
			expect(code).toBe(2);
			expect(err).toBe("");
			expect(JSON.parse(out)).toMatchObject({
				schema: "soroban-guard/error@1",
				exitCode: 2,
			});
		},
	);

	// Requests, not errors: help and version keep printing their text.
	it("keeps --help and --version out of the error path with --format json", () => {
		const help = run(["--help", "--format", "json"]);
		expect(help.code).toBe(0);
		expect(help.out).toMatch(/^usage: soroban-guard/);
		const version = run(["--version", "--format", "json"]);
		expect(version.code).toBe(0);
		expect(version.out.trim()).toMatch(/^\d+\.\d+\.\d+$/);
	});

	it("exits 2 for an unknown flag", () => {
		const { code, err } = run([CONTRACT, "--colour"]);
		expect(code).toBe(2);
		expect(err).toMatch(/invalid arguments/);
	});

	// Strkey carries a checksum: C and 55 As has the right shape and is
	// still not a contract id.
	it("rejects an invalid contract id with one JSON error, not a report", () => {
		const { code, err, out } = run([`C${"A".repeat(55)}`, "--format", "json"]);
		expect(code).toBe(2);
		expect(err).toBe("");
		expect(JSON.parse(out)).toMatchObject({
			schema: "soroban-guard/error@1",
			exitCode: 2,
		});
		expect(JSON.parse(out).error).toMatch(/invalid contract ID/);
	});

	it("rejects an unknown --format, naming the valid ones", () => {
		const { code, err, out } = run([CONTRACT, "--format", "xml"]);
		expect(code).toBe(2);
		// No valid format was selected, so the error stays plain text.
		expect(out).toBe("");
		expect(err).toMatch(/invalid --format \(expected text, md, json\)/);
	});

	// Terminal text strips control characters (newline, ESC, bidi overrides)
	// from redacted errors written to stderr, so one check's error cannot
	// split across lines or swallow the next. JSON output stays JSON-encoded.
	it("strips control characters from a plain fatal error", () => {
		const source = `
			import { rpc } from ${JSON.stringify(import.meta.resolve("@stellar/stellar-sdk"))};
			rpc.Server.prototype.getContractInstance = async () => {
				throw new Error("rpc said: line one\\nline two\\u001B[31m");
			};
		`;
		const preload = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
		const { code, out, err } = run([CONTRACT], {}, preload);
		expect(code).toBe(2);
		expect(out).toBe("");
		expect(err).toContain(
			"cannot prepare run: rpc said: line one line two [31m",
		);
		expect(err).not.toContain("\u001B");
		expect(err.trimEnd().split("\n")).toHaveLength(1);
	});

	it("keeps a JSON error JSON-encoded when it carries control characters", () => {
		const source = `
			import { rpc } from ${JSON.stringify(import.meta.resolve("@stellar/stellar-sdk"))};
			rpc.Server.prototype.getContractInstance = async () => {
				throw new Error("rpc said: line one\\nline two\\u001B[31m");
			};
		`;
		const preload = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
		const { code, out, err } = run([CONTRACT, "--format", "json"], {}, preload);
		expect(code).toBe(2);
		expect(err).toBe("");
		expect(out).toContain("\\n");
		expect(out).toContain("\\u001b");
		const parsed = JSON.parse(out) as { error: string };
		expect(parsed.error).toContain("\n");
		expect(parsed.error).toContain("\u001B");
	});

	// A secret pasted into the wrong slot must not reach scrollback or CI
	// logs, in either output mode.
	it.each(["json", "text"] as const)(
		"never echoes a secret pasted into an argument (%s)",
		(mode) => {
			const secret = Keypair.random().secret();
			const format = mode === "json" ? ["--format", "json"] : [];
			// A signer makes the consent gate speak, so the passphrase cases
			// reach the messages that name the network.
			const signer = { OWNER_SECRET: Keypair.random().secret() };
			const runs = [
				run([secret, ...format]),
				run([CONTRACT, "--format", secret]),
				run([CONTRACT, ...format], { OWNER_ADDRESS: secret }),
				run([CONTRACT, ...format, "--passphrase", secret], signer),
				run(
					[
						CONTRACT,
						...format,
						"--passphrase",
						secret,
						"--allow-non-testnet-write",
					],
					signer,
				),
				run([CONTRACT, ...format], {
					...signer,
					NETWORK_PASSPHRASE: secret,
				}),
				run([CONTRACT, ...format, `--${secret}`]),
			];
			for (const { out, err } of runs) {
				expect(out).not.toContain(secret);
				expect(err).not.toContain(secret);
			}
		},
	);

	it("rejects an RPC URL that does not parse", () => {
		const { code, err } = run([CONTRACT, "--rpc-url", "not a url"]);
		expect(code).toBe(2);
		expect(err).toMatch(/invalid RPC URL/);
	});

	// An RPC URL can carry a key in its userinfo, path or query. Neither
	// output stream may repeat it, in either format.
	it.each(["json", "text"] as const)(
		"does not echo a credential from an invalid RPC URL (%s)",
		(format) => {
			const password = "hunter2-super-secret";
			const { code, out, err } = run([
				CONTRACT,
				"--format",
				format,
				"--rpc-url",
				`https://user:${password}@bad url`,
			]);
			expect(code).toBe(2);
			expect(out).not.toContain(password);
			expect(err).not.toContain(password);
		},
	);

	// The write is synchronous, so even a paused reader gets the whole
	// document rather than a write cut at the pipe buffer. Argument errors
	// no longer echo their input, so the document stays bounded.
	it("writes the JSON error fully with stdout paused", async () => {
		const { code, out, err } = await runWithPausedStdout(
			[CONTRACT, "--format", "json", "--rpc-url", "not a url"],
			100,
		);
		expect(code).toBe(2);
		expect(err).toBe("");
		expect(JSON.parse(out)).toMatchObject({
			schema: "soroban-guard/error@1",
			exitCode: 2,
		});
	}, 15_000);

	// A blank passphrase must not fall back to testnet: that would switch
	// networks silently.
	it("refuses a blank passphrase", () => {
		const { code, err } = run([CONTRACT, "--passphrase", "  "]);
		expect(code).toBe(2);
		expect(err).toMatch(/passphrase must not be blank/);
	});
});

describe("cli environment", () => {
	it("uses SOROBAN_RPC_URL when no flag is given", () => {
		const { code, err } = run([CONTRACT], { SOROBAN_RPC_URL: "not a url" });
		expect(code).toBe(2);
		expect(err).toMatch(/invalid RPC URL/);
		expect(err).not.toContain("not a url");
	});

	// The flag wins: a valid env URL would otherwise let the run proceed.
	it("prefers --rpc-url over SOROBAN_RPC_URL", () => {
		const { code, err } = run([CONTRACT, "--rpc-url", "flag value"], {
			SOROBAN_RPC_URL: "https://soroban-testnet.stellar.org",
		});
		expect(code).toBe(2);
		expect(err).toMatch(/invalid RPC URL/);
		expect(err).not.toContain("flag value");
	});
});

describe("RPC URL credentials", () => {
	const cases = [
		{ scheme: "https", extra: [] as string[] },
		{ scheme: "http", extra: ["--allow-http"] },
	];
	for (const { scheme, extra } of cases) {
		const url = `${scheme}://user:hunter2@rpc.example.com`;
		it(`keeps a ${scheme} password out of the JSON error`, () => {
			const { code, out, err } = run([
				CONTRACT,
				"--format",
				"json",
				"--rpc-url",
				url,
				...extra,
			]);
			expect(code).toBe(2);
			expect(err).toBe("");
			expect(out).not.toContain("hunter2");
			expect(JSON.parse(out)).toMatchObject({
				schema: "soroban-guard/error@1",
				exitCode: 2,
			});
		});
		it(`keeps a ${scheme} password out of the text error`, () => {
			const { code, out, err } = run([CONTRACT, "--rpc-url", url, ...extra]);
			expect(code).toBe(2);
			expect(out).toBe("");
			expect(err).toContain("credentials in the URL are not supported");
			expect(err).not.toContain("hunter2");
		});
	}
});

describe.each(["OWNER", "SPENDER"])("cli %s keys", (role) => {
	// The pattern match stops at a neighbouring base32 character, so a key
	// quoted without a delimiter would slip past it. The CLI knows the
	// exact keys it loaded and removes those wherever they appear.
	it("leaves the error readable when the secret is not a key at all", () => {
		const { code, out } = run([CONTRACT, "--format", "json"], {
			[`${role}_SECRET`]: "i",
		});
		expect(code).toBe(2);
		expect(JSON.parse(out).error).toContain(`invalid ${role}_SECRET`);
	});

	it("never prints the loaded secret, even glued to other text", () => {
		const secret = Keypair.random().secret();
		const source = `
			import { rpc } from ${JSON.stringify(import.meta.resolve("@stellar/stellar-sdk"))};
			rpc.Server.prototype.getContractInstance = async () => {
				throw new Error("node said A" + process.env.${role}_SECRET + "A");
			};
		`;
		const preload = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
		const { out, err } = run(
			[CONTRACT, "--format", "json"],
			{ [`${role}_SECRET`]: secret },
			preload,
		);
		expect(out + err).not.toContain(secret);
		expect(out + err).toContain("node said");
	});

	it("rejects an invalid secret without echoing it", () => {
		const secret = "SNOTAREALSECRETKEY";
		const { code, err } = run([CONTRACT], { [`${role}_SECRET`]: secret });
		expect(code).toBe(2);
		expect(err).toMatch(new RegExp(`invalid ${role}_SECRET`));
		expect(err).not.toContain(secret);
	});

	it("rejects an invalid address without echoing it", () => {
		const { code, err } = run([CONTRACT], { [`${role}_ADDRESS`]: "GBAD" });
		expect(code).toBe(2);
		expect(err).toMatch(new RegExp(`invalid ${role}_ADDRESS: expected`));
		expect(err).not.toContain("GBAD");
	});

	// Reading one account and signing as another would FAIL the contract
	// for a misconfiguration.
	it("refuses a secret that does not match its address", () => {
		const { code, err } = run([CONTRACT], {
			[`${role}_SECRET`]: Keypair.random().secret(),
			[`${role}_ADDRESS`]: Keypair.random().publicKey(),
		});
		expect(code).toBe(2);
		expect(err).toMatch(
			new RegExp(`${role}_SECRET is the key for G[A-Z2-7]{55}, but`),
		);
	});
});

describe("cli write consent", () => {
	// Funding the spender can fail where no faucet exists. That costs the
	// four checks the spender signs, not the run: the rest still report.
	it("still reports when the spender cannot be funded", () => {
		const source = `
			import { Keypair, rpc, SorobanDataBuilder, xdr } from ${JSON.stringify(import.meta.resolve("@stellar/stellar-sdk"))};
			const xdrOf = (key) => { try { return key.toXDR("base64"); } catch { return xdr.LedgerKey.toXDR(key).toString("base64"); } };
			const spender = xdrOf(xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: Keypair.fromSecret(process.env.SPENDER_SECRET).xdrPublicKey() })));
			rpc.Server.prototype.getContractInstance = async () => ({ executable: xdr.ContractExecutable.contractExecutableStellarAsset() });
			rpc.Server.prototype.getLedgerEntry = async (key) => {
				if (xdrOf(key) === spender) throw new Error("failed to find an entry for key");
				return { val: { type: "account", account: { seqNum: 1n } }, lastModifiedLedgerSeq: 5 };
			};
			rpc.Server.prototype.fundAddress = async () => { throw new Error("No friendbot URL configured\\nfor current network\\u001B[31m"); };
			rpc.Server.prototype.simulateTransaction = async () => ({
				_parsed: true, latestLedger: 100, events: [], transactionData: new SorobanDataBuilder(),
				result: { retval: xdr.ScVal.scvVoid() },
			});
		`;
		const preload = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
		const { out, err } = run(
			[
				CONTRACT,
				"--format",
				"json",
				"--rpc-url",
				"https://mainnet.sorobanrpc.com",
				"--passphrase",
				Networks.PUBLIC,
				"--allow-non-testnet-write",
			],
			{
				OWNER_SECRET: Keypair.random().secret(),
				SPENDER_SECRET: Keypair.random().secret(),
			},
			preload,
		);
		const report = JSON.parse(out);
		expect(report.schema).toBe("soroban-guard/report@1");
		expect(report.summary.total).toBe(16);
		expect(err).toContain(
			"warning: the spender account could not be funded (No friendbot URL configured for current network [31m)",
		);
		expect(err).not.toContain("\u001B");
		expect(err.trimEnd().split("\n")).toHaveLength(1);
	});

	// Funding creates an account, which is a write. A read-only run outside
	// the write-safe networks must not ask any faucet for one; when the
	// holder does not exist it says how to name one that does.
	it.each([
		["on Testnet", []],
		[
			"on Mainnet with --allow-non-testnet-write",
			[
				"--rpc-url",
				"https://mainnet.sorobanrpc.com",
				"--passphrase",
				Networks.PUBLIC,
				"--allow-non-testnet-write",
			],
		],
	])("still funds a missing holder %s", (_case, flags) => {
		const source = `
			import { rpc, SorobanDataBuilder, xdr } from ${JSON.stringify(import.meta.resolve("@stellar/stellar-sdk"))};
			let funded = false;
			rpc.Server.prototype.getContractInstance = async () => ({ executable: xdr.ContractExecutable.contractExecutableStellarAsset() });
			rpc.Server.prototype.getLedgerEntry = async () => {
				if (!funded) throw new Error("failed to find an entry for key");
				return { val: { type: "account", account: { seqNum: 1n } }, lastModifiedLedgerSeq: 5 };
			};
			rpc.Server.prototype.fundAddress = async () => { funded = true; process.stderr.write("FAUCET CALLED\\n"); return {}; };
			rpc.Server.prototype.simulateTransaction = async () => ({
				_parsed: true, latestLedger: 100, events: [], transactionData: new SorobanDataBuilder(),
				result: { retval: xdr.ScVal.scvVoid() },
			});
		`;
		const preload = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
		const { err } = run([CONTRACT, "--format", "json", ...flags], {}, preload);
		expect(err).toContain("FAUCET CALLED");
	});

	it.each([
		["with the Mainnet passphrase", ["--passphrase", Networks.PUBLIC]],
		// The passphrase defaults to Testnet; the endpoint says otherwise.
		["with the default passphrase", []],
	])(
		"never funds an account for a read-only run on a Mainnet endpoint %s",
		(_case, flags) => {
			const source = `
			import { rpc, xdr } from ${JSON.stringify(import.meta.resolve("@stellar/stellar-sdk"))};
			rpc.Server.prototype.getContractInstance = async () => ({ executable: xdr.ContractExecutable.contractExecutableStellarAsset() });
			rpc.Server.prototype.getLedgerEntry = async () => { throw new Error("failed to find an entry for key"); };
			rpc.Server.prototype.fundAddress = async () => { process.stderr.write("FAUCET CALLED\\n"); return {}; };
		`;
			const preload = `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
			const { code, out, err } = run(
				[
					CONTRACT,
					"--format",
					"json",
					"--rpc-url",
					"https://mainnet.sorobanrpc.com",
					...flags,
				],
				{},
				preload,
			);
			expect(err).not.toContain("FAUCET CALLED");
			expect(code).toBe(2);
			expect(JSON.parse(out).error).toContain("OWNER_ADDRESS");
		},
	);

	it("refuses to sign on mainnet without the override", () => {
		const { code, err } = run(
			[
				CONTRACT,
				"--passphrase",
				Networks.PUBLIC,
				"--rpc-url",
				"https://rpc.example.invalid",
			],
			{ OWNER_SECRET: Keypair.random().secret() },
		);
		expect(code).toBe(2);
		expect(err).toMatch(/refusing to sign on .*testnet-only/);
	});

	it("refuses a passphrase that does not match a known RPC host", () => {
		const { code, err } = run([CONTRACT, "--passphrase", Networks.FUTURENET], {
			OWNER_SECRET: Keypair.random().secret(),
		});
		expect(code).toBe(2);
		expect(err).toMatch(/network mismatch: soroban-testnet\.stellar\.org/);
	});
});
