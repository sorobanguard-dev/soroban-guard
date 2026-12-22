/**
 * Build a run context from what a browser can know, then hand it to the
 * same suite the CLI runs.
 *
 * Nothing about the checks is re-implemented here. `runSuite`,
 * `withCoverageGaps` and `exitCodeFor` are imported from the package that
 * the CLI uses, so a verdict rendered on this page and a verdict printed in
 * a terminal come from one implementation. The only thing that differs is
 * how the context is assembled: the CLI reads secrets from the environment,
 * and this asks a wallet.
 */

import {
	Asset,
	BASE_FEE,
	Keypair,
	Operation,
	rpc,
	StrKey,
	TransactionBuilder,
	xdr,
} from "@stellar/stellar-sdk";
import { KeypairSigner, type Signer } from "@stellar/stellar-sdk/contract";
import {
	errorText,
	redactSecretSeeds,
} from "soroban-guard/src/core/error-text.ts";
import { fundAccountInLedger } from "soroban-guard/src/core/funding.ts";
import {
	addressArg,
	amountArg,
	declined,
	type HistoryProgress,
	type InclusionWindow,
	interpretSimulation,
	type Lookup,
	lookupOutcome,
	RPC_TIMEOUT_MS,
	type SubmitResult,
	sendAndFollow,
	simulateRead,
	staleAnswer,
	submitWrite,
} from "soroban-guard/src/core/invoke.ts";
import { exitCodeFor } from "soroban-guard/src/core/report.ts";
import { runSuite } from "soroban-guard/src/core/runner.ts";
import {
	type ContractCode,
	inspectContract,
} from "soroban-guard/src/core/spec.ts";
import type { CheckResult } from "soroban-guard/src/core/types.ts";
import type { Party, Sep41Context } from "soroban-guard/src/sep41/context.ts";
import { sep41Suite, withCoverageGaps } from "soroban-guard/src/sep41/index.ts";
import {
	classifyQuantityReading,
	type QuantityReading,
} from "soroban-guard/src/sep41/quantity-reading.ts";
import { noteSettled } from "soroban-guard/src/sep41/write.ts";
import { isDemoContract } from "../data/demo.ts";
import { freighterSigner } from "./freighter.ts";

export interface RunRequest {
	readonly contractId: string;
	readonly rpcUrl: string;
	readonly networkPassphrase: string;
	/** The connected wallet, which signs as the holder. */
	readonly ownerAddress: string;
	/**
	 * A second address to receive transfers and hold allowances.
	 * When omitted, `spenderParty` supplies a separate account or address.
	 */
	readonly spenderAddress?: string;
	/**
	 * Who signs as the holder. The connected wallet when absent, which is
	 * every real use; supplying a key instead lets the exact browser path —
	 * throwaway spender, faucet, all sixteen checks — be exercised from a
	 * script, with nothing standing in for it but the popup. `null` holds
	 * no signer at all: a reads-only run, where the write checks report
	 * UNVERIFIABLE for the missing key, nothing is signed, and no second
	 * account is funded or trustlined for the spender.
	 */
	readonly ownerSigner?: Signer | null;
	/**
	 * The oldest ledger the run's simulations, and the balances and signers'
	 * sequence numbers it reads, must describe, because an earlier
	 * transaction may have moved them by then. The contract's code, read
	 * first, is not something a transaction of the page moves.
	 */
	readonly minLedger?: number;
	/**
	 * What `inspectContract` found for `contractId`, when the page already
	 * asked. The run reuses that answer instead of reading the contract
	 * twice: the page checks existence before it gives up anything a run
	 * would, such as a pending send-back's key.
	 */
	readonly inspected?: ContractCode;
}

/**
 * What a Stellar Asset Contract wraps, read from its own `name()`: the
 * classic asset for an issued token, `"native"` for XLM, `undefined` for a
 * custom WASM token or a name that is not in the SAC's `CODE:ISSUER` form.
 *
 * Needed because a classic asset can only be received by an account that
 * trusts it — the temporary spender cannot take a single unit until it has
 * a trustline, and the checks that send it one would all report the
 * asset's own refusal instead of the contract's behaviour.
 */
async function wrappedAsset(
	server: rpc.Server,
	request: RunRequest,
	source: Awaited<ReturnType<rpc.Server["getAccount"]>>,
	minLedger: number | undefined,
): Promise<Asset | "native" | undefined> {
	const simulation = await simulateRead(
		server,
		source,
		{
			contractId: request.contractId.trim(),
			method: "name",
			args: [],
			...(minLedger === undefined ? {} : { minLedger }),
		},
		request.networkPassphrase,
	);
	// An answer from before the floor is no answer about the asset: thrown,
	// so setup fails as it does on any read it cannot make.
	const stale = staleAnswer(simulation.latestLedger, minLedger);
	if (stale !== undefined) {
		throw new Error(`the asset contract's name() could not be read (${stale})`);
	}
	const outcome = interpretSimulation(simulation);
	if (outcome.kind !== "ok" || typeof outcome.value !== "string") {
		return undefined;
	}
	if (outcome.value === "native") {
		return "native";
	}
	const match = /^([A-Za-z0-9]{1,12}):(G[A-Z2-7]{55})$/.exec(outcome.value);
	const code = match?.[1];
	const issuer = match?.[2];
	// The issuer is checksummed, not just shape-matched: a name that merely
	// looks like CODE:ISSUER would otherwise cost a pointless trustline.
	if (
		code === undefined ||
		issuer === undefined ||
		!StrKey.isValidEd25519PublicKey(issuer)
	) {
		return undefined;
	}
	return new Asset(code, issuer);
}

/**
 * Give the temporary account a trustline, and wait for it to land. Returns
 * the ledger it landed in.
 */
