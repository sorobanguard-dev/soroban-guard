/**
 * `transfer_from` must refuse an allowance that has expired.
 *
 * SEP-41's `approve` takes a `live_until_ledger` alongside the amount, so a
 * grant is a permission with a deadline rather than a standing one. A
 * contract that stores the amount and ignores the deadline leaves every
 * approval permanent: a spender authorized once for a single purchase can
 * come back a year later and spend again. Nothing a reader can observe
 * distinguishes the two, because `allowance()` returns the amount alone and
 * never the ledger it dies at.
 *
 * That invisibility is why this check has to *create* the condition it
 * tests. Every other negative check reads a premise and then violates it;
 * this one approves a grant with a deliberately short life, waits for the
 * ledger to pass it, and only then spends. It is the only check in the
 * suite that waits on wall-clock time, and the wait is bounded — if the
 * network does not advance, the run reports UNVERIFIABLE rather than
 * hanging or guessing.
 *
 * The grant is not recorded in `ctx.establishedAllowances`. That registry
 * means "this run watched it land, so it cannot have expired" — precisely
 * the opposite of what is built here, and registering it would teach the
 * `_from` checks to treat an expired grant as fresh.
 */
import type { Account } from "@stellar/stellar-sdk";
import { errorText } from "../../core/error-text.ts";
import { addressArg, amountArg } from "../../core/invoke.ts";
import type { CheckResult } from "../../core/types.ts";
import type { Sep41Context } from "../context.ts";
import { submitCheckWrite } from "../write.ts";
import { submitApproval } from "./approve.ts";
import {
	type QuantityRead,
	readAllowance,
	readBalance,
	settleRead,
} from "./quantity.ts";
import {
	inconclusiveResult,
	type RefusalWording,
	readRefusal,
} from "./refusal.ts";
import {
	type CheckMeta,
	callRead,
	classifyStanding,
	ISSUER_SENTINEL_BALANCE,
	isDeclared,
	notImplemented,
	type SetupReceipt,
	setupEvidence,
	verdictHelpers,
	withSetupReceipt,
} from "./shared.ts";

const SPEND_AMOUNT = 1n;

/**
 * Ledgers the deliberately short-lived grant is given, counted from the
 * ledger read before the approval is simulated and submitted.
 *
 * Simulating, submitting and confirming the approval, then reading it
 * back, can take three ledgers on testnet. With little more than that to
 * spare, the grant can expire before it lands or lapse before it is read
 * back, and the check reports UNVERIFIABLE on a conformant token.
 */
const SHORT_LIFETIME_LEDGERS = 6;

/**
 * How long to wait for the grant to lapse before giving up: six ledgers
 * at up to six seconds each, with room for a slow round.
 */
const MAX_WAIT_MS = 60_000;

/**
 * Rounds of observation that may be asked for to see the refused spend and
 * both balances answered from one ledger. A round is three read-only
 * requests at once, well inside a five-second ledger, so a round that
 * straddles a ledger close is the exception.
 */
const SAME_LEDGER_ROUNDS = 4;

/** One ledger's answers: the spend simulated read-only, and both balances. */
interface OneLedger {
	readonly ledger: number;
	readonly spend: Awaited<ReturnType<typeof callRead>>["outcome"];
	readonly holder: Extract<QuantityRead, { kind: "value" }>;
	readonly recipient: Extract<QuantityRead, { kind: "value" }>;
}
const POLL_INTERVAL_MS = 2_000;

const expiredMeta = {
	id: "sep41-transfer_from-expired",
	clause: "SEP-41 §transfer_from",
	layer: "behavior",
	requirement: "required",
} as const satisfies CheckMeta;

const EXPECTED =
	"transfer_from refuses a spend against an allowance whose live_until_ledger has passed";

const WORDING: RefusalWording = {
	attempt: "the expired-allowance spend",
	rule: "an allowance stops working once its ledger has passed",
};

const { unverifiable, failed } = verdictHelpers(expiredMeta, EXPECTED);

