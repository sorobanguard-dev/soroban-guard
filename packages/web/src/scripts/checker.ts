/**
 * The page: collect an address, connect a wallet, run the suite, render it.
 *
 * Every verdict on screen comes from the shared check implementation — this
 * file decides nothing about conformance. What it owns is the part a
 * terminal gets for free: telling the visitor what will happen before it
 * happens, and what went wrong in terms they can act on.
 */

import { errorText } from "soroban-guard/src/core/error-text.ts";
import { renderJsonReport } from "soroban-guard/src/core/json-report.ts";
import { renderMarkdownReport } from "soroban-guard/src/core/md-report.ts";
import { reportOverview } from "soroban-guard/src/core/report-overview.ts";
import {
	type CheckResult,
	STATUS_GLYPH,
} from "soroban-guard/src/core/types.ts";
import { checkAnchor, displayId } from "../data/check-id.ts";
import {
	DEMO_CONTRACT,
	DEMO_FAUCET_UNITS,
	isDemoContract,
} from "../data/demo.ts";
import { explainFailure, forBrowser } from "../data/wording.ts";
import { REQUIRED_IDS } from "./checker-ids.ts";
import {
	connect,
	isFreighterInstalled,
	WALLET_LINK,
	WALLET_MISSING,
	WalletError,
	walletNetwork,
} from "./freighter.ts";
import { mayStillLand, owedSendBack } from "./owed.ts";
import {
	type Cleanup,
	claimDemoTokens,
	inspectTarget,
	looksLikeAccountId,
	looksLikeContractId,
	pageText,
	type RunRequest,
	runChecks,
	type Settlement,
	STROOPS_PER_XLM,
	spendableXlm,
	tokenBalance,
	transactionStatus,
	type Unresolved,
} from "./run.ts";

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const TESTNET_RPC = "https://soroban-testnet.stellar.org";

// The glyphs come from core, not a copy here: one export, one set of
// symbols, so the page and the CLI print the same one for each status.

function el<T extends HTMLElement>(id: string): T {
	const found = document.getElementById(id);
	if (found === null) {
		throw new Error(`missing element: #${id}`);
	}
	return found as T;
}

const form = el<HTMLFormElement>(REQUIRED_IDS.form);
const contractInput = el<HTMLInputElement>(REQUIRED_IDS.contract);
const spenderInput = el<HTMLInputElement>(REQUIRED_IDS.spender);
const connectButton = el<HTMLButtonElement>(REQUIRED_IDS.connect);
// `runButton`, not the section: the section owns `#run` as a scroll
// anchor, and `el()` would find it, cast it to a button, and leave the
// control permanently disabled without ever throwing.
const runButton = el<HTMLButtonElement>(REQUIRED_IDS.runButton);
const walletState = el<HTMLParagraphElement>(REQUIRED_IDS.walletState);
const report = el<HTMLElement>(REQUIRED_IDS.report);
const progress = el<HTMLParagraphElement>(REQUIRED_IDS.progress);
const rows = el<HTMLOListElement>(REQUIRED_IDS.rows);
const overview = el<HTMLElement>(REQUIRED_IDS.overview);
const summary = el<HTMLHeadingElement>(REQUIRED_IDS.summary);
const summaryMeta = el<HTMLParagraphElement>(REQUIRED_IDS.summaryMeta);
const highlights = el<HTMLUListElement>(REQUIRED_IDS.highlights);
const copyMarkdown = el<HTMLButtonElement>(REQUIRED_IDS.copyMarkdown);
const copyJson = el<HTMLButtonElement>(REQUIRED_IDS.copyJson);
const useDemoButton = el<HTMLButtonElement>(REQUIRED_IDS.useDemo);
const faucetButton = el<HTMLButtonElement>(REQUIRED_IDS.faucet);

let connected: string | null = null;
let lastResults: readonly CheckResult[] = [];
/**
 * When the last run happened, ISO-8601.
 *
 * The renderers take this rather than reading the clock, so their output is
 * reproducible in a test — which means the page has to remember it, not
 * stamp a fresh `now` each time someone copies the report.
 */
let lastRanAt = "";

/** Guards against a second run starting while one is in flight. */
let running = false;
/**
 * Whether the visitor clicked or typed while the run was going. A click on
 * non-focusable content leaves focus on the body, which is otherwise
 * indistinguishable from never having moved it.
 */
let interactedDuringRun = false;

function noteInteraction(): void {
	if (running) {
		interactedDuringRun = true;
	}
}
document.addEventListener("pointerdown", noteInteraction, { capture: true });
document.addEventListener("keydown", noteInteraction, { capture: true });

/**
 * A faucet claim waiting in Freighter or on the ledger. The run guard's
 * mirror image: `running` keeps a claim from landing mid-run, and this
 * keeps a run — or a second claim — from starting while one is in flight,
 * since a claim that lands mid-run moves the balance a check is measuring.
 */
let claiming = false;

/**
 * A retried send-back from the temporary account, in flight. Blocks a new
 * run for the same reason `claiming` does: units landing in the wallet
 * mid-run move the balance a check is measuring.
 */
let returning = false;

/**
 * The send-back still owed from the last run, while the page holds the
 * temporary account's key. The retry button lives in `progress`, which a
 * new run overwrites — so without this, Run would drop the only reference
 * to the key and strand the units.
 */
const owed = owedSendBack<Cleanup>();

/**
 * The oldest ledger the page's token reads and writes must describe: the
 * latest by which a transaction this page knows of may have moved the
 * wallet's balance. Raised by every ledger a run, a status check or a
 * faucet claim reports a transaction settling in, and by a cleanup's
 * `closedAfterDeadline` (see `Cleanup`). An RPC backend behind it would
 * answer with state from before that transaction.
 */
let readsFrom: number | undefined;

/** Raise `readsFrom` to `ledger`, when there is one. */
function holdFrom(ledger: number | undefined): void {
	if (ledger !== undefined) {
		readsFrom = Math.max(readsFrom ?? 0, ledger);
	}
}

/** `request`, held to `readsFrom` as it stands now. */
function heldTo<T extends object>(request: T): T & { minLedger?: number } {
	return readsFrom === undefined
		? request
		: { ...request, minLedger: readsFrom };
}

/** The demo token, on the network the page uses. */
type Target = Pick<RunRequest, "contractId" | "rpcUrl" | "networkPassphrase">;