async function addTrustline(
	server: rpc.Server,
	keypair: Keypair,
	asset: Asset,
	networkPassphrase: string,
): Promise<number> {
	const before = await server.getLatestLedger();
	const account = await server.getAccount(keypair.publicKey());
	const tx = new TransactionBuilder(account, {
		fee: BASE_FEE,
		networkPassphrase,
	})
		.addOperation(Operation.changeTrust({ asset }))
		.setTimeout(60)
		.build();
	tx.sign(keypair);
	const outcome = await sendAndFollow(server, tx, {
		ledger: before.sequence,
		transaction: tx,
	});
	const trustline = `the temporary account's trustline to ${asset.getCode()}`;
	switch (outcome.kind) {
		case "applied":
			return outcome.ledger;
		case "failed":
			throw new Error(`${trustline} failed on-chain`);
		case "not-accepted":
			throw new Error(`${trustline} was refused (${declined(outcome)})`);
		case "expired":
			throw new Error(`${trustline} expired without landing`);
		case "unknown":
			throw new Error(
				`${trustline} could not be confirmed; transaction ${outcome.txHash} may still apply`,
			);
	}
}

/** The second party the run supplies, with what the page needs to clean up. */
interface TemporarySpender {
	readonly party: Party;
	readonly keypair: Keypair;
	/**
	 * What an asset contract wraps (see `wrappedAsset`), `"unidentified"`
	 * when its `name()` could not say, and `undefined` for a custom token.
	 */
	readonly asset: Asset | "native" | "unidentified" | undefined;
}

/**
 * The second party, when the visitor did not name one: a temporary account
 * this page creates, funds and signs for, on any token.
 *
 * Four checks must be signed by the spender, and a browser wallet signs as
 * one party. Supplying a keyed second account is what lets one wallet get
 * all sixteen verdicts — the CLI gets the same by taking two keys. The
 * account's key lives only in this tab. It is marked as not throwaway
 * because the page does hold its key for the whole run. When the run ends
 * `returnUnits` tries to send whatever it received back to the holder. That
 * is best effort, not a guarantee: a token that refuses the transfer leaves
 * the few units a run moves in the temporary account, and the page says so.
 *
 * A named counterparty is used as given, without a signer: the page cannot
 * sign for an address it did not create, so those four checks then say
 * what they would need.
 */
export async function spenderParty(
	request: RunRequest,
	server: rpc.Server,
	source: Awaited<ReturnType<rpc.Server["getAccount"]>>,
	isAssetContract: boolean,
	onStage?: (text: string) => void,
): Promise<{
	party: Party;
	temporary?: TemporarySpender;
	setupFailed?: string;
	/** The latest ledger the setup's own transactions landed in, when known. */
	settledThrough?: number;
}> {
	const named = request.spenderAddress?.trim();
	if (named !== undefined && named !== "") {
		return { party: { address: named, isThrowaway: false } };
	}
	const keypair = Keypair.random();
	try {
		onStage?.("Creating a temporary second account to sign as the spender…");
		const setup: Sep41Context["soundness"] = {};
		noteSettled(setup, await fundAccountInLedger(server, keypair.publicKey()));
		// Only a Stellar Asset Contract wraps a classic asset. A custom
		// token's name is whatever its author chose, and one that happens to
		// read CODE:ISSUER must not buy a trustline it does not need.
		const floor = Math.max(request.minLedger ?? 0, setup.settledThrough ?? 0);
		const asset = isAssetContract
			? ((await wrappedAsset(
					server,
					request,
					source,
					floor === 0 ? undefined : floor,
				)) ?? "unidentified")
			: undefined;
		if (asset instanceof Asset) {
			onStage?.(
				`Giving the temporary account a trustline to ${asset.getCode()}…`,
			);
			noteSettled(
				setup,
				await addTrustline(server, keypair, asset, request.networkPassphrase),
			);
		}
		const party: Party = {
			address: keypair.publicKey(),
			signer: new KeypairSigner(keypair, request.networkPassphrase),
			isThrowaway: false,
		};
		return {
			party,
			temporary: { party, keypair, asset },
			...(setup.settledThrough === undefined
				? {}
				: { settledThrough: setup.settledThrough }),
		};
	} catch (error) {
		// Setup trouble (Friendbot down, a trustline refused) must cost the
		// checks that need a usable second account, not the whole run. Fall
		// back to a keyless generated address the suite already knows how to
		// report on: the reads and the holder's other writes still run.
		//
		// A fresh address, not the setup's account: a funding or trustline
		// transaction that may still land could change that account between
		// the approvals and reads that name the spender. Like the CLI's
		// generated spender, this one has never been used.
		return {
			party: { address: Keypair.random().publicKey(), isThrowaway: true },
			setupFailed: pageText(errorText(error)),
		};
	}
}

/**
 * Send what the temporary account received back to the holder.
 *
 * Best effort, and reported rather than thrown: the verdicts are already
 * in, and a token broken enough to refuse this transfer — the vulnerable
 * fixture leaves a balance that reads negative — must not turn a finished
 * run into an error. Not called for XLM (see `runChecks`).
 *
 * The balance, and the transfer's simulation, must describe state from
 * the latest ledger a transaction of this run settled in, and the
 * transfer, once it reaches a ledger, is noted as the latest.
 */
/**
 * Outcome of one cleanup attempt. `pending` carries the transfer waiting on
 * a receipt and the baseline it must be verified against if that receipt
 * says it applied.
 */
type ReturnOutcome =
	| {
			readonly kind: "returned";
			readonly amount: bigint;
			readonly discrepancy?: string;
	  }
	| {
			readonly kind: "failed";
			readonly failed: string;
			readonly retryable: boolean;
	  }
	| {
			readonly kind: "pending";
			readonly transfer: Unresolved;
			readonly amount: bigint;
			readonly ownerBefore: bigint;
	  };

/** A send-back that settled and still needs balance verification. */
interface AwaitingReturn {
	readonly amount: bigint;
	readonly ownerBefore: bigint;
}

