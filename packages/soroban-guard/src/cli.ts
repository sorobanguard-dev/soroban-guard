#!/usr/bin/env node
import { readFileSync, writeSync } from "node:fs";
import { parseArgs } from "node:util";
import { type Account, Keypair, rpc, StrKey } from "@stellar/stellar-sdk";
import { KeypairSigner } from "@stellar/stellar-sdk/contract";
import { createCliProgress, shortCheckId } from "./cli-progress.ts";
import { supportsColor, terminalText } from "./core/ansi.ts";
import { TESTNET_PASSPHRASE, writeRefusalReason } from "./core/consent.ts";
import { errorText, redactSecretSeeds } from "./core/error-text.ts";
import { fundAccountInLedger, loadSourceAccount } from "./core/funding.ts";
import { RPC_TIMEOUT_MS } from "./core/invoke.ts";
import { renderJsonReport } from "./core/json-report.ts";
import { renderMarkdownReport } from "./core/md-report.ts";
import { renderPretty } from "./core/pretty.ts";
import { redactCheckResult } from "./core/redact-result.ts";
import {
	exitCodeFor,
	publicRpcUrl,
	redactRpcUrl,
	renderReport,
} from "./core/report.ts";
import { runSuite } from "./core/runner.ts";
import { inspectContract } from "./core/spec.ts";
import type { CheckResult } from "./core/types.ts";
import type { Party, Sep41Context } from "./sep41/context.ts";
import { sep41Suite, withCoverageGaps } from "./sep41/index.ts";
import { noteSettled } from "./sep41/write.ts";

const USAGE =
	"usage: soroban-guard <contract-id> [--rpc-url URL] [--passphrase P] [--format text|md|json] [--details] [--progress|--no-progress] [--no-color] [--allow-http] [--allow-non-testnet-write] [--version]";

const HELP = `${USAGE}

Run the SEP-41 conformance suite against a deployed token.

Options:
  --rpc-url URL              Soroban RPC endpoint (default: $SOROBAN_RPC_URL or Testnet)
  --passphrase P             Network passphrase (default: $NETWORK_PASSPHRASE or Testnet)
  --format text|md|json      Report format (default: text)
  --details                  Every check in the interactive text report
  --progress, --no-progress  Force or suppress progress on stderr
  --no-color                 Disable colour
  --allow-http               Allow a plain-HTTP RPC endpoint
  --allow-non-testnet-write  Permit writes outside Testnet, Futurenet and standalone
  --version, -V              Print the version
  --help, -h                 Print this help

Environment:
  OWNER_SECRET        holder signing key; without a signing key writes report UNVERIFIABLE
  OWNER_ADDRESS       holder address when no secret is set
  SPENDER_SECRET      spender signing key for delegated checks
  SPENDER_ADDRESS     spender address when no secret is set
  SOROBAN_RPC_URL     RPC endpoint when --rpc-url is omitted
  NETWORK_PASSPHRASE  network identity when --passphrase is omitted

Unset both OWNER_SECRET and SPENDER_SECRET to disable signed checks.

Exit codes: 0 conformant, 1 finding, 2 evidence incomplete or the run could not finish.`;

/**
 * The version in the manifest next to this file — `package.json` sits
 * beside both `src/cli.ts` and the compiled `dist/cli.js`, so one relative
 * path serves development and the published binary alike.
 */
function packageVersion(): string {
	try {
		const manifest = JSON.parse(
			readFileSync(new URL("../package.json", import.meta.url), "utf8"),
		) as { version?: unknown };
		if (typeof manifest.version === "string" && manifest.version !== "") {
			return manifest.version;
		}
	} catch {
		// Fall through to unknown below: a version command must never fail
		// because metadata is unreadable.
	}
	return "unknown";
}

/**
 * Drain-safe write before exiting: console.log + process.exit can truncate
 * piped output, because the write may still sit in userland when the
 * process dies. The write callback fires once the bytes are flushed, so
 * exiting there cannot cut the output short.
 */
async function writeAndExit(text: string): Promise<never> {
	await new Promise<void>((resolve) => {
		process.stdout.write(text, () => resolve());
	});
	process.exit(0);
}

const FORMATS = ["text", "md", "json"] as const;
type Format = (typeof FORMATS)[number];

function isFormat(value: string): value is Format {
	return (FORMATS as readonly string[]).includes(value);
}