/**
 * A transaction the page sent and could not confirm, while it may still
 * land and move the wallet's balance under a run's checks or a claim's
 * read: a faucet claim, or a run's write that no cleanup waits on. Run and
 * the faucet wait, and the control it blocks looks it up again (see
 * `showSettlement`) until it lands, fails, or can no longer land: the
 * faucet button for a claim, Run for a run's write.
 */
let waitingOn:
	| {
			readonly kind: Waiting;
			readonly tx: Unresolved;
			readonly target: Target;
			readonly holder: string;
	  }
	| undefined;

type Waiting = "claim" | "write";

/** How the page names a transaction of each kind, and the button that checks it. */
const WAITING = {
	claim: { name: "The faucet transaction", check: "Check the faucet claim" },
	write: {
		name: "The run's transaction",
		check: "Check the last run's transaction",
	},
} as const;

/** What is in flight, as the reason another action must wait, or `undefined`. */
function busy(): string | undefined {
	if (running) {
		return "A run is in progress — wait for it to finish.";
	}
	if (claiming) {
		return "A faucet claim is in progress — wait for it to land.";
	}
	if (returning) {
		return "Units are still being sent back from the last run — wait for that to finish.";
	}
	return undefined;
}

/**
 * Why an action that may send a transaction cannot start now, or
 * `undefined` when it can: something in flight, or a transaction the page
 * sent that may still land and move what the new one reads. Run, a new
 * faucet claim and a cleanup's retry all ask this. `own` is the pending
 * transaction the action itself settles, which never blocks it; a lookup
 * that sends nothing asks only `busy`.
 */
function blockedBy(own?: "cleanup"): string | undefined {
	const inFlight = busy();
	if (inFlight !== undefined) {
		return inFlight;
	}
	if (waitingOn !== undefined) {
		const { name, check } = WAITING[waitingOn.kind];
		return `${name} may still land — press “${check}” first.`;
	}
	const owing = owed.pending();
	if (own !== "cleanup" && owing !== undefined && mayStillLand(owing)) {
		return `A transaction the last run's cleanup waits on may still land — press “${retryLabel(owing)}” first.`;
	}
	return undefined;
}

/** The button that tries a cleanup again, named for what it will do. */
function retryLabel(cleanup: Cleanup): string {
	return "failed" in cleanup && cleanup.pendingTxHash !== undefined
		? "Check transaction status"
		: "Try sending them back again";
}

/**
 * Say what happened to the temporary account's units — and, while the
 * page still holds that account's key, offer to try again. The key lives
 * only in this tab; without a retry, a failed send-back would leave the
 * units unreachable.
 */
function showCleanup(cleanup: Cleanup): void {
	owed.owe(
		"failed" in cleanup && cleanup.retry !== undefined ? cleanup : undefined,
	);
	holdFrom(cleanup.settledThrough);
	if ("failed" in cleanup) {
		holdFrom(cleanup.closedAfterDeadline);
	}
	// While a transaction it waits on may still land, Run and the faucet wait.
	refreshRunButton();
	refreshFaucet();
	if ("returned" in cleanup) {
		const sent =
			cleanup.returned > 0n
				? `The temporary second account sent ${cleanup.returned} unit${cleanup.returned === 1n ? "" : "s"} back to your wallet.`
				: "";
		progress.textContent =
			cleanup.discrepancy === undefined
				? sent
				: `${sent} But ${pageText(cleanup.discrepancy)}.`;
		return;
	}
	progress.textContent = `The temporary second account could not send its units back to your wallet: ${pageText(cleanup.failed)}`;
	const retry = cleanup.retry;
	if (retry === undefined) {
		return;
	}
	const button = document.createElement("button");
	button.type = "button";
	button.className = "retry-action";
	button.textContent = retryLabel(cleanup);
	button.addEventListener("click", async () => {
		// The retry may send the units again, so it waits by the same rule
		// as Run and the faucet: on anything in flight, and on any other
		// transaction that may still land.
		const blocked = blockedBy("cleanup");
		if (blocked !== undefined) {
			// Silent-button class, same as copy/no-wallet: a control that
			// visibly does nothing reads as broken, so it says why.
			setWalletState(blocked);
			return;
		}
		returning = true;
		refreshRunButton();
		refreshFaucet();
		button.disabled = true;
		button.textContent = "Sending back…";
		try {
			showCleanup(await retry());
		} catch (error) {
			// Every retry path settles into a Cleanup; anything that throws
			// instead must not leave the button disabled and the key out of
			// reach. The same cleanup is offered again, with what stopped it.
			showCleanup({
				...cleanup,
				failed: `${cleanup.failed}; the last attempt stopped: ${errorText(error)}`,
			});
		} finally {
			returning = false;
			refreshRunButton();
			refreshFaucet();
		}
	});
	progress.append(" ", button);
}

/**
 * The reads-only choice the page offered: the contract and wallet it was
 * made for. The next Run is bound to exactly this offer. If either changed
 * in the meantime, nothing runs until the visitor has seen the new offer,
 * because a zero-balance prompt for one account must never become a signed
 * run for another.
 */
let readsOnlyOffer:
	| { readonly contractId: string; readonly account: string }
	| undefined;

/**
 * The contract the last run assessed.
 *
 * Held separately from the input, because the report renderers are called
 * when someone copies the output — long after the run, and possibly after
 * the field has been edited to something else.
 */
let ranAgainst = "";

/** Whether `#wallet-state` currently carries an error, so focus can go there. */
let walletStateHasError = false;

function setWalletState(
	message: string,
	tone?: "error" | "ready",
	link?: { readonly href: string; readonly text: string },
): void {
	// Messages quote wallet and RPC errors, so they pass the same boundary
	// as a run's results.
	walletState.textContent = pageText(message);
	if (link !== undefined) {
		const anchor = document.createElement("a");
		anchor.href = link.href;
		anchor.textContent = link.text;
		anchor.rel = "noopener noreferrer";
		anchor.target = "_blank";
		walletState.append(" ", anchor);
	}
	walletStateHasError = tone === "error";
	if (walletStateHasError) {
		// Focusable only while it holds the outcome: a run moves focus here
		// when the error is what the visitor needs to read.
		walletState.setAttribute("tabindex", "-1");
	} else {
		walletState.removeAttribute("tabindex");
	}
	if (tone === undefined) {
		walletState.removeAttribute("data-tone");
	} else {
		walletState.dataset.tone = tone;
	}
}