/**
 * What the cleanup owes across all its attempts: the units the temporary
 * account held when the first transfer back was sent, and the wallet's
 * balance just before it. Each attempt is judged against these, so a retry
 * that moves its own share cannot hide units an earlier attempt lost.
 */
interface CleanupOrigin {
	readonly owed: bigint;
	readonly ownerBefore: bigint;
}

/**
 * The most the cleanup may still send, and the latest ledger it has seen
 * the temporary account at. Set from the first reading, before anything is
 * sent, and updated by every later reading of the temporary account,
 * whether or not the wallet's read beside it succeeded. The amount only
 * falls and the ledger only rises.
 */
interface RemainderCap {
	readonly remaining: bigint;
	readonly ledger: number;
}

type ReturnState = {
	awaiting?: AwaitingReturn;
	origin?: CleanupOrigin;
	cap?: RemainderCap;
};

interface ReturnVerification {
	readonly kind: "done" | "unknown" | "short" | "remainder";
	readonly returned?: bigint;
	readonly failed?: string;
	readonly discrepancy?: string;
}

const units = (amount: bigint): string =>
	`${amount} unit${amount === 1n ? "" : "s"}`;

/**
 * Why a wallet reading cannot be paired with the temporary account's: the
 * shortfall would be measured against state from before the observation it
 * is compared with. The cleanup stays retryable and sends nothing.
 */
const staleOwner = (ownerLedger: number, tempLedger: number): string =>
	`the wallet's balance was read at ledger ${ownerLedger}, before the temporary account's at ${tempLedger}; the result is unknown, so nothing was sent`;

/**
 * Record a reading of the temporary account. A balance above the cap is a
 * change the page did not make: it never becomes the amount to send, and
 * the cap it exceeded is returned so the caller can report it. Its ledger
 * still counts, since a later answer is the only kind a retry may trust.
 */
function observeRemainder(
	state: ReturnState,
	amount: bigint,
	ledger: number,
): bigint | undefined {
	const cap = state.cap;
	if (cap === undefined) {
		state.cap = { remaining: amount, ledger };
		return undefined;
	}
	state.cap = {
		remaining: amount < cap.remaining ? amount : cap.remaining,
		ledger: Math.max(cap.ledger, ledger),
	};
	return amount > cap.remaining ? cap.remaining : undefined;
}

/** The temporary account read higher than the cleanup may send. */
const aboveCap = (held: bigint, cap: bigint): string =>
	`the temporary account now reads ${units(held)}, more than the ${units(cap)} it held when last read, so nothing more than that will be sent`;

/** The latest ledger a retry may read state from. */
function readFloor(
	soundness: Sep41Context["soundness"],
	state: ReturnState,
): number | undefined {
	const settled = soundness.settledThrough;
	const observed = state.cap?.ledger;
	if (observed === undefined) {
		return settled;
	}
	return settled === undefined ? observed : Math.max(settled, observed);
}

/**
 * Judge an empty temporary account against what the whole cleanup owed:
 * the wallet must have risen by exactly that much since before the first
 * transfer back. Less is a shortfall no retry can recover; more is reported
 * as measured, since the page cannot see where the difference came from.
 */
function settleEmpty(
	origin: CleanupOrigin,
	ownerNow: bigint,
): ReturnVerification {
	const credited = ownerNow - origin.ownerBefore;
	if (credited < origin.owed) {
		return {
			kind: "short",
			failed: `the temporary account is empty, so nothing is left to send back, but the wallet's balance rose by ${credited > 0n ? credited : 0n} of ${units(origin.owed)}`,
		};
	}
	if (credited > origin.owed) {
		return {
			kind: "done",
			returned: origin.owed,
			discrepancy: `your wallet's balance rose by ${credited}, ${credited - origin.owed} more than the ${units(origin.owed)} sent back, and this page cannot tell where the difference came from`,
		};
	}
	return { kind: "done", returned: origin.owed };
}

/**
 * Check what actually happened to the units after a send-back settled:
 * the temporary account must be empty and the holder's balance must have
 * risen by what the cleanup owed, at or after the settlement ledger and
 * the latest reading of the temporary account. A missing answer leaves the transfer
 * unverified without resending anything.
 */
async function verifyReturn(
	server: rpc.Server,
	request: RunRequest,
	temporary: TemporarySpender,
	soundness: Sep41Context["soundness"],
	state: ReturnState,
	awaiting: AwaitingReturn,
): Promise<ReturnVerification> {
	const floor = readFloor(soundness, state);
	const [tempRead, ownerRead] = await Promise.all([
		readBalanceAt(
			server,
			request,
			temporary.party.address,
			floor,
			"temporary account's balance",
		),
		readBalanceAt(
			server,
			request,
			request.ownerAddress,
			floor,
			"wallet's balance",
		),
	]);
	if (tempRead.kind !== "value") {
		return {
			kind: "unknown",
			failed: pageText(tempRead.detail),
		};
	}
	const remaining = tempRead.amount;
	if (remaining < 0n) {
		return {
			kind: "unknown",
			failed: `the token reports a balance of ${remaining} for the temporary account`,
		};
	}
	const exceeded = observeRemainder(state, remaining, tempRead.ledger);
	if (exceeded !== undefined) {
		return { kind: "unknown", failed: aboveCap(remaining, exceeded) };
	}
	if (ownerRead.kind !== "value") {
		return {
			kind: "unknown",
			failed: pageText(ownerRead.detail),
		};
	}
	// A wallet answer from before the temporary account's cannot prove a
	// shortfall: the units may have arrived after it was read. Keep the key
	// and ask again rather than closing the cleanup.
	if (ownerRead.ledger < tempRead.ledger) {
		return {
			kind: "unknown",
			failed: staleOwner(ownerRead.ledger, tempRead.ledger),
		};
	}
	// The wallet's ledger joins the floor too, so a later retry never pairs
	// a wallet answer older than one this cleanup already relied on.
	observeRemainder(state, remaining, ownerRead.ledger);
	if (remaining === 0n) {
		return settleEmpty(
			state.origin ?? {
				owed: awaiting.amount,
				ownerBefore: awaiting.ownerBefore,
			},
			ownerRead.amount,
		);
	}
	const credited = ownerRead.amount - awaiting.ownerBefore;
	if (credited <= 0n && remaining >= awaiting.amount) {
		return {
			kind: "remainder",
			failed: `the token accepted the transfer but left ${units(remaining)} in the temporary account`,
		};
	}
	const moved = awaiting.amount - remaining;
	return {
		kind: "remainder",
		failed:
			moved > 0n && credited >= moved
				? `the transfer moved ${moved} of ${units(awaiting.amount)} back; the temporary account still holds ${remaining}`
				: `the temporary account still holds ${units(remaining)} and the wallet received ${credited > 0n ? credited : 0n} of ${awaiting.amount}`,
	};
}