/**
 * Format named on the command line, read without parseArgs.
 *
 * When parsing itself fails there is no parsed value to consult, but a
 * `--format json` still decides where the error goes. The scan is
 * deliberately simple: only the exact value json matters here, and a
 * malformed invocation is already an error.
 */
function formatFromArgv(argv: readonly string[]): Format {
	for (const [index, arg] of argv.entries()) {
		if (arg === "--format=json") {
			return "json";
		}
		if (arg === "--format" && argv[index + 1] === "json") {
			return "json";
		}
	}
	return "text";
}

/**
 * One error path for both humans and machines. With `--format json`,
 * stdout carries exactly one JSON document, the error object, so a
 * consumer never has to parse prose or merge stderr with a report.
 *
 * The write is synchronous on purpose: `process.exit` does not wait for a
 * buffered stream, and a long message through a pipe would be cut at the
 * pipe buffer. `writeSync` blocks until the reader has taken the bytes.
 */
let redactForOutput = (text: string): string => redactSecretSeeds(text);

function failWith(format: Format, message: string): never {
	const safe = redactForOutput(message);
	if (format === "json") {
		writeSync(
			1,
			`${JSON.stringify({
				schema: "soroban-guard/error@1",
				error: safe,
				exitCode: 2,
			})}\n`,
		);
	} else {
		// Terminal text: control characters that reorder or hide text
		// (newline, ESC, bidi overrides) become spaces so one check's
		// error cannot split across lines or swallow the next. JSON
		// output stays JSON-encoded and is not touched here.
		writeSync(2, `${terminalText(safe)}\n`);
	}
	process.exit(2);
}

/** The CLI's own flag names, safe to repeat in an error. */
const OWN_OPTIONS = new Set([
	"--rpc-url",
	"--passphrase",
	"--format",
	"--details",
	"--progress",
	"--no-progress",
	"--no-color",
	"--allow-http",
	"--allow-non-testnet-write",
	"--help",
	"--version",
	"-h",
	"-V",
]);

/**
 * A parse error with any unknown option stripped. The value can be a secret
 * pasted into the wrong slot (`--S...`), and the library quotes it whole.
 */
function argumentError(error: unknown): string {
	const message = errorText(error);
	const unknown = /Unknown option '([^']+)'/.exec(message)?.[1];
	if (unknown === undefined) {
		return message;
	}
	return OWN_OPTIONS.has(unknown)
		? `unknown option ${unknown}`
		: "unknown option";
}

let positionals: string[];
let values: {
	"rpc-url"?: string;
	passphrase?: string;
	format?: string;
	details?: boolean;
	progress?: boolean;
	"no-progress"?: boolean;
	"no-color"?: boolean;
	"allow-http"?: boolean;
	"allow-non-testnet-write"?: boolean;
	help?: boolean;
	version?: boolean;
};
try {
	({ positionals, values } = parseArgs({
		allowPositionals: true,
		options: {
			"rpc-url": { type: "string" },
			passphrase: { type: "string" },
			format: { type: "string" },
			details: { type: "boolean" },
			progress: { type: "boolean" },
			"no-progress": { type: "boolean" },
			"no-color": { type: "boolean" },
			"allow-http": { type: "boolean" },
			"allow-non-testnet-write": { type: "boolean" },
			help: { type: "boolean", short: "h" },
			version: { type: "boolean", short: "V" },
		},
	}));
} catch (error) {
	failWith(
		formatFromArgv(process.argv.slice(2)),
		`invalid arguments: ${argumentError(error)}\n${USAGE}`,
	);
}

const [rawContractId, ...extraPositionals] = positionals;
// Lenient unlike --help: every major CLI prints its version regardless of
// what else was passed, and a version probe must not become a usage error.
if (values.version) {
	await writeAndExit(`${packageVersion()}\n`);
}

// Resolved before argument validation so every usage error can honour the
// requested output format. A bad --format value itself stays plain text:
// there is no valid format to route it through yet.
const rawFormat = nonEmpty(values.format) ?? "text";
if (!isFormat(rawFormat)) {
	writeSync(2, `invalid --format (expected ${FORMATS.join(", ")})\n`);
	process.exit(2);
}
const format: Format = rawFormat;

function fail(message: string): never {
	return failWith(format, message);
}