/**
 * Enable Run only when both preconditions hold, and say which one does not.
 *
 * A run needs a contract to assess and a wallet to sign with. The label
 * carries the missing precondition, so the control explains its own
 * state.
 */
function refreshRunButton(): void {
	const hasContract = looksLikeContractId(contractInput.value);
	const hasWallet = connected !== null;
	const settling = mayStillLand(owed.pending());
	// A run's write that may still land is looked up from Run itself.
	const write = waitingOn?.kind === "write";
	const claimPending = waitingOn?.kind === "claim";
	runButton.disabled =
		claiming ||
		returning ||
		claimPending ||
		(!write && (settling || !(hasContract && hasWallet)));

	if (claiming) {
		runButton.textContent = "Waiting for the faucet…";
	} else if (returning) {
		runButton.textContent = "Sending units back…";
	} else if (write) {
		runButton.textContent = WAITING.write.check;
	} else if (claimPending) {
		runButton.textContent = "Check the faucet claim first";
	} else if (settling) {
		runButton.textContent = "Check the transaction status first";
	} else if (!hasContract && !hasWallet) {
		runButton.textContent = "Paste a contract, connect a wallet";
	} else if (!hasContract) {
		runButton.textContent = "Paste a contract ID";
	} else if (!hasWallet) {
		runButton.textContent = "Connect a wallet to run";
	} else {
		runButton.textContent = "Run 16 checks";
	}
}

/**
 * Where focus goes after a run: the Run button that started it is
 * disabled, and a disabled control cannot keep focus, so without this it
 * falls to the body and the visitor loses their place. The wallet state
 * carries an error when one stopped the run; progress carries what
 * happened otherwise, and the summary carries the verdict when one is
 * shown.
 *
 * Only called when Run had focus. It may have moved on since — a visitor
 * can tab or click elsewhere while the run is going — and is left alone
 * then.
 */
function focusAfterRun(): void {
	if (interactedDuringRun) {
		return;
	}
	const active = document.activeElement;
	if (active !== null && active !== document.body && active !== runButton) {
		return;
	}
	if (walletStateHasError) {
		walletState.focus();
		return;
	}
	(overview.hidden ? progress : summary).focus();
}

/**
 * Enough XLM above the reserve for a full run's fees, with room to spare.
 *
 * A run signs about fifteen transactions at roughly 0.01–0.02 XLM each —
 * the one observed on testnet charged 0.0134 — so the worst case is near
 * 0.3 XLM. Half an XLM covers that with margin, and no more is asked: an
 * existing wallet cannot be topped up by Friendbot, so a threshold above
 * the need turns away wallets that can pay, a dead end, not a nudge.
 */
const MIN_SPENDABLE = STROOPS_PER_XLM / 2n;

/**
 * Why this wallet cannot pay for a run, or `undefined` if it can.
 *
 * A wallet holding exactly its reserve looks funded in Freighter — it
 * shows 1 XLM — yet every write it signs is refused by the network as
 * `tx_insufficient_balance`, and the run reports checks that did not
 * complete. Checked before anything is signed, and said in the wallet's
 * terms. Friendbot funds only new accounts, so an existing one needs XLM
 * sent to it.
 *
 * Not held to `readsFrom`: no verdict rests on this estimate, and a
 * transaction a cleanup left open moves it by little more than a fee.
 */
const NO_ACCOUNT =
	"This wallet's account does not exist on Testnet yet. Fund it with Friendbot, then run again.";

async function xlmShortfall(address: string): Promise<string | undefined> {
	const spendable = await spendableXlm(TESTNET_RPC, address);
	if (spendable === null) {
		// Friendbot creates an account; it cannot top one up, which is why
		// this case gets its own advice rather than the shortfall below.
		return NO_ACCOUNT;
	}
	return feeShortfall(spendable);
}

/** The fee advice for an account that exists, or nothing when it can pay. */
function feeShortfall(spendable: bigint): string | undefined {
	if (spendable >= MIN_SPENDABLE) {
		return undefined;
	}
	const shown = (Number(spendable < 0n ? 0n : spendable) / 1e7).toFixed(2);
	return `This wallet has ${shown} XLM available above the account reserve. A full run needs about half an XLM for fees. Add Testnet XLM from another account, or fund a new account in Varial with Friendbot, then run again.`;
}

/**
 * The faucet button belongs to the demo token only, and needs a wallet to
 * receive the units — so it shows exactly when both hold. Hidden while a
 * run is active: a faucet claim mid-run would move balances the checks are
 * measuring (see the guard in its click handler). Hidden during a send-back
 * retry too, whose units would land under the claim's balance read.
 *
 * While a claim may still land (`waitingOn`), the button looks it up
 * instead, and shows whatever the contract field now says: Run waits on
 * that claim, so the way to settle it must stay in reach. While a run's
 * write may still land, it is hidden, as for a cleanup's.
 */
function refreshFaucet(): void {
	const claim = waitingOn?.kind === "claim";
	faucetButton.hidden = claim
		? returning
		: running ||
			returning ||
			waitingOn !== undefined ||
			mayStillLand(owed.pending()) ||
			!(isDemoContract(contractInput.value) && connected !== null);
	if (!claiming) {
		faucetButton.disabled = false;
		faucetButton.textContent = claim
			? WAITING.claim.check
			: `Get ${DEMO_FAUCET_UNITS} test VULN`;
	}
}

/**
 * Say what a transaction the page sent came to, and hold the page's reads
 * to the ledger it settled in. One that may still land opens `waitingOn`;
 * one that can no longer land holds the reads to the ledger that rules it
 * out, whether or not it landed before then. `txHash` names a settled one.
 */