async function returnUnits(
	server: rpc.Server,
	request: RunRequest,
	temporary: TemporarySpender,
	soundness: Sep41Context["soundness"],
	state: ReturnState,
): Promise<ReturnOutcome> {
	try {
		if (state.awaiting !== undefined) {
			const verified = await verifyReturn(
				server,
				request,
				temporary,
				soundness,
				state,
				state.awaiting,
			);
			if (verified.kind === "done") {
				const returned = verified.returned ?? 0n;
				state.awaiting = undefined;
				return verified.discrepancy === undefined
					? { kind: "returned", amount: returned }
					: {
							kind: "returned",
							amount: returned,
							discrepancy: verified.discrepancy,
						};
			}
			if (verified.kind === "short") {
				// The temporary account is empty: there is nothing a retry
				// could recover, so the cleanup ends with the shortfall.
				state.awaiting = undefined;
				return {
					kind: "failed",
					failed: verified.failed ?? "the transfer back could not be verified",
					retryable: false,
				};
			}
			if (verified.kind === "remainder") {
				// Confirmed remainder: the next attempt sends at most what is
				// still sitting in the temporary account.
				state.awaiting = undefined;
			}
			// Unverified evidence keeps the key and re-checks without
			// sending a second transfer.
			return {
				kind: "failed",
				failed: verified.failed ?? "the transfer back could not be verified",
				retryable: true,
			};
		}
		const minLedger = readFloor(soundness, state);
		const tempRead = await readBalanceAt(
			server,
			request,
			temporary.party.address,
			minLedger,
			"temporary account's balance",
		);
		if (tempRead.kind !== "value") {
			return {
				kind: "failed",
				failed: pageText(tempRead.detail),
				retryable: true,
			};
		}
		const held = tempRead.amount;
		// A negative balance is invalid token accounting, not an empty
		// account: returning "no units" for it would report a finished
		// cleanup over money that should not exist.
		if (held < 0n) {
			return {
				kind: "failed",
				failed: `the token reports a balance of ${held} for the temporary account`,
				retryable: false,
			};
		}
		// The first reading sets the cap before anything is sent; a later
		// balance above it is a change the page did not make, reported
		// rather than sent.
		const exceeded = observeRemainder(state, held, tempRead.ledger);
		if (exceeded !== undefined) {
			return {
				kind: "failed",
				failed: aboveCap(held, exceeded),
				retryable: true,
			};
		}
		if (
			temporary.party.signer === undefined ||
			(held === 0n && state.origin === undefined)
		) {
			return { kind: "returned", amount: 0n };
		}
		// The wallet's balance before the send-back is the baseline that
		// proves the units actually arrived.
		const ownerRead = await readBalanceAt(
			server,
			request,
			request.ownerAddress,
			minLedger,
			"wallet's balance",
		);
		if (ownerRead.kind !== "value" || ownerRead.amount < 0n) {
			return {
				kind: "failed",
				failed: `the wallet's balance could not be read before the send-back${ownerRead.kind === "value" ? ` (it reported ${ownerRead.amount})` : ` (${pageText(ownerRead.detail)})`}`,
				retryable: true,
			};
		}
		const ownerBefore = ownerRead.amount;
		if (ownerRead.ledger < tempRead.ledger) {
			return {
				kind: "failed",
				failed: staleOwner(ownerRead.ledger, tempRead.ledger),
				retryable: true,
			};
		}
		if (held === 0n) {
			// Nothing to send. After an earlier attempt, the units it left may
			// have arrived since: the wallet is judged against the whole debt.
			const settled = settleEmpty(
				state.origin ?? { owed: 0n, ownerBefore },
				ownerBefore,
			);
			return settled.kind === "short"
				? {
						kind: "failed",
						failed: settled.failed ?? "the transfer back could not be verified",
						retryable: false,
					}
				: settled.discrepancy === undefined
					? { kind: "returned", amount: settled.returned ?? 0n }
					: {
							kind: "returned",
							amount: settled.returned ?? 0n,
							discrepancy: settled.discrepancy,
						};
		}
		state.origin ??= { owed: held, ownerBefore };
		// The submission must not simulate from state older than the readings
		// it was decided on: the floor includes both observations.
		const submitFloor = Math.max(
			minLedger ?? 0,
			tempRead.ledger,
			ownerRead.ledger,
		);
		const fresh = submitFloor === 0 ? {} : { minLedger: submitFloor };
		const sent = await submitWrite(
			server,
			{
				contractId: request.contractId.trim(),
				method: "transfer",
				args: [
					addressArg(temporary.party.address),
					addressArg(request.ownerAddress),
					amountArg(held),
				],
				signer: temporary.party.signer,
				...fresh,
			},
			request.networkPassphrase,
		);
		if (sent.kind === "applied" || sent.kind === "rejected") {
			noteSettled(soundness, sent.ledger);
		}
		if (sent.kind === "timeout") {
			return {
				kind: "pending",
				transfer: unresolvedFrom(sent),
				amount: held,
				ownerBefore,
			};
		}
		if (sent.kind === "applied") {
			state.awaiting = { amount: held, ownerBefore };
			return returnUnits(server, request, temporary, soundness, state);
		}
		return {
			kind: "failed",
			failed: `the transfer back was not applied (${sent.kind})`,
			retryable: true,
		};
	} catch (error) {
		return {
			kind: "failed",
			failed: pageText(errorText(error)),
			retryable: true,
		};
	}
}