// Any positional alongside --help is a usage error, not a help request,
// so `--help extra-garbage` exits 2 with usage like any stray argument.
if (extraPositionals.length > 0 || (values.help && positionals.length > 0)) {
	fail(USAGE);
}
if (values.help) {
	await writeAndExit(`${HELP}\n`);
}

const contractId = nonEmpty(rawContractId);
if (!contractId) {
	fail(USAGE);
}
if (!StrKey.isValidContract(contractId)) {
	fail(
		"invalid contract ID: expected a 56-character contract address starting with C",
	);
}

/**
 * Resolve one role's address and, when this run holds the key, its signer.
 *
 * `<ROLE>_SECRET` is the stronger source: a secret key contains its own
 * public key, so it settles the address by itself. `<ROLE>_ADDRESS` alone
 * gives reads a real holder to observe while leaving writes UNVERIFIABLE.
 * Neither generates a throwaway — reads still observe something, writes
 * still report honestly.
 *
 * A secret that disagrees with a supplied address is a misconfiguration,
 * not a preference to resolve: reading one account's balance while signing
 * as another produces a FAIL that says nothing about the contract. So it
 * exits rather than picking a winner, the same way a blank passphrase does.
 */
function resolveRole(
	role: "OWNER" | "SPENDER",
	// A signer binds the network it signs for, so the passphrase is a
	// parameter rather than a closed-over const: the ordering constraint is
	// then visible in the signature instead of being a TDZ throw waiting for
	// whoever reorders CLI setup next.
	networkPassphrase: string,
): Party {
	const declared = nonEmpty(process.env[`${role}_ADDRESS`]);
	const secret = nonEmpty(process.env[`${role}_SECRET`]);
	if (declared !== undefined && !StrKey.isValidEd25519PublicKey(declared)) {
		fail(
			`invalid ${role}_ADDRESS: expected a public account address starting with G`,
		);
	}
	if (secret === undefined) {
		return {
			address: declared ?? Keypair.random().publicKey(),
			isThrowaway: declared === undefined,
		};
	}
	let keypair: Keypair;
	try {
		keypair = Keypair.fromSecret(secret);
	} catch {
		// Never echo the value — it is a private key.
		fail(`invalid ${role}_SECRET: not a valid S... secret key`);
	}
	const address = keypair.publicKey();
	if (declared !== undefined && declared !== address) {
		fail(
			`${role}_SECRET is the key for ${address}, but ${role}_ADDRESS is ${declared}`,
		);
	}
	return {
		address,
		// KeypairSigner is a Signer already — it carries the address it signs
		// as, so there is no pair of fields to keep in sync. The SDK's own
		// basicNodeSigner docs point here for exactly that reason.
		signer: new KeypairSigner(keypair, networkPassphrase),
		isThrowaway: false,
	};
}

/** Empty/blank flags behave as unset: `--rpc-url ""` must fall back to env
 * and defaults exactly like an omitted flag, not reach the SDK as "". */