async function showSettlement(
	kind: Waiting,
	settlement: Settlement,
	target: Target,
	holder: string,
	txHash = "",
): Promise<void> {
	waitingOn = undefined;
	const { name, check } = WAITING[kind];
	if ("unresolved" in settlement) {
		const tx = settlement.unresolved;
		const past = tx.closedAfterDeadline;
		if (past === undefined) {
			waitingOn = { kind, tx, target, holder };
			setWalletState(
				`${name} ${tx.txHash} was sent but is not confirmed yet, and it may still land. Run waits until “${check}” finds it landed, failed or unable to land.`,
				"error",
			);
			return;
		}
		holdFrom(past);
		const held =
			kind === "claim" ? await tokenBalance(heldTo(target), holder) : undefined;
		setWalletState(
			`${name} ${tx.txHash} can no longer land: ledger ${past} closed after its deadline. Whether it landed before then is not known${held === undefined ? "" : `; ${holder} holds ${held} VULN`}.`,
			"ready",
		);
		return;
	}
	if ("failed" in settlement) {
		holdFrom(settlement.ledger);
		if (kind === "claim") {
			setWalletState(
				`The faucet call did not go through: ${settlement.failed}`,
				"error",
			);
		} else {
			setWalletState(
				`${name} ${txHash} did not go through: ${settlement.failed}.`,
				"error",
			);
		}
		return;
	}
	holdFrom(settlement.landed);
	if (kind === "write") {
		setWalletState(
			`${name} ${txHash} landed in ledger ${settlement.landed}.`,
			"ready",
		);
		return;
	}
	const held = await tokenBalance(heldTo(target), holder);
	setWalletState(
		// The wallet the claim was for, which a delayed check may no longer be
		// the one connected.
		`Received ${DEMO_FAUCET_UNITS} units of VULN${held === undefined ? "" : ` — ${holder} now holds ${held}`}. Run the checks.`,
		"ready",
	);
}

const CONTRACT_HINT = "contract-hint";
const SPENDER_HINT = "spender-hint";
const CONTRACT_ERROR = REQUIRED_IDS.contractError;
const SPENDER_ERROR = REQUIRED_IDS.spenderError;

/**
 * Give a field its own error element with the reason it is invalid, and
 * point the field at that element. Each field holds its own text, so a
 * later status message cannot overwrite it. A valid field points back at
 * its hint and its error element is cleared.
 */
function markInvalid(
	input: HTMLInputElement,
	errorId: string,
	message: string,
): void {
	input.setAttribute("aria-invalid", "true");
	input.setAttribute("aria-describedby", errorId);
	el<HTMLElement>(errorId).textContent = pageText(message);
}

function markValid(
	input: HTMLInputElement,
	hint: string,
	errorId: string,
): void {
	input.removeAttribute("aria-invalid");
	input.setAttribute("aria-describedby", hint);
	el<HTMLElement>(errorId).textContent = "";
}

// Typing an address is half the precondition, so the button tracks it.
contractInput.addEventListener("input", () => {
	markValid(contractInput, CONTRACT_HINT, CONTRACT_ERROR);
	refreshRunButton();
	refreshFaucet();
	// The likeliest wrong paste for a classic asset: its issuer's G-address
	// sits right beside it everywhere the asset is listed, and it is the
	// same length. A greyed-out button said nothing about why.
	if (looksLikeAccountId(contractInput.value)) {
		const message =
			"That is an account address (it starts with G), not a token contract. A token's contract ID starts with C — for a classic asset like USDC, use its Stellar Asset Contract ID, not the issuer's address.";
		markInvalid(contractInput, CONTRACT_ERROR, message);
		setWalletState(message, "error");
	}
});

const SPENDER_INVALID =
	"The counterparty must be an account address — 56 characters beginning with G — or empty.";

// A corrected counterparty clears its own error as it is typed: the field's
// message, aria-invalid, and the status line when it still shows that same
// message. Any other status message stays.
spenderInput.addEventListener("input", () => {
	const value = spenderInput.value.trim();
	if (value === "" || looksLikeAccountId(value)) {
		markValid(spenderInput, SPENDER_HINT, SPENDER_ERROR);
		if (walletState.textContent === pageText(SPENDER_INVALID)) {
			setWalletState("");
		}
	}
	refreshRunButton();
});

useDemoButton.addEventListener("click", () => {
	contractInput.value = DEMO_CONTRACT;
	// Through the same path as typing, so every dependent control updates.
	contractInput.dispatchEvent(new Event("input"));
	setWalletState(
		connected === null
			? "Demo token selected. Connect Varial, then get test VULN from the faucet."
			: `Demo token selected. Get ${DEMO_FAUCET_UNITS} test VULN if this wallet has none, then run.`,
	);
});

faucetButton.addEventListener("click", async () => {
	// Same guard as the run handler: hidden controls can still be reached
	// (keyboard, automation), and a claim landing mid-run would move a
	// balance a check is measuring. A send-back retry in flight would do the
	// same to the balance this claim reads when it lands, and so would a
	// transaction the cleanup waits on while it can still land. A claim
	// that may still land is looked up again, which sends nothing; a new
	// one is made by the rule every action that sends follows.
	const open = waitingOn?.kind === "claim" ? waitingOn : undefined;
	const blocked = open === undefined ? blockedBy() : busy();
	const holder = open?.holder ?? connected;
	if (blocked !== undefined || holder === null) {
		return;
	}
	claiming = true;
	// Claiming tokens is the full-run path the reads-only prompt offers, so
	// it withdraws that prompt: the next Run reads the balance afresh.
	readsOnlyOffer = undefined;
	refreshRunButton();
	faucetButton.disabled = true;
	faucetButton.textContent =
		open === undefined ? "Approve in Varial…" : "Checking the claim…";
	try {
		if (open !== undefined) {
			await showSettlement(
				"claim",
				await transactionStatus(open.target, open.tx),
				open.target,
				open.holder,
				open.tx.txHash,
			);
			return;
		}
		await requireTestnet();
		const feeProblem = await xlmShortfall(holder);
		if (feeProblem !== undefined) {
			setWalletState(feeProblem, "error");
			return;
		}
		const target = {
			contractId: contractInput.value,
			rpcUrl: TESTNET_RPC,
			networkPassphrase: TESTNET_PASSPHRASE,
		};
		await showSettlement(
			"claim",
			await claimDemoTokens(heldTo(target), holder),
			target,
			holder,
		);
	} catch (error) {
		setWalletState(errorText(error), "error");
	} finally {
		claiming = false;
		refreshRunButton();
		refreshFaucet();
	}
});

const WALLET_NETWORK_TIMEOUT_MS = 5_000;

/**
 * `walletNetwork()` with a deadline: a removed or unresponsive extension
 * never answers, and the run would wait forever. The timeout reports the
 * same wallet-missing error the install path does.
 */