/** Stroops in one XLM. */
export const STROOPS_PER_XLM = 10_000_000n;

/** The network's base reserve per ledger entry: 0.5 XLM. */
const BASE_RESERVE = 5_000_000n;

/**
 * The XLM the wallet can actually spend on fees: its balance above the
 * minimum reserve every account must hold.
 *
 * A wallet can show "1 XLM" and have none of it to spend — 1 XLM is exactly
 * the reserve of an account with no trustlines — and every write it signs
 * then comes back from the network as `tx_insufficient_balance`. Read before
 * a run so the page says so up front rather than reporting a check that did
 * not complete. Sponsorships move the reserve both ways and are counted;
 * liabilities are still ignored: a wallet sophisticated enough to have them
 * is not the one this protects.
 *
 * `null` when the account does not exist on the network yet — a wallet
 * created in Freighter but never funded — which the page answers with
 * Friendbot, not with a fee shortfall. Read with `getLedgerEntry` rather
 * than the SDK's `getAccountEntry`, which turns every failure, a dropped
 * connection included, into "Account not found": the same distinction
 * `accountExists` in the CLI's funding code draws, for the same reason.
 * Any other error propagates.
 */
export async function spendableXlm(
	rpcUrl: string,
	address: string,
): Promise<bigint | null> {
	const key = xdr.LedgerKey.account(
		new xdr.LedgerKeyAccount({
			accountId: Keypair.fromPublicKey(address).xdrPublicKey(),
		}),
	);
	let found: Awaited<ReturnType<rpc.Server["getLedgerEntry"]>>;
	try {
		found = await new rpc.Server(rpcUrl, {
			timeout: RPC_TIMEOUT_MS,
		}).getLedgerEntry(key);
	} catch (error) {
		if (
			error instanceof Error &&
			/failed to find an entry/i.test(error.message)
		) {
			return null;
		}
		throw error;
	}
	if (found.val.type !== "account") {
		throw new Error(`expected an account entry for ${address}`);
	}
	// Plain fields in SDK 17's generated XDR, not accessor methods.
	const entry = found.val.value;
	// Sponsorships move the reserve both ways: entries others sponsor for
	// this account still count, entries it sponsors elsewhere do not. A
	// sponsored wallet can therefore spend below the naive two-reserve
	// floor, and ignoring the counters would block it from running at all.
	// Absent extension data means no sponsorships, not zero information.
	const { numSponsoring, numSponsored } = sponsorship(entry);
	const reserve =
		(2n +
			BigInt(entry.numSubEntries) +
			BigInt(numSponsoring) -
			BigInt(numSponsored)) *
		BASE_RESERVE;
	return entry.balance - reserve;
}

/**
 * How many reserves this account sponsors elsewhere, and how many of its
 * own are sponsored — both zero when the ledger entry carries no extension
 * data at all.
 */
export function sponsorship(entry: xdr.AccountEntry): {
	numSponsoring: number;
	numSponsored: number;
} {
	const none = { numSponsoring: 0, numSponsored: 0 };
	const ext = entry.ext;
	if (ext.type !== "v1") {
		return none;
	}
	const inner = ext.v1.ext;
	if (inner.type !== "v2") {
		return none;
	}
	return {
		numSponsoring: inner.v2.numSponsoring,
		numSponsored: inner.v2.numSponsored,
	};
}

/**
 * The wallet's balance of the token, read before any write is attempted.
 *
 * `undefined` when the balance could not be read at all — a contract that
 * traps on `balance`, say. That is the suite's to judge, so the page then
 * runs rather than guessing. So is a balance only an RPC behind
 * `request.minLedger` would give.
 */
export async function tokenBalance(
	request: Pick<
		RunRequest,
		"rpcUrl" | "networkPassphrase" | "contractId" | "minLedger"
	>,
	address: string,
): Promise<bigint | undefined> {
	const server = new rpc.Server(request.rpcUrl, { timeout: RPC_TIMEOUT_MS });
	const source = await server.getAccount(address);
	const simulation = await simulateRead(
		server,
		source,
		{
			contractId: request.contractId.trim(),
			method: "balance",
			args: [addressArg(address)],
			...(request.minLedger === undefined
				? {}
				: { minLedger: request.minLedger }),
		},
		request.networkPassphrase,
	);
	const reading = classifySimulationBalance(simulation, request.minLedger);
	return reading.kind === "value" ? reading.amount : undefined;
}

/**
 * One balance read classified by the suite's own rules: current state (not
 * stale, not restored from an archive) and an i128 value. Anything else is
 * no answer for the page's decisions too — the same getter the suite rejects
 * cannot choose a run mode or prove a cleanup empty.
 */
export function classifySimulationBalance(
	simulation: Awaited<ReturnType<typeof simulateRead>>,
	minLedger: number | undefined,
	noun = "balance",
): QuantityReading {
	const stale = staleAnswer(simulation.latestLedger, minLedger);
	const outcome =
		stale === undefined
			? interpretSimulation(simulation)
			: ({ kind: "inconclusive", diagnostics: stale } as const);
	return classifyQuantityReading("balance", noun, {
		outcome,
		ledger: simulation.latestLedger,
		fromArchive: stale === undefined && rpc.Api.isSimulationRestore(simulation),
		stale,
	});
}