/** Wait until the chain is past `target`, or give up. Returns the ledger. */
async function waitForLedger(
	ctx: Sep41Context,
	target: number,
	deadline: number,
): Promise<number | null> {
	// Read, then wait, never the reverse. Checking the clock before the
	// read is what would give up on a window still had: a poll with a
	// second left would report "did not pass" on a ledger that had a second
	// to close in. So every pass reads first, and the wait is trimmed to
	// whatever remains rather than skipped — the deadline stays a real
	// bound, and the loop always ends on a read.
	//
	// Bounded by the deadline rather than by a count, unlike fundAccount's
	// retry: the caller states how long the answer is worth waiting for,
	// and how many polls fit in that is the poll interval's business.
	while (true) {
		const latest = await ctx.server.getLatestLedger();
		if (latest.sequence > target) {
			return latest.sequence;
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			return null;
		}
		await new Promise((resolve) =>
			setTimeout(resolve, Math.min(POLL_INTERVAL_MS, remaining)),
		);
	}
}

export const expiredAllowanceCheck = {
	...expiredMeta,
	description:
		"transfer_from() refuses a spend once the allowance's ledger has passed",
	async run(ctx: Sep41Context): Promise<CheckResult> {
		// Set once the setup approval lands. Every result after that point
		// carries its receipt (see withSetupReceipt).
		let setupReceipt: SetupReceipt | undefined;
		const runStarted = Date.now();
		let result: CheckResult;
		try {
			result = await (async (): Promise<CheckResult> => {
				const started = Date.now();
				const elapsed = () => Date.now() - started;
				if (!isDeclared(ctx, "transfer_from")) {
					return notImplemented(expiredMeta, "transfer_from", elapsed());
				}
				if (!isDeclared(ctx, "approve")) {
					return unverifiable(
						"the contract declares no approve, so no allowance can be created to expire",
						elapsed(),
					);
				}

				const { owner, spender } = ctx.parties;
				// Both keys: the holder grants, the spender spends.
				if (owner.signer === undefined || spender.signer === undefined) {
					return unverifiable(
						"expired-allowance needs both keys: OWNER_SECRET to grant the allowance and SPENDER_SECRET to attempt the spend",
						elapsed(),
					);
				}
				if (
					owner.signer.address !== owner.address ||
					spender.signer.address !== spender.address
				) {
					return unverifiable(
						"a signer does not match the party it signs for; supply keys for the addresses under test",
						elapsed(),
					);
				}
				if (owner.address === spender.address) {
					return unverifiable(
						"holder and spender are the same address; spending your own balance needs no allowance — set SPENDER_ADDRESS to a different account",
						elapsed(),
					);
				}
				// The spender receives here. A generated address discards its key at
				// exit, so a contract that wrongly allowed the spend would move the
				// unit somewhere unrecoverable.
				if (spender.isThrowaway) {
					return unverifiable(
						"the spender was generated for this run and its key is discarded at exit; set SPENDER_ADDRESS to an account you control before attempting a spend that may succeed",
						elapsed(),
					);
				}

				const holder = await readBalance(ctx, owner.address);
				// A defective balance() is the contract's fault whichever check reads
				// it; balanceCheck FAILs the identical response.
				if (holder.kind === "defect") {
					return failed(
						`${holder.detail}; the premise cannot be established`,
						elapsed(),
						holder.error === "" ? {} : { error: holder.error },
					);
				}
				if (holder.kind !== "value") {
					return unverifiable(
						"holder balance unreadable; cannot establish that there is anything to spend",
						elapsed(),
					);
				}
				if (holder.amount < SPEND_AMOUNT) {
					return unverifiable(
						`the holder has ${holder.amount}; a refusal would say the account is empty rather than anything about expiry`,
						elapsed(),
					);
				}

				const recipient = await readBalance(ctx, spender.address);
				if (recipient.kind === "defect") {
					return failed(
						`${recipient.detail}; the premise cannot be established`,
						elapsed(),
						recipient.error === "" ? {} : { error: recipient.error },
					);
				}
				if (recipient.kind !== "value") {
					return unverifiable(
						`recipient balance unreadable (${recipient.detail}); cannot establish that neither party is the asset issuer`,
						elapsed(),
					);
				}
				if (
					holder.amount === ISSUER_SENTINEL_BALANCE ||
					recipient.amount === ISSUER_SENTINEL_BALANCE
				) {
					return unverifiable(
						"one party is the asset issuer (balance reads i64::MAX); issuer transfers mint or burn rather than move, so the outcome would say nothing about expiry",
						elapsed(),
					);
				}

				// A grant already in place could stand in for the one built below: a
				// token that ignores approve would leave it there, and the spend
				// after the wait would use it. Its success would then be blamed on
				// expiry. Reading it first lets the read-back tell the two apart.
				const prior = await readAllowance(ctx, owner.address, spender.address);
				if (prior.kind === "defect") {
					return failed(
						`${prior.detail}; the premise cannot be established`,
						elapsed(),
						prior.error === "" ? {} : { error: prior.error },
					);
				}
				if (prior.kind !== "value") {
					return unverifiable(
						`allowance unreadable (${prior.detail}); a standing grant could not be ruled out`,
						elapsed(),
					);
				}
				// The amount approved must differ from the standing one, or the
				// read-back could not show which grant is in place. One more than the
				// spend does that; the spend itself stays at SPEND_AMOUNT.
				const approveAmount =
					prior.amount === SPEND_AMOUNT ? SPEND_AMOUNT + 1n : SPEND_AMOUNT;

				// Setup: a grant built to lapse. A failure here says nothing about
				// transfer_from, so it never reaches a verdict.
				const latest = await ctx.server.getLatestLedger();
				const expiresAt = latest.sequence + SHORT_LIFETIME_LEDGERS;
				const approval = await submitApproval(
					ctx,
					approveAmount,
					latest.sequence,
					SHORT_LIFETIME_LEDGERS,
					// Never registered. The registry means "fresh, so a refusal is
					// the contract's answer"; this grant is built to lapse, so
					// registering it would teach transfer_from and burn_from to read
					// an expired allowance as a live one and FAIL a correct contract.
					false,
				);
				if (approval.kind !== "applied") {
					return unverifiable(
						"could not establish a short-lived allowance; approve must work before expiry can be assessed",
						elapsed(),
						setupEvidence(approval),
					);
				}
				setupReceipt = { txHash: approval.txHash, ledger: approval.ledger };

				// An applied approval is not yet a grant. A contract that accepts
				// `approve` and stores nothing leaves this check testing an
				// allowance that never existed: the spend below is refused for
				// having no grant at all, and a refusal here is the PASS — so the
				// contract would be credited with honouring a deadline it does not
				// implement. SEP-41 reports an absent allowance and an expired one
				// identically, as zero, so only reading it back distinguishes them.
				let granted: QuantityRead;
				try {
					granted = await readAllowance(ctx, owner.address, spender.address);
				} catch (error) {
					// The setup approval landed, so a failed read keeps its receipt:
					// a reader can still find the transaction it settled.
					return unverifiable(
						"the setup approval applied, but reading the allowance back failed",
						elapsed(),
						errorText(error),
					);
				}
				if (granted.kind === "defect") {
					return failed(
						`${granted.detail}; the grant cannot be confirmed`,
						elapsed(),
						granted.error === "" ? {} : { error: granted.error },
					);
				}
				if (granted.kind !== "value" || granted.amount !== approveAmount) {
					return unverifiable(
						granted.kind === "value"
							? granted.amount < SPEND_AMOUNT
								? `approve was accepted but allowance() reports ${granted.amount}, so there is no live grant to expire; the spend would be refused for having none rather than for the deadline`
								: `approve of ${approveAmount} was accepted but allowance() reports ${granted.amount}, so the grant in place may not be the short-lived one, and the spend could use an older grant`
							: `approve was accepted but the allowance could not be read back (${granted.detail}), so it is unknown whether a grant exists to expire`,
						elapsed(),
					);
				}

				// A refusal proves the deadline only if this run saw the grant live
				// first. The approval lands in `approval.ledger` and the read-back
				// is answered from `granted.ledger`; the grant is live through
				// `expiresAt`. If either came later, the spend below would be
				// refused for having no grant at all, and that refusal would PASS.
				// `live_until_ledger` is inclusive, so `expiresAt` itself is live.
				if (approval.ledger > expiresAt || granted.ledger > expiresAt) {
					return unverifiable(
						`the approval landed at ledger ${approval.ledger} and was read back at ledger ${granted.ledger}, but the grant was live only through ledger ${expiresAt}; this run never saw it live, so a refusal could not be told from having no grant`,
						elapsed(),
					);
				}

				// The clock starts after setup, not at run start: premise reads and
				// the approval submission cost ledger closes of their own, and
				// charging them to the wait would time out a healthy network after
				// slow setup.
				const deadline = Date.now() + MAX_WAIT_MS;

				// Wait for the deadline to pass. Bounded: a stalled network is a fact
				// about the run, not a verdict about the contract.
				ctx.onWait?.(`waiting for allowance expiry after ledger ${expiresAt}`);
				const reached = await waitForLedger(ctx, expiresAt, deadline).finally(
					() => ctx.onWait?.(undefined),
				);
				if (reached === null) {
					return unverifiable(
						`the ledger did not pass ${expiresAt} within ${MAX_WAIT_MS / 1000}s, so the allowance may not have expired yet`,
						elapsed(),
					);
				}

				// Re-read: the wait is wall-clock time in which anything could have
				// moved the holder's balance, and a refusal against a drained
				// account would say "nothing to take" rather than anything about
				// the deadline. Every read from here, like the spend, comes from the
				// ledger the wait observed or a later one: a backend still before it
				// would describe state from before the deadline.
				const fresh = await readBalance(ctx, owner.address, reached);
				if (fresh.kind === "defect") {
					return failed(
						`${fresh.detail}; the premise cannot be established`,
						elapsed(),
						fresh.error === "" ? {} : { error: fresh.error },
					);
				}
				if (fresh.kind !== "value") {
					return unverifiable(
						`holder balance unreadable after the wait (${fresh.detail}); a refusal now would say nothing either way`,
						elapsed(),
					);
				}
				if (fresh.amount < SPEND_AMOUNT) {
					return unverifiable(
						"the holder spent elsewhere while waiting for the deadline; a refusal now would say the account drained rather than anything about expiry",
						elapsed(),
					);
				}

				// Same for the recipient: a trustline closed during the wait would
				// refuse for asset policy rather than the deadline. Issuer status
				// needs no re-check — addresses do not become issuers mid-run.
				const freshRecipient = await readBalance(
					ctx,
					spender.address,
					fresh.ledger,
				);
				if (freshRecipient.kind === "defect") {
					return failed(
						`${freshRecipient.detail}; the premise cannot be established`,
						elapsed(),
						freshRecipient.error === "" ? {} : { error: freshRecipient.error },
					);
				}
				if (freshRecipient.kind !== "value") {
					return unverifiable(
						`recipient balance unreadable after the wait (${freshRecipient.detail}); a refusal now would say nothing either way`,
						elapsed(),
					);
				}

				// The grant should be dead. If the contract still reports an
				// amount, that is not the verdict this check reaches: SEP-41
				// says an expired entry *should* be treated as 0, and the spend
				// is what settles whether the deadline was honoured. The stale
				// amount is named in the PASS sentence instead of gated on.
				const standing = await readAllowance(
					ctx,
					owner.address,
					spender.address,
					freshRecipient.ledger,
				);
				// A defective allowance() is the contract's fault, and this check
				// runs last — so recording it as merely "unreadable" and spending
				// anyway is the one path where a defect reaches no verdict at all.
				// Worse, the spend that follows would likely be refused, and a
				// refusal here is the PASS: the contract would be credited with
				// honouring a deadline in the same run it returned an impossible
				// quantity.
				if (standing.kind === "defect") {
					return failed(
						`${standing.detail}; the grant cannot be read to say what the spend was tested against`,
						elapsed(),
						standing.error === "" ? {} : { error: standing.error },
					);
				}
				const reported =
					standing.kind === "value" ? `${standing.amount}` : "unreadable";

				// Simulated at or after the latest of those reads, so the spend meets
				// the state they describe or a later one.
				const minLedger =
					standing.kind === "value" ? standing.ledger : freshRecipient.ledger;
				const submitted = await submitCheckWrite(ctx, {
					method: "transfer_from",
					args: [
						addressArg(spender.address),
						addressArg(owner.address),
						addressArg(spender.address),
						amountArg(SPEND_AMOUNT),
					],
					signer: spender.signer,
					minLedger,
				});

				const reading = readRefusal(submitted, WORDING);
				if (reading.kind === "inconclusive") {
					return inconclusiveResult(reading, expiredMeta, EXPECTED, elapsed());
				}
				if (reading.kind === "refused") {
					// The refusal is the deadline's only if, in the ledger it happened
					// in, the holder had the funds and the recipient its standing.
					// Reads either side of it cannot show that: on an account others
					// can use, a balance can drop for the spend and recover after.
					// The spend's simulation and both reads are read-only, so they are
					// taken together, from the refusal's ledger on, and again when
					// their answers come from different ledgers.
					const at = reading.simulationLedger;
					if (at === undefined || at < minLedger) {
						return unverifiable(
							"the refusal could not be tied to a ledger at or after the reads it was judged against",
							elapsed(),
							reading.diagnostics,
						);
					}
					const spendArgs = [
						addressArg(spender.address),
						addressArg(owner.address),
						addressArg(spender.address),
						amountArg(SPEND_AMOUNT),
					];
					// The reads already taken count when they came from the
					// refusal's own ledger.
					let seen: OneLedger | undefined =
						fresh.ledger === at && freshRecipient.ledger === at
							? {
									ledger: at,
									spend: { kind: "trapped", diagnostics: reading.diagnostics },
									holder: fresh,
									recipient: freshRecipient,
								}
							: undefined;
					let unread: Exclude<QuantityRead, { kind: "value" }> | undefined;
					let spenderAccount: Account | undefined;
					for (
						let round = 0;
						seen === undefined &&
						unread === undefined &&
						round < SAME_LEDGER_ROUNDS;
						round += 1
					) {
						// Simulated as the spend was sent: with the spender's account
						// as the source, as authorization is recorded relative to it.
						if (spenderAccount === undefined) {
							try {
								spenderAccount = await ctx.server.getAccount(spender.address);
							} catch (error) {
								unread = { kind: "no-answer", detail: errorText(error) };
								break;
							}
						}
						// Each answer settles on its own: a throw from one request must
						// not discard a defect another returned, nor the setup receipt.
						const [spendSettled, holderSettled, recipientSettled] =
							await Promise.all([
								callRead(
									ctx,
									"transfer_from",
									spendArgs,
									at,
									spenderAccount,
								).then(
									(spend) => ({ kind: "spend" as const, spend }),
									(error: unknown) => ({
										kind: "error" as const,
										error: errorText(error),
									}),
								),
								settleRead(readBalance(ctx, owner.address, at)),
								settleRead(readBalance(ctx, spender.address, at)),
							]);
						const holder = holderSettled.read;
						const recipient = recipientSettled.read;
						// Both balances are in hand, so a defect in either is the
						// contract's, whatever the other says.
						const reads = [holder, recipient];
						unread =
							reads.find(
								(read): read is Extract<QuantityRead, { kind: "defect" }> =>
									read.kind === "defect",
							) ??
							reads.find(
								(read): read is Exclude<QuantityRead, { kind: "value" }> =>
									read.kind !== "value",
							);
						if (spendSettled.kind === "error") {
							unread ??= {
								kind: "no-answer",
								detail: `the spend simulation failed (${spendSettled.error})`,
							};
						}
						if (
							unread === undefined &&
							spendSettled.kind === "spend" &&
							holder.kind === "value" &&
							recipient.kind === "value" &&
							spendSettled.spend.ledger === holder.ledger &&
							spendSettled.spend.ledger === recipient.ledger
						) {
							seen = {
								ledger: spendSettled.spend.ledger,
								spend: spendSettled.spend.outcome,
								holder,
								recipient,
							};
						}
					}
					if (unread?.kind === "defect") {
						return failed(
							`${unread.detail}; the premise cannot be established`,
							elapsed(),
							unread.error === "" ? {} : { error: unread.error },
						);
					}
					if (unread !== undefined) {
						return unverifiable(
							`a balance could not be read again after the refusal at ledger ${at} (${unread.detail}); a refusal then says nothing either way`,
							elapsed(),
							{ ledger: at, error: reading.diagnostics },
						);
					}
					if (seen === undefined) {
						return unverifiable(
							`the refusal, the holder's balance and the recipient's could not be observed in one ledger in ${SAME_LEDGER_ROUNDS} rounds from ledger ${at}`,
							elapsed(),
							{ ledger: at, error: reading.diagnostics },
						);
					}
					const { ledger, spend, holder, recipient } = seen;
					if (holder.amount < SPEND_AMOUNT) {
						// The refusal happened at ledger `at`; the balances were
						// observed at `ledger`. Record the refusal at its own ledger.
						return unverifiable(
							`the holder held ${holder.amount} at ledger ${ledger}, less than the spend, so the refusal may have been for funds rather than the deadline`,
							elapsed(),
							{ ledger: at, error: reading.diagnostics },
						);
					}
					if (spend.kind !== "trapped" || classifyStanding(spend) !== null) {
						// The re-simulation at this ledger tells a different story
						// than the first refusal: record this observation's own
						// diagnostics and ledger, not the first refusal's.
						const refusalAt =
							spend.kind === "ok" ? undefined : spend.diagnostics;
						return unverifiable(
							spend.kind === "trapped"
								? `at ledger ${ledger} the spend was refused by the asset's own policy, not by the contract`
								: spend.kind === "ok"
									? `the spend refused at ledger ${at} would be allowed at ledger ${ledger}, with the holder funded, so the first refusal was not the deadline's`
									: `the spend could not be simulated again at ledger ${ledger} (${spend.kind}: ${spend.diagnostics}), so the refusal at ledger ${at} cannot be tied to the deadline`,
							elapsed(),
							refusalAt === undefined
								? { ledger }
								: { ledger, error: refusalAt },
						);
					}
					return {
						...expiredMeta,
						status: "PASS",
						expected: EXPECTED,
						actual: `a spend against an allowance that expired at ledger ${expiresAt} was refused at ledger ${ledger}, in which the holder held ${holder.amount} and the recipient could receive${
							standing.kind === "value" && standing.amount > 0n
								? `; allowance() still reported ${standing.amount} after the deadline, although SEP-41 says an expired entry should be treated as 0`
								: ""
						}`,
						evidence: {
							before: {
								// The grant as read back right after approving, then
								// the amount reported after the wait. Without the first,
								// "0" reads the same as a grant that never landed —
								// and it is the confirmed grant that makes this PASS
								// a statement about the deadline.
								granted: `${granted.amount}`,
								allowance: reported,
								// The balances in the ledger of the refusal, which is
								// what makes it a refusal of the deadline.
								holder: `${holder.amount}`,
								recipient: `${recipient.amount}`,
							},
							ledger,
							error: spend.diagnostics,
						},
						durationMs: elapsed(),
					};
				}

				return failed(
					`a spend succeeded against an allowance that expired at ledger ${expiresAt}, applied at ledger ${reading.ledger}; consistent with the contract storing the amount but not its deadline, which would leave every approval it has ever granted permanent`,
					elapsed(),
					{
						// Post-wait, for the same reason as the PASS above: a FAIL
						// accuses the contract of ignoring a deadline, and the
						// balances it cites have to be the ones that were true when
						// the spend was submitted.
						before: {
							granted: `${granted.amount}`,
							allowance: reported,
							holder: `${fresh.amount}`,
							recipient: `${freshRecipient.amount}`,
						},
						txHash: reading.txHash,
						ledger: reading.ledger,
					},
				);
			})();
		} catch (error) {
			// A throw after the setup approval landed still names that
			// approval. The result is SKIPPED, as the runner would report it.
			if (setupReceipt === undefined) {
				throw error;
			}
			result = {
				...expiredMeta,
				status: "SKIPPED",
				expected: EXPECTED,
				actual: "the setup approval applied, but the check could not finish",
				evidence: { error: errorText(error) },
				durationMs: Date.now() - runStarted,
			};
		}
		return withSetupReceipt(result, setupReceipt);
	},
};