async function walletNetworkInTime() {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			walletNetwork(),
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(
					() => reject(new WalletError(WALLET_MISSING)),
					WALLET_NETWORK_TIMEOUT_MS,
				);
			}),
		]);
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}

/**
 * A wallet on the wrong network would sign transactions this page then
 * submits to testnet, which fails in a way that looks like a contract
 * problem. Refusing here keeps that out of the report.
 */
async function requireTestnet(): Promise<void> {
	const network = await walletNetworkInTime();
	if (network.networkPassphrase !== TESTNET_PASSPHRASE) {
		throw new WalletError(
			`Varial is on ${network.network}. Switch it to Testnet before signing.`,
		);
	}
}

connectButton.addEventListener("click", async () => {
	connectButton.disabled = true;
	try {
		// `connect()` checks the extension is installed before anything else,
		// then opens Varial's approval dialog.
		setWalletState("Approve the connection request in Varial.");
		const address = await connect();
		await requireTestnet();
		connected = address;
		setWalletState(`Connected as ${address}`, "ready");
		refreshRunButton();
		refreshFaucet();
		connectButton.textContent = "Reconnect";
	} catch (error) {
		connected = null;
		refreshRunButton();
		refreshFaucet();
		const message = errorText(error);
		setWalletState(
			message,
			"error",
			message === WALLET_MISSING ? WALLET_LINK : undefined,
		);
	} finally {
		connectButton.disabled = false;
	}
});

/**
 * One row of a live run, in the same shape `Report.astro` renders at build
 * time.
 *
 * The class names and the `data-v` attribute are deliberately identical to
 * that component's, because its stylesheet is global and governs both:
 * rows under other names would render unstyled, and only the recorded
 * run would look like the product.
 *
 * `landing` is the one class the server-rendered rows do not carry: those
 * are already on screen when the page loads, and animating them in would
 * hide the argument until the animation finished.
 */
function renderRow(
	result: CheckResult,
	{ readsOnly = false }: { readonly readsOnly?: boolean } = {},
): HTMLLIElement {
	const row = document.createElement("li");
	row.className = "row landing";
	row.dataset.v = result.status;
	row.id = `live-check-${checkAnchor(result.id)}`;

	const glyph = document.createElement("span");
	glyph.className = "g";
	glyph.textContent = STATUS_GLYPH[result.status];
	// The glyph is decoration for a screen reader; the row's own words carry
	// the meaning, so it is not announced twice.
	glyph.setAttribute("aria-hidden", "true");

	// Same split as the recorded report: member, then the case dimmed, with
	// the full id kept as the tooltip. A live row that still printed the
	// `sep41-` prefix would be the one place the two surfaces disagree.
	const id = document.createElement("span");
	id.className = "rid";
	id.title = result.id;
	const shown = displayId(result.id);
	const member = document.createElement("span");
	member.className = "member";
	member.textContent = shown.member;
	id.append(member);
	if (shown.qualifier !== undefined) {
		const qualifier = document.createElement("span");
		qualifier.className = "qual";
		qualifier.textContent = shown.qualifier;
		id.append(qualifier);
	}
	const status = document.createElement("span");
	status.className = "row-state";
	status.textContent = result.status.replaceAll("_", " ");
	id.append(status);

	const actual = document.createElement("span");
	actual.className = "said";
	// In the browser's words: no OWNER_SECRET here, only a wallet and a
	// counterparty field. The exports keep the suite's own wording.
	actual.textContent = forBrowser(result.actual, { readsOnly });
	// A skipped row is this run failing, and the visitor needs its reason
	// to act on: a rejected Freighter prompt and a dropped connection are
	// different things to fix. The reason goes on the row itself (first
	// line, trimmed), and in full in the drawer below. Trimmed once, here,
	// so an error that opens with a newline still gives a reason, and one
	// of whitespace alone opens no drawer.
	const failure = result.evidence.error?.trim() ?? "";
	if (result.status === "SKIPPED" && failure !== "") {
		// Trimmed, so the first line is the first thing the error says.
		const [firstLine = ""] = failure.split("\n");
		const reason =
			explainFailure(failure) ??
			(firstLine.length > 160 ? `${firstLine.slice(0, 157)}…` : firstLine);
		actual.textContent = `${forBrowser(result.actual, { readsOnly })}: ${reason}`;
	}

	const why = document.createElement("button");
	why.className = "why";
	why.type = "button";
	why.textContent = "Details";
	why.setAttribute("aria-expanded", "false");
	why.setAttribute("aria-label", `Details for ${checkAnchor(result.id)}`);

	const drawer = document.createElement("div");
	drawer.className = "drawer";
	drawer.hidden = true;
	// `live-` prefixed: the recorded report already owns `drawer-<id>` for
	// the same check ids, and a duplicate would point `aria-controls` at the
	// wrong element.
	drawer.id = `live-drawer-${result.id}`;
	why.setAttribute("aria-controls", drawer.id);

	const list = document.createElement("dl");
	const expectedTerm = document.createElement("dt");
	expectedTerm.textContent = "EXPECTED";
	const expectedValue = document.createElement("dd");
	expectedValue.textContent = result.expected;
	list.append(expectedTerm, expectedValue);

	const { before, after, ledger } = result.evidence;
	for (const key of new Set([
		...Object.keys(before ?? {}),
		...Object.keys(after ?? {}),
	])) {
		const term = document.createElement("dt");
		term.textContent = `${key} (base units)`;
		const value = document.createElement("dd");
		value.textContent = `${before?.[key] ?? "—"} → ${after?.[key] ?? "—"}`;
		list.append(term, value);
	}
	if (ledger !== undefined) {
		const term = document.createElement("dt");
		term.textContent = "Ledger";
		const value = document.createElement("dd");
		value.textContent = String(ledger);
		list.append(term, value);
	}

	if (failure !== "") {
		const errorTerm = document.createElement("dt");
		errorTerm.textContent =
			result.status === "SKIPPED" ? "WHY IT DID NOT COMPLETE" : "ERROR";
		const errorValue = document.createElement("dd");
		errorValue.className = "error-text";
		errorValue.textContent = failure;
		list.append(errorTerm, errorValue);
	}

	// A transaction hash is the one piece of evidence a reader can take to
	// an explorer and check for themselves, so it is a link rather than text.
	const appendTransaction = (label: string, handle: string): void => {
		const term = document.createElement("dt");
		term.textContent = label;
		const value = document.createElement("dd");
		const link = document.createElement("a");
		link.href = `https://stellar.expert/explorer/testnet/tx/${handle}`;
		link.rel = "noopener noreferrer";
		link.target = "_blank";
		link.textContent = handle;
		value.append(link);
		list.append(term, value);
	};
	const setup = result.evidence.setupTxHash;
	if (setup !== undefined && setup !== "") {
		appendTransaction("SETUP TRANSACTION", setup);
	}
	if (result.evidence.setupLedger !== undefined) {
		const term = document.createElement("dt");
		term.textContent = "SETUP LEDGER";
		const value = document.createElement("dd");
		value.textContent = String(result.evidence.setupLedger);
		list.append(term, value);
	}
	const handle = result.evidence.txHash;
	if (handle !== undefined && handle !== "") {
		appendTransaction("TRANSACTION", handle);
	}
	const confirming = result.evidence.confirmTxHash;
	if (confirming !== undefined && confirming !== "") {
		appendTransaction("CONFIRM TRANSACTION", confirming);
	}
	if (result.evidence.confirmLedger !== undefined) {
		const term = document.createElement("dt");
		term.textContent = "CONFIRM LEDGER";
		const value = document.createElement("dd");
		value.textContent = String(result.evidence.confirmLedger);
		list.append(term, value);
	}
	for (const [key, value] of Object.entries(
		result.evidence.confirmAfter ?? {},
	)) {
		const term = document.createElement("dt");
		term.textContent = `${key} (confirm after, base units)`;
		const confirmed = document.createElement("dd");
		confirmed.textContent = value;
		list.append(term, confirmed);
	}

	// The same link the recorded rows carry: from a live verdict to the
	// reasoning behind it.
	const more = document.createElement("a");
	more.className = "more-link";
	more.href = `/checks#${checkAnchor(result.id)}`;
	more.textContent = "What this check proves";

	drawer.append(list, more);

	why.addEventListener("click", () => {
		const open = !drawer.hidden;
		drawer.hidden = open;
		why.setAttribute("aria-expanded", String(!open));
		why.textContent = open ? "Details" : "Hide";
	});

	row.append(glyph, id, actual, why, drawer);
	return row;
}