/** Read one address's balance from the token, classified. */
async function readBalanceAt(
	server: rpc.Server,
	request: RunRequest,
	address: string,
	minLedger: number | undefined,
	noun: string,
): Promise<QuantityReading> {
	try {
		const source = await server.getAccount(address);
		const simulation = await simulateRead(
			server,
			source,
			{
				contractId: request.contractId.trim(),
				method: "balance",
				args: [addressArg(address)],
				...(minLedger === undefined ? {} : { minLedger }),
			},
			request.networkPassphrase,
		);
		return classifySimulationBalance(simulation, minLedger, noun);
	} catch (error) {
		return { kind: "no-answer", detail: pageText(errorText(error)) };
	}
}

/**
 * Take five units from the demo token's faucet, signed in the wallet.
 *
 * The faucet needs no authorisation, but a transaction still needs a
 * source to pay its fee, and the visitor's wallet is the only account the
 * page can sign for before a run.
 */
export async function claimDemoTokens(
	request: Pick<
		RunRequest,
		"rpcUrl" | "networkPassphrase" | "contractId" | "minLedger"
	>,
	address: string,
	signer: Signer = freighterSigner(address, request.networkPassphrase),
): Promise<Settlement> {
	if (!isDemoContract(request.contractId)) {
		throw new Error("Test tokens are only available for the demo token.");
	}
	const server = new rpc.Server(request.rpcUrl, { timeout: RPC_TIMEOUT_MS });
	const outcome = await submitWrite(
		server,
		{
			contractId: request.contractId.trim(),
			method: "faucet",
			args: [addressArg(address)],
			signer,
			...(request.minLedger === undefined
				? {}
				: { minLedger: request.minLedger }),
		},
		request.networkPassphrase,
	);
	switch (outcome.kind) {
		case "applied":
			return { landed: outcome.ledger };
		case "timeout":
			return { unresolved: unresolvedFrom(outcome) };
		case "rejected":
			return outcome.ledger === undefined
				? { failed: pageText(outcome.diagnostics) }
				: { failed: pageText(outcome.diagnostics), ledger: outcome.ledger };
		case "restore":
			return { failed: pageText(outcome.diagnostics) };
	}
}

/**
 * What a transaction the page sent came to: the ledger it landed in; why it
 * did not go through, with the ledger it failed in when it reached one; or,
 * when it was sent and not confirmed while it was followed, the
 * transaction to look up again with `transactionStatus`, since it may
 * still land.
 */
export type Settlement =
	| { readonly landed: number }
	| { readonly failed: string; readonly ledger?: number }
	| { readonly unresolved: Unresolved };

/** Look up again a transaction that was not confirmed (see `lookupOutcome`). */
export async function transactionStatus(
	request: Pick<RunRequest, "rpcUrl">,
	open: Unresolved,
): Promise<Settlement> {
	const server = new rpc.Server(request.rpcUrl, { timeout: RPC_TIMEOUT_MS });
	const seen = await lookupOutcome(
		server,
		open.txHash,
		open.window,
		undefined,
		open.progress,
	);
	switch (seen.kind) {
		case "applied":
			return { landed: seen.ledger };
		case "failed":
			return seen.ledger === undefined
				? { failed: "it failed on the ledger" }
				: { failed: "it failed on the ledger", ledger: seen.ledger };
		case "expired":
			return { failed: "it expired without landing" };
		case "pending":
			return { unresolved: goneOn(open, seen) };
	}
}

/**
 * A write the follow gave up on, as the page waits on it: everything the
 * follow learned, the ledger it saw close past the deadline included.
 */
function unresolvedFrom(
	sent: Extract<SubmitResult, { kind: "timeout" }>,
): Unresolved {
	return {
		txHash: sent.txHash,
		...(sent.window === undefined ? {} : { window: sent.window }),
		...(sent.progress === undefined ? {} : { progress: sent.progress }),
		...(sent.closedAfterDeadline === undefined
			? {}
			: { closedAfterDeadline: sent.closedAfterDeadline }),
	};
}

/**
 * `unresolved` after a lookup that left it open, with how far that lookup
 * read the history and the ledger it saw close after the deadline. What an
 * earlier lookup established stays: a later one that fails says nothing
 * against it.
 */
function goneOn(
	unresolved: Unresolved,
	seen: Extract<Lookup, { kind: "pending" }>,
): Unresolved {
	return {
		...unresolved,
		...(seen.progress === undefined ? {} : { progress: seen.progress }),
		...(seen.closedAfterDeadline === undefined
			? {}
			: { closedAfterDeadline: seen.closedAfterDeadline }),
	};
}

/**
 * What happened to the temporary account's units at the end of a run.
 * `retry`, when present, tries again with the same account — the only way
 * back to it, since its key lives nowhere but this tab.
 */
export type Cleanup = (
	| {
			readonly returned: bigint;
			/** Something the wallet's balance showed that the send-back did not explain. */
			readonly discrepancy?: string;
	  }
	| {
			readonly failed: string;
			/** The transaction this waits on, whose outcome is open. */
			readonly pendingTxHash?: string;
			/**
			 * A ledger the RPC reported closed after that transaction's
			 * deadline, once a status check has seen one. The transaction
			 * can no longer apply, so state from this ledger on holds it
			 * either way; whether it did is still open, and `retry` sends
			 * nothing until that is known.
			 */
			readonly closedAfterDeadline?: number;
			readonly retry?: () => Promise<Cleanup>;
	  }
) & {
	/**
	 * The latest ledger a transaction of the run, the send-back included,
	 * was known to have settled in when this was reported.
	 */
	readonly settledThrough?: number;
};

/**
 * A sent transaction whose outcome is still open: its hash, the window a
 * lookup can prove it expired from, how far the history was read, and
 * `closedAfterDeadline` (see `Cleanup`).
 */
export interface Unresolved {
	readonly txHash: string;
	readonly window?: InclusionWindow;
	readonly progress?: HistoryProgress;
	readonly closedAfterDeadline?: number;
}