function nonEmpty(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

/**
 * The passphrase is network identity, not a free string: never trim it
 * (trimming " X " into "X" would silently switch networks), and refuse a
 * blank one instead of falling back — silent defaults hide misconfig.
 */
function resolvePassphrase(value: string | undefined): string {
	if (value === undefined) {
		return TESTNET_PASSPHRASE;
	}
	if (value.trim() === "") {
		fail("passphrase must not be blank");
	}
	if (value !== value.trim()) {
		console.error("warning: passphrase has surrounding whitespace");
	}
	return value;
}

// --details means "show every check in the interactive text report"; the md
// and json renderers always carry every result, so say so once rather than
// let the flag look like it changed something.
if (values.details === true && format !== "text") {
	console.error(
		`note: --details applies only to the text report; ignored with --format ${format}`,
	);
}

const rpcUrl = (
	nonEmpty(values["rpc-url"]) ??
	nonEmpty(process.env.SOROBAN_RPC_URL) ??
	"https://soroban-testnet.stellar.org"
).replace(/\/+$/, "");
let parsedRpc: URL;
try {
	parsedRpc = new URL(rpcUrl);
} catch {
	// Never echo the value: an RPC URL can carry a key in its userinfo,
	// path or query, and this message reaches both stdout and logs.
	fail(
		"invalid RPC URL: expected an absolute URL, for example https://soroban-testnet.stellar.org",
	);
}
if (parsedRpc.username !== "" || parsedRpc.password !== "") {
	fail(
		"invalid RPC URL: credentials in the URL are not supported; use an endpoint without userinfo",
	);
}
// Redacted once, at the boundary: everything downstream (md committed to
// git, json travelling through CI artifacts) must only ever see the safe
// form, never the raw URL with its embedded keys.
const reportedRpcUrl = publicRpcUrl(rpcUrl);
// The SDK quotes the endpoint in its own errors, so every message leaving
// the process passes through the same redaction as the persisted report.
// The loaded keys are removed by value as well: the pattern match stops at
// a neighbouring base32 character, and these are the keys that matter most.
const loadedSecrets = [process.env.OWNER_SECRET, process.env.SPENDER_SECRET]
	.map((secret) => secret?.trim() ?? "")
	.filter((secret) => /^S[A-Z2-7]{55}$/.test(secret));
redactForOutput = (text) =>
	redactSecretSeeds(
		loadedSecrets.reduce(
			(redacted, secret) =>
				redacted.split(secret).join("<redacted secret key>"),
			redactRpcUrl(text, rpcUrl),
		),
	);
const networkPassphrase = resolvePassphrase(
	values.passphrase ?? process.env.NETWORK_PASSPHRASE,
);

const parties = {
	owner: resolveRole("OWNER", networkPassphrase),
	spender: resolveRole("SPENDER", networkPassphrase),
};

// One line so a reader knows what the run can establish before the checks
// start: without a signer every write is UNVERIFIABLE by construction.
if (
	values["no-progress"] !== true &&
	(process.stderr.isTTY === true || values.progress === true)
) {
	const ownerSigns = parties.owner.signer !== undefined;
	const spenderSigns = parties.spender.signer !== undefined;
	const mode = ownerSigns
		? spenderSigns
			? "signed run: holder and spender keys"
			: "signed run: holder key"
		: spenderSigns
			? "signed run: spender key"
			: "read-only run: no signing keys; writes report UNVERIFIABLE";
	console.error(mode);
}

/**
 * One render path for every output site — the early exits and the full run.
 *
 * `ranAt` is taken once rather than inside each renderer: the run has a
 * single timestamp, and a renderer that read the clock itself could not be
 * tested against a fixed expectation.
 */
const ranAt = new Date().toISOString();
// Rebound as a non-optional local: the `process.exit` above proves it is
// set, but that narrowing does not follow a `const` into a function body.
const target: string = contractId;
/**
 * Redact the endpoint from a result on its way to any renderer: a check's
 * actual/expected prose and its error evidence can quote an SDK message
 * that names the RPC URL.
 */
function redactResult(result: CheckResult): CheckResult {
	return redactCheckResult(result, redactForOutput);
}

function render(results: readonly CheckResult[]): string {
	const common = {
		standard: sep41Suite.standard,
		contractId: target,
		results: results.map(redactResult),
	};
	if (format === "json") {
		return renderJsonReport({
			...common,
			ranAt,
			rpcUrl: reportedRpcUrl,
			toolVersion: packageVersion(),
		});
	}
	if (format === "md") {
		return renderMarkdownReport({ ...common, ranAt, rpcUrl: reportedRpcUrl });
	}
	// Two different refusals, two different answers. `--no-color` and a
	// non-terminal stdout drop to the flat renderer, because a redirected
	// report should be one line per check for grep and diff. `NO_COLOR` does
	// not come through here: it reaches `supportsColor` below and yields the
	// grouped layout without escapes, which is what that standard asks for —
	// no colour, not a different report.
	if (values["no-color"] === true || !process.stdout.isTTY) {
		return renderReport(common);
	}
	return renderPretty({
		...common,
		color: supportsColor(process.stdout),
		// `columns` is 0 on some redirected/TTY-less descriptors; `??` would
		// keep it and wrap at zero.
		width: process.stdout.columns || 100,
		...(values.details === true
			? {}
			: {
					compact: {
						label: shortCheckId,
						highlightIds: [
							"sep41-transfer",
							"sep41-transfer_from",
							"sep41-transfer_from-expired",
						],
					},
				}),
	});
}

const refusal = writeRefusalReason({
	willSign:
		parties.owner.signer !== undefined || parties.spender.signer !== undefined,
	passphrase: networkPassphrase,
	rpcHostname: new URL(rpcUrl).hostname,
	override: values["allow-non-testnet-write"] === true,
});
if (refusal !== null) {
	fail(refusal);
}

const terminal = process.stderr.isTTY === true;
const interactive = terminal && process.env.TERM !== "dumb";
const progress =
	values["no-progress"] !== true && (terminal || values.progress === true)
		? createCliProgress(sep41Suite.checks, process.stderr, {
				interactive,
				color:
					interactive &&
					values["no-color"] !== true &&
					supportsColor(process.stderr),
			})
		: undefined;

async function assess(): Promise<CheckResult[]> {
	let server: rpc.Server;
	let source: Account;
	let specFunctions: readonly string[] | null;
	// The run's own funding is a transaction like its writes: reads after it
	// must describe state from the ledger it landed in, or after.
	const soundness: Sep41Context["soundness"] = {};
	try {
		progress?.stage("inspecting contract");
		// The SDK validates the transport scheme eagerly and throws outside any
		// RPC call, so construction lives inside the guarded block too.
		// Order inside is deliberate: inspect first, so a missing ID exits
		// before spending faucet quota or waiting out polls; fund next
		// (check-first, owner only: it sources and signs every call, and an
		// untouched funded account costs nothing); load last, so a
		// post-funding load failure genuinely means unreachable.
		server = new rpc.Server(rpcUrl, {
			allowHttp: values["allow-http"] === true,
			timeout: RPC_TIMEOUT_MS,
		});
		const inspected = await inspectContract(server, target);
		if (inspected.kind === "missing") {
			progress?.stop();
			fail(`no contract found at ${target}`);
			return [];
		}
		specFunctions = inspected.kind === "wasm" ? inspected.functions : null;
		// Fund whoever signs, because a transaction is sourced from its signer
		// and needs that account to exist and hold fees. The owner always does;
		// the spender does only when it holds a key, and an address that merely
		// receives needs nothing — so the second is conditional rather than
		// unconditional faucet spend.
		//
		// Four checks submit as the spender: transfer_from, burn_from, and the
		// two that attempt a spend the contract should refuse. Without funding,
		// a fresh SPENDER_SECRET makes all four throw and report SKIPPED, which
		// reads as "unknown" instead of the assessment that was asked for.
		// Creating an account is a write, so it asks the same question as the
		// checks' writes: a write-safe network, or the override, and an
		// endpoint that serves the network the passphrase names.
		const mayFund =
			writeRefusalReason({
				willSign: true,
				passphrase: networkPassphrase,
				rpcHostname: new URL(rpcUrl).hostname,
				override: values["allow-non-testnet-write"] === true,
			}) === null;
		if (mayFund) {
			progress?.stage("checking owner account funding");
			noteSettled(
				soundness,
				await fundAccountInLedger(server, parties.owner.address),
			);
			if (parties.spender.signer !== undefined) {
				progress?.stage("checking spender account funding");
				// The spender signs four checks. If it cannot be funded, those
				// four report it and the rest of the run goes on.
				try {
					noteSettled(
						soundness,
						await fundAccountInLedger(server, parties.spender.address),
					);
				} catch (error) {
					process.stderr.write(
						`${terminalText(redactForOutput(`warning: the spender account could not be funded (${errorText(error)}); the checks it signs will report it`))}\n`,
					);
				}
			}
		}
		progress?.stage("loading owner account");
		try {
			source = await loadSourceAccount(server, parties.owner.address);
		} catch (error) {
			if (!mayFund && /failed to find an entry/i.test(errorText(error))) {
				throw new Error(
					`the holder account ${parties.owner.address} does not exist on this network, and the CLI creates accounts only where it may write. Set OWNER_ADDRESS to an existing account`,
				);
			}
			throw error;
		}
	} catch (error) {
		progress?.stop();
		fail(`cannot prepare run: ${errorText(error)}`);
		return [];
	}
	const ctx: Sep41Context = {
		server,
		contractId: target,
		...(progress === undefined ? {} : { onWait: progress.stage }),
		source,
		networkPassphrase,
		specFunctions,
		parties,
		// Fresh per run: grants established by earlier checks are fresh by
		// construction, which is the only expiry proof allowance() can give.
		establishedAllowances: new Set(),
		// Fresh per run: what one contract's accounting did says nothing about
		// the next one's.
		soundness,
	};

	return withCoverageGaps(await runSuite(sep41Suite, ctx, progress?.check));
}

const results = await assess().finally(() => progress?.stop());
console.log(render(results));
process.exitCode = exitCodeFor(results);