function renderSummary(
	results: readonly CheckResult[],
	{ readsOnly = false }: { readonly readsOnly?: boolean } = {},
): void {
	const {
		label,
		exitCode,
		counts,
		findings,
		unassessed,
		passed,
		coverageNote,
	} = reportOverview(results);
	overview.dataset.verdict =
		exitCode === 1 ? "fail" : exitCode === 0 && passed > 0 ? "pass" : "unknown";
	overview.hidden = false;
	summary.textContent = label;
	const totals = [...counts, `exit ${exitCode}`].join(" · ");
	summaryMeta.textContent =
		coverageNote === undefined ? totals : `${totals}. ${coverageNote}`;

	const issues = [...findings, ...unassessed].slice(0, 3);
	highlights.replaceChildren(
		...issues.map((result) => {
			const item = document.createElement("li");
			const link = document.createElement("a");
			const check = checkAnchor(result.id);
			link.href = `#live-check-${check}`;
			link.textContent = check;
			item.append(link, ` — ${forBrowser(result.actual, { readsOnly })}`);
			return item;
		}),
	);
	highlights.hidden = issues.length === 0;
}

form.addEventListener("submit", async (event) => {
	event.preventDefault();

	// A disabled button does not block an Enter-submit from a focused
	// field, and the run is long enough to invite a second one. Two
	// concurrent runs interleave their rows and their progress counts into
	// the same elements, so the flag guards the handler rather than the
	// control.
	if (running) {
		return;
	}
	// Captured before the button is disabled: once it is, the browser has
	// already dropped focus, and there is no way to tell afterwards whether
	// the button had it.
	const focusWasOnRun = document.activeElement === runButton;
	// Run looks up a run's write that may still land, instead of running:
	// a lookup that sends nothing, so only what is in flight stops it.
	const write = waitingOn?.kind === "write" ? waitingOn : undefined;
	if (write !== undefined && busy() === undefined) {
		running = true;
		interactedDuringRun = false;
		runButton.disabled = true;
		runButton.textContent = "Checking the last run's transaction…";
		refreshFaucet();
		try {
			await showSettlement(
				"write",
				await transactionStatus(write.target, write.tx),
				write.target,
				write.holder,
				write.tx.txHash,
			);
		} catch (error) {
			setWalletState(errorText(error), "error");
		} finally {
			running = false;
			refreshRunButton();
			refreshFaucet();
			if (focusWasOnRun) {
				focusAfterRun();
			}
		}
		return;
	}
	// The suite sends transactions, so it starts by the rule every such
	// action follows. Leaving a cleanup's units behind does not stop its
	// transaction landing either.
	const blocked = blockedBy();
	if (blocked !== undefined) {
		setWalletState(blocked, "error");
		return;
	}
	if (connected === null) {
		setWalletState(
			"Connect Varial to sign the transactions this run needs.",
			"error",
		);
		return;
	}

	const contractId = contractInput.value.trim();
	if (!looksLikeContractId(contractId)) {
		const message =
			"That does not look like a contract id — 56 characters beginning with C.";
		markInvalid(contractInput, CONTRACT_ERROR, message);
		setWalletState(message, "error");
		return;
	}
	markValid(contractInput, CONTRACT_HINT, CONTRACT_ERROR);

	const spenderRaw = spenderInput.value.trim();
	if (spenderRaw !== "" && !looksLikeAccountId(spenderRaw)) {
		markInvalid(spenderInput, SPENDER_ERROR, SPENDER_INVALID);
		setWalletState(SPENDER_INVALID, "error");
		return;
	}
	markValid(spenderInput, SPENDER_HINT, SPENDER_ERROR);

	// Starting the suite discards the temporary key and its recovery action.
	const owing = owed.pending();
	if (owing !== undefined && owed.onRun() === "warn") {
		setWalletState(
			"failed" in owing && owing.pendingTxHash !== undefined
				? `The last run's cleanup waits on a transaction whose outcome is not yet known. Press “${retryLabel(owing)}” below — or press Run again to start a new run, which discards the temporary account's key: the page can then neither settle that transaction nor send the units back.`
				: `The temporary second account still holds units from the last run. Press “${retryLabel(owing)}” below — or press Run again to start a new run, which discards that account's key and leaves the units there.`,
			"error",
		);
		return;
	}

	let suiteStarted = false;
	running = true;
	interactedDuringRun = false;
	runButton.disabled = true;
	runButton.textContent = "Running…";
	refreshFaucet();
	report.hidden = false;
	rows.replaceChildren();
	overview.hidden = true;
	progress.textContent = "Preparing…";
	setWalletState(`Connected as ${connected}`, "ready");

	// `ranAgainst` and `lastResults` describe one run between them, and the
	// copy buttons read both. Invalidating the pair on entry — rather than
	// setting one here and the other on success — removes the window where
	// a failed rerun would leave the previous run's results attributed to
	// the contract that was just attempted and never assessed.
	lastResults = [];
	lastRanAt = "";
	ranAgainst = contractId;
	// The selected text a blocked copy left behind is the old report's,
	// so a new run takes it down with the results it replaces.
	removeCopyFallback();

	try {
		// The wallet's network is checked at connect time, but a visitor can
		// switch Freighter to mainnet with the page still open. Signing then
		// produces failures that look exactly like contract faults, which is
		// the confusion this check exists to prevent — so it is re-asserted
		// per run, not once per session.
		await requireTestnet();

		// Same reasoning for identity. Freighter can switch accounts while
		// the page is open, and the run signs as whoever is active now — so
		// a balance read for the connected address and a transaction signed
		// by a different one would disagree, and the check would report the
		// contract for it.
		const signingAs = await connect();
		if (signingAs !== connected) {
			connected = signingAs;
			setWalletState(`Connected as ${signingAs}`, "ready");
		}

		/*
		 * A wallet with none of the token can exercise almost no write: most
		 * need a balance to move, though approve needs none. Running anyway
		 * printed eleven rows of "?" that read as a broken tool. Said once,
		 * before anything is signed. On the demo token the fix is one click
		 * away, so the run stops and points at it; on any other token the
		 * reads are still worth having, so it runs and says what to expect.
		 */
		progress.textContent = "Reading this wallet's balances…";
		// Every run, reads-only included, needs the account to exist. Asked
		// first, so a new wallet gets the Friendbot advice instead of the
		// token read's "Account not found".
		const spendable = await spendableXlm(TESTNET_RPC, signingAs);
		if (spendable === null) {
			report.hidden = true;
			progress.textContent = "";
			setWalletState(NO_ACCOUNT, "error");
			return;
		}
		const target = heldTo({
			contractId,
			rpcUrl: TESTNET_RPC,
			networkPassphrase: TESTNET_PASSPHRASE,
		});
		// A confirmation binds exactly the account and contract it was
		// offered for. A wallet switch (or an edited contract field) since
		// the prompt means this click is not the one the visitor agreed to:
		// stop before any token read, setup or signature, and let them
		// choose again.
		const offered = readsOnlyOffer;
		if (
			offered !== undefined &&
			(offered.contractId !== contractId || offered.account !== signingAs)
		) {
			readsOnlyOffer = undefined;
			report.hidden = true;
			progress.textContent = "";
			const changed = [
				...(offered.account === signingAs
					? []
					: [
							`the wallet is now connected as ${signingAs}, not ${offered.account}`,
						]),
				...(offered.contractId === contractId
					? []
					: [`the contract is now ${contractId}, not ${offered.contractId}`]),
			].join(", and ");
			setWalletState(
				`Since the reads-only offer, ${changed}. Nothing ran. Press Run again to start over with the current account and contract.`,
				"error",
			);
			return;
		}
		const confirmed = offered !== undefined;
		let held: bigint | undefined;
		if (confirmed) {
			readsOnlyOffer = undefined;
			held = await tokenBalance(target, signingAs).catch(() => undefined);
			if (held !== undefined && held > 0n) {
				setWalletState(
					`Running the reads only, as you confirmed. This wallet now holds ${held} of this token, so press Run again for a full run.`,
					"ready",
				);
			}
		} else {
			held = await tokenBalance(target, signingAs);
		}
		if (!confirmed && held === 0n) {
			readsOnlyOffer = { contractId, account: signingAs };
			report.hidden = true;
			progress.textContent = "";
			const fullRunAdvice = isDemoContract(contractId)
				? `For a full run, press “Get ${DEMO_FAUCET_UNITS} test VULN” above; the faucet gives any wallet the ${DEMO_FAUCET_UNITS} units a run starts with.`
				: "For a full run, get tokens into this wallet, or use the CLI with a funded holder.";
			setWalletState(
				`This wallet holds none of this token, so this page offers only the reads. ${fullRunAdvice} Or press Run again to run the reads only: nothing will be signed, no second account will be set up, and the write checks will report the missing signing key.`,
				"error",
			);
			return;
		}
		const readsOnly = confirmed;
		if (readsOnly) {
			progress.textContent =
				"Running the reads only. Nothing will be signed for this run.";
		} else {
			// A signed run needs the wallet to cover fees. Reads-only signs
			// nothing, so the half-XLM gate applies only here. Reads still
			// need the account to exist, which `tokenBalance` already
			// establishes by loading it.
			if (
				held !== undefined &&
				held < BigInt(DEMO_FAUCET_UNITS) &&
				isDemoContract(contractId)
			) {
				report.hidden = true;
				progress.textContent = "";
				refreshFaucet();
				setWalletState(
					`This wallet holds ${held} VULN; a full run starts with at least ${DEMO_FAUCET_UNITS} VULN, which is what the faucet gives. Press "Get ${DEMO_FAUCET_UNITS} test VULN" to top up, then run again.`,
					"error",
				);
				return;
			}
			const feeProblem = feeShortfall(spendable);
			if (feeProblem !== undefined) {
				report.hidden = true;
				progress.textContent = "";
				setWalletState(feeProblem, "error");
				return;
			}
		}

		// An address that names nothing is a usage error, not a verdict, and
		// the run itself stops on it. Asked here, before the send-back key is
		// given up, so the retry stays available; the run reuses the answer
		// rather than reading the contract again.
		const inspected = await inspectTarget(contractId, TESTNET_RPC);
		if (inspected.kind === "missing") {
			progress.textContent = "";
			report.hidden = true;
			setWalletState(
				`No contract found at ${contractId}. Check the contract ID and try again.`,
				"error",
			);
			return;
		}

		// Only now is an owed send-back given up: every gate above can still
		// stop the run, and a stopped run must leave the retry in place.
		owed.abandon();
		suiteStarted = true;
		const outcome = await runChecks(
			{
				...target,
				inspected,
				ownerAddress: signingAs,
				...(readsOnly ? { ownerSigner: null } : {}),
				...(spenderRaw === "" ? {} : { spenderAddress: spenderRaw }),
			},
			(completed, total) => {
				progress.textContent = readsOnly
					? `${completed} of ${total} checks complete.`
					: `${completed} of ${total} checks complete. Approve each wallet prompt in Varial.`;
			},
			(stage) => {
				progress.textContent = stage;
			},
		);
		holdFrom(outcome.settledThrough);
		lastResults = outcome.results;
		lastRanAt = new Date().toISOString();
		progress.textContent = "";
		rows.replaceChildren(
			...outcome.results.map((result) => renderRow(result, { readsOnly })),
		);
		renderSummary(outcome.results, { readsOnly });
		// The temporary second account's units go back to the holder; say
		// whether they did, since they were the visitor's to begin with.
		if (outcome.cleanup !== undefined) {
			showCleanup(outcome.cleanup);
		} else if (outcome.spenderSetupFailed !== undefined) {
			progress.textContent = `The page could not set up a second account (${outcome.spenderSetupFailed}). See the report for which checks could run.`;
		}
		// No cleanup waits on it, so the page does: the next run waits until
		// it can no longer land.
		if (outcome.unresolvedWrite !== undefined) {
			await showSettlement(
				"write",
				{ unresolved: outcome.unresolvedWrite },
				target,
				signingAs,
			);
		}
	} catch (error) {
		// A throw here is the run never starting — a bad address, an
		// unreachable node, a refused connection. It is not a verdict, so it
		// is reported as a failure of this page rather than of the contract.
		progress.textContent = "";
		overview.hidden = true;
		if (!suiteStarted) {
			report.hidden = true;
		}
		const message = errorText(error);
		if (message === WALLET_MISSING) {
			setWalletState(WALLET_MISSING, "error", WALLET_LINK);
		} else {
			setWalletState(`Could not run: ${message}`, "error");
		}
	} finally {
		running = false;
		// Stopped before the suite: "Preparing…" replaced the retry button,
		// but the key is still held, so offer it again.
		const stillOwed = owed.pending();
		if (!suiteStarted && stillOwed !== undefined) {
			// The reads-only gate hides the report, and the retry lives in it.
			report.hidden = false;
			showCleanup(stillOwed);
		}
		// Back to whichever precondition state now applies, rather than
		// unconditionally enabled: a run does not change whether the page
		// still has a contract and a wallet.
		refreshRunButton();
		refreshFaucet();
		if (focusWasOnRun) {
			focusAfterRun();
		}
	}
});