/**
 * Keep the temporary signer reachable while retrying only the lookup.
 * `onSettled(false)` means the transaction is known not to have applied
 * (it failed on-chain, or provably expired unincluded), so sending again
 * is safe; while it may still apply, the page keeps waiting. Each status
 * check goes on with the history where the one before stopped.
 *
 * A transaction that settled is noted in `soundness` first: the balance
 * read and send-back that may follow must not describe state from before
 * it. A lookup that leaves it open goes on as `goneOn` says.
 */
function waitForCleanupReceipt(
	server: rpc.Server,
	soundness: Sep41Context["soundness"],
	unresolved: Unresolved,
	failed: string,
	onSettled: (succeeded: boolean) => Promise<Cleanup>,
): Cleanup {
	const { txHash, window, progress, closedAfterDeadline } = unresolved;
	if (txHash === "") return { failed };
	return {
		failed:
			closedAfterDeadline === undefined
				? `${failed}. Transaction ${txHash} may still apply.`
				: `${failed}. Transaction ${txHash} can no longer apply: ledger ${closedAfterDeadline} closed after its deadline. Whether it applied before then is not yet known.`,
		pendingTxHash: txHash,
		...(closedAfterDeadline === undefined ? {} : { closedAfterDeadline }),
		async retry() {
			const seen = await lookupOutcome(
				server,
				txHash,
				window,
				undefined,
				progress,
			);
			if (seen.kind === "pending") {
				return waitForCleanupReceipt(
					server,
					soundness,
					goneOn(unresolved, seen),
					failed,
					onSettled,
				);
			}
			if (seen.kind === "applied" || seen.kind === "failed") {
				noteSettled(soundness, seen.ledger);
			}
			return onSettled(seen.kind === "applied");
		},
	};
}

export interface RunOutcome {
	readonly results: readonly CheckResult[];
	readonly exitCode: number;
	/**
	 * When the run supplied its own second account: how many units went back
	 * to the holder at the end, or why they could not. Absent when the
	 * visitor named the counterparty.
	 */
	readonly cleanup?: Cleanup;
	/**
	 * The latest ledger a transaction of the run, the send-back included,
	 * settled in, when one did. A later run's reads must describe state
	 * from it or after.
	 */
	readonly settledThrough?: number;
	/**
	 * A write of the run whose outcome stayed unknown, when no cleanup waits
	 * on it: it may still land and move the wallet's balance, so the page
	 * holds the next run until `transactionStatus` settles it or finds it
	 * can no longer land. A cleanup that waits on it carries it instead.
	 */
	readonly unresolvedWrite?: Unresolved;
	/**
	 * Why the run could not set up its own second account, when it could
	 * not. The run went ahead without one: the four spender-signed checks
	 * then report what they would need.
	 */
	readonly spenderSetupFailed?: string;
}

/**
 * Whether a string is a contract id this run can use.
 *
 * Checked before any network call so a typo reports as a typo rather than
 * as an RPC failure ten seconds later — which is exactly why this uses the
 * SDK's strkey decoder rather than a shape regex. Strkey carries a CRC16,
 * so a single mistyped character is detectable here; `C` followed by 55
 * `A`s matches `/^C[A-Z2-7]{55}$/` and is not a contract id.
 *
 * Still says nothing about whether the contract exists. That is the run's
 * first real question.
 */
export function looksLikeContractId(value: string): boolean {
	return StrKey.isValidContract(value.trim());
}

/** Same rule for the G-addresses the parties use. */
export function looksLikeAccountId(value: string): boolean {
	return StrKey.isValidEd25519PublicKey(value.trim());
}

/**
 * Inspect the contract a run would assess, before the page starts one. An
 * address that names nothing stops the page while a pending send-back's
 * key is still held; `runChecks` takes the answer as `inspected` and does
 * not read the contract again.
 */
export async function inspectTarget(
	contractId: string,
	rpcUrl: string,
): Promise<ContractCode> {
	return inspectContract(
		new rpc.Server(rpcUrl, { timeout: RPC_TIMEOUT_MS }),
		contractId.trim(),
	);
}

/**
 * Text from the contract or the RPC, made safe to show on the page and to
 * copy into a report: secret keys are removed, as the CLI removes them, and
 * characters that reorder or hide text (bidi overrides, control
 * characters) become a space, so the words around them stay apart. Line
 * breaks stay, because evidence spans lines.
 */
export function pageText(text: string): string {
	return redactSecretSeeds(text).replace(
		// biome-ignore lint/suspicious/noControlCharactersInRegex: the characters removed
		/(?:[\p{Bidi_Control}\p{Zl}\p{Zp}]|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F])+/gu,
		" ",
	);
}

/** Every string in a before/after map, cleaned. */
function pageState(
	state: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
	return state === undefined
		? undefined
		: Object.fromEntries(
				Object.entries(state).map(([key, value]) => [key, pageText(value)]),
			);
}

function forPage(result: CheckResult): CheckResult {
	const { evidence } = result;
	const cleaned: Record<string, unknown> = { ...evidence };
	for (const key of ["before", "after", "confirmAfter"] as const) {
		if (evidence?.[key] !== undefined) cleaned[key] = pageState(evidence[key]);
	}
	if (evidence?.error !== undefined) cleaned.error = pageText(evidence.error);
	return {
		...result,
		actual: pageText(result.actual),
		expected: pageText(result.expected),
		evidence: cleaned as CheckResult["evidence"],
	};
}

/**
 * Run the full suite against a contract, signing through the wallet.
 *
 * Each write waits for a ledger to close. `onProgress` reports completed
 * checks while the suite is running.
 */