/** The one field a blocked copy leaves selected, reused by the next one. */
let copyFallback: HTMLTextAreaElement | undefined;

/** Take the blocked-copy field down and forget it, so the next one is fresh. */
function removeCopyFallback(): void {
	if (copyFallback !== undefined) {
		copyFallback.remove();
		copyFallback = undefined;
	}
}

async function copy(text: string, button: HTMLButtonElement): Promise<void> {
	const original = button.textContent ?? "";
	try {
		await navigator.clipboard.writeText(text);
		removeCopyFallback();
		button.textContent = "Copied";
		setWalletState("Copied the report to the clipboard.", "ready");
	} catch {
		// Clipboard access is denied in some contexts. Leave the text
		// selected in a field the visitor can copy from, the way the
		// command buttons fall back to a selection. The field is created
		// and appended once; later blocked copies only refill it.
		if (copyFallback === undefined) {
			copyFallback = document.createElement("textarea");
			copyFallback.setAttribute("readonly", "");
			copyFallback.setAttribute("aria-label", "Report text for manual copying");
			copyFallback.setAttribute("aria-describedby", REQUIRED_IDS.walletState);
			copyFallback.style.position = "fixed";
			copyFallback.style.bottom = "1rem";
			copyFallback.style.left = "1rem";
			copyFallback.style.width = "min(90vw, 40rem)";
			copyFallback.style.height = "12rem";
			copyFallback.style.zIndex = "10";
			document.body.append(copyFallback);
		}
		const area = copyFallback;
		area.value = text;
		area.select();
		button.textContent = "Selected";
		setWalletState(
			"Clipboard access was blocked. The report text is selected in the field below; press your browser's copy shortcut.",
			"error",
		);
	}
	setTimeout(() => {
		button.textContent = original;
	}, 1500);
}

copyMarkdown.addEventListener("click", () => {
	// Narrate rather than bare-return: every other precondition on this page
	// says what is missing, and a button that does nothing when pressed is
	// indistinguishable from one that is broken.
	if (lastResults.length === 0) {
		setWalletState("Nothing to copy yet — run the checks first.", "error");
		return;
	}
	void copy(
		renderMarkdownReport({
			standard: "SEP-41",
			contractId: ranAgainst,
			ranAt: lastRanAt,
			rpcUrl: TESTNET_RPC,
			results: lastResults,
		}),
		copyMarkdown,
	);
});

copyJson.addEventListener("click", () => {
	// Narrate rather than bare-return: every other precondition on this page
	// says what is missing, and a button that does nothing when pressed is
	// indistinguishable from one that is broken.
	if (lastResults.length === 0) {
		setWalletState("Nothing to copy yet — run the checks first.", "error");
		return;
	}
	void copy(
		renderJsonReport({
			standard: "SEP-41",
			contractId: ranAgainst,
			ranAt: lastRanAt,
			rpcUrl: TESTNET_RPC,
			results: lastResults,
		}),
		copyJson,
	);
});

/**
 * Say up front if Freighter is missing, so the visitor finds out before
 * filling in the form rather than after pressing Connect. Uses the library's
 * own installation check, which returns promptly whether or not the
 * extension is there.
 */
void isFreighterInstalled().then((present) => {
	if (!present) {
		setWalletState(WALLET_MISSING, undefined, WALLET_LINK);
	}
});

// The markup ships the button disabled; this gives it the label that says
// why, and re-syncs it if the browser restored a typed address on reload.
refreshRunButton();