export async function runChecks(
	request: RunRequest,
	onProgress?: (completed: number, total: number) => void,
	onStage?: (text: string) => void,
): Promise<RunOutcome> {
	const server = new rpc.Server(request.rpcUrl, { timeout: RPC_TIMEOUT_MS });
	const contractId = request.contractId.trim();

	// The spec, when the contract has one. A WASM token's spec says which
	// members it declares, so undeclared ones report NOT_IMPLEMENTED without
	// spending a call; a SAC has none and every member is attempted blind.
	const inspected =
		request.inspected ?? (await inspectContract(server, contractId));
	// Same early stop as the CLI: an address that names nothing is a usage
	// error, not a verdict. Funding the temporary account first would spend
	// a faucet claim and then report a wall of unassessed rows against a
	// contract that is not there.
	if (inspected.kind === "missing") {
		throw new Error(`no contract found at ${contractId}`);
	}
	const specFunctions = inspected.kind === "wasm" ? inspected.functions : null;

	// Simulation needs a source account with a sequence number. The wallet's
	// own account is the natural one — it is the account that will sign.
	const source = await server.getAccount(request.ownerAddress);

	const signer =
		request.ownerSigner === null
			? undefined
			: (request.ownerSigner ??
				freighterSigner(request.ownerAddress, request.networkPassphrase));

	// A reads-only run sets up no second account either: funding one (or
	// trustlining it) would write, and its keypair would sign. The spender
	// is a generated address with no key, as after a failed setup, or the
	// counterparty the visitor named, which reads can still describe.
	const namedSpender = request.spenderAddress?.trim();
	const spender =
		request.ownerSigner === null
			? {
					party:
						namedSpender !== undefined && namedSpender !== ""
							? { address: namedSpender, isThrowaway: false }
							: {
									address: Keypair.random().publicKey(),
									isThrowaway: true,
								},
				}
			: await spenderParty(
					request,
					server,
					source,
					// An asset contract by its executable, not by a spec that could not
					// be read: WASM whose spec cannot be read is a custom token.
					inspected.kind === "native" && inspected.stellarAsset,
					onStage,
				);
	// The setup's own transactions count like the suite's writes: every read
	// after them must describe state from the ledger they landed in, or after.
	// So does the ledger the request names, past which an earlier run's
	// transaction may have moved the wallet's balance.
	const soundness: Sep41Context["soundness"] = {};
	noteSettled(soundness, request.minLedger);
	noteSettled(soundness, spender.settledThrough);

	const ctx: Sep41Context = {
		server,
		contractId,
		source,
		networkPassphrase: request.networkPassphrase,
		specFunctions,
		parties: {
			owner: {
				address: request.ownerAddress,
				...(signer === undefined ? {} : { signer }),
				isThrowaway: false,
			},
			spender: spender.party,
		},
		// Fresh per run, exactly as the CLI builds them.
		establishedAllowances: new Set(),
		soundness,
	};

	const assessed = await runSuite(sep41Suite, ctx, (event) => {
		if (event.kind === "finished") {
			onProgress?.(event.completed, event.total);
		}
	});
	const results = withCoverageGaps(assessed).map(forPage);
	const settled = () =>
		soundness.settledThrough === undefined
			? {}
			: { settledThrough: soundness.settledThrough };
	// With no send-back to wait on it, a write whose outcome stayed unknown
	// goes to the page, which holds the next run until it can no longer land.
	const open = soundness.unresolvedWrite;
	const unresolved =
		open === undefined || open.txHash === "" ? {} : { unresolvedWrite: open };
	if (spender.temporary === undefined) {
		return {
			results,
			exitCode: exitCodeFor(results),
			...settled(),
			...unresolved,
			...(spender.setupFailed === undefined
				? {}
				: { spenderSetupFailed: spender.setupFailed }),
		};
	}
	const temporary = spender.temporary;
	// XLM is not sent back: what the account holds there is almost entirely
	// Friendbot's funding, not the visitor's. An asset contract whose asset
	// could not be read may be XLM's, and an issued asset's would have given
	// the account no trustline to hold any units: either way there is
	// nothing to send back.
	if (temporary.asset === "native" || temporary.asset === "unidentified") {
		return {
			results,
			exitCode: exitCodeFor(results),
			cleanup: { returned: 0n, ...settled() },
			...settled(),
			...unresolved,
		};
	}
	// Each cleanup, and each one a retry leads to, says where the run's
	// transactions have settled by then: a retry can find a receipt, or
	// land a send-back, after the run has returned.
	const reported = (cleanup: Cleanup): Cleanup => {
		if ("returned" in cleanup || cleanup.retry === undefined) {
			return { ...cleanup, ...settled() };
		}
		const retry = cleanup.retry;
		return {
			...cleanup,
			...settled(),
			retry: async () => reported(await retry()),
		};
	};
	// A failed return keeps the temporary account's key alive in `retry`, so
	// the page can try again instead of stranding the units: the key exists
	// nowhere else, and without it the units cannot be moved.
	const returnState: ReturnState = {};
	const attempt = async (): Promise<Cleanup> => {
		onStage?.(
			returnState.awaiting === undefined
				? "Sending the temporary account's units back to your wallet…"
				: "Checking that the temporary account's units reached your wallet…",
		);
		const outcome = await returnUnits(
			server,
			request,
			temporary,
			soundness,
			returnState,
		);
		if (outcome.kind === "returned") {
			return outcome.discrepancy === undefined
				? { returned: outcome.amount }
				: { returned: outcome.amount, discrepancy: outcome.discrepancy };
		}
		if (outcome.kind === "pending") {
			const { transfer, amount, ownerBefore } = outcome;
			return waitForCleanupReceipt(
				server,
				soundness,
				transfer,
				"the transfer back could not be confirmed",
				async (succeeded) => {
					if (succeeded) {
						returnState.awaiting = { amount, ownerBefore };
					}
					return attempt();
				},
			);
		}
		return outcome.retryable
			? { failed: outcome.failed, retry: attempt }
			: { failed: outcome.failed };
	};
	const pending = soundness.unresolvedWrite;
	const cleanup =
		pending === undefined
			? await attempt()
			: waitForCleanupReceipt(
					server,
					soundness,
					pending,
					"cleanup is paused while an earlier transaction is unresolved",
					attempt,
				);
	return {
		results,
		exitCode: exitCodeFor(results),
		cleanup: reported(cleanup),
		...settled(),
	};
}
