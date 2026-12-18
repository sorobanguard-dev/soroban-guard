/**
 * SEP-41 §burn_from — a spender destroys the holder's tokens using the
 * allowance that authorised it.
 *
 * Two quantities move: the holder is debited and the allowance drawn down.
 * Nothing is credited, because a burn destroys rather than relocates — so
 * the spender's own balance must not change, and the allowance must fall by
 * the amount burned. A contract that burns without consuming the allowance
 * has left a standing permit to destroy more.
 *
 * Like transfer_from, the allowance is established here rather than assumed,
 * and the setup's failure reports UNVERIFIABLE rather than a verdict. Signed
 * by the spender, per `spender.require_auth()` in the clause.
 *
 * Irreversible: the tokens are gone. One unit, and every guard that protects
 * the operator applies.
 *
 * Non-atomic, and more so than burn: this spans six reads and two submissions
 * across separate ledger states, with no snapshot read available. Other
 * activity on either address in that window shifts a quantity the check did
 * not move, and the exact-delta assertion reads it as the contract losing or
 * inventing value. Use addresses dedicated to the run.
 */
import { errorText } from "../../core/error-text.ts";
import { addressArg, amountArg } from "../../core/invoke.ts";
import type { CheckResult } from "../../core/types.ts";
import type { Sep41Context } from "../context.ts";
import { submitCheckWrite } from "../write.ts";
import { grantKey, submitApproval } from "./approve.ts";
import { assertDeltas, partialObservations, writeEvidence } from "./delta.ts";
import {
	baselines,
	readAllowance,
	readBalance,
	readErrors,
	settleRead,
	valueFrom,
} from "./quantity.ts";
import {
	type CheckMeta,
	classifyStanding,
	ISSUER_SENTINEL_BALANCE,
	isDeclared,
	isNativeAssetRefusal,
	notImplemented,
	refusalEvidence,
	SETTLED_FAILURE_ACTUAL,
	type SetupReceipt,
	setupEvidence,
	verdictHelpers,
	withSetupReceipt,
} from "./shared.ts";

const BURN_AMOUNT = 1n;

const burnFromMeta = {
	id: "sep41-burn_from",
	clause: "SEP-41 §burn_from",
	layer: "behavior",
	requirement: "required",
} as const satisfies CheckMeta;

const EXPECTED =
	"burn_from removes the amount from the holder and consumes the allowance";

const { unverifiable, failed } = verdictHelpers(burnFromMeta, EXPECTED);

export const burnFromCheck = {
	...burnFromMeta,
	description: "burn_from() burns the amount and draws down the allowance",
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
				if (!isDeclared(ctx, "burn_from")) {
					return notImplemented(burnFromMeta, "burn_from", elapsed());
				}
				const absent = ["balance", "allowance"].filter(
					(method) => !isDeclared(ctx, method),
				);
				if (absent.length > 0) {
					return unverifiable(
						`the contract spec declares no ${absent.join(" or ")}(), which this check needs to establish its premise`,
						elapsed(),
					);
				}

				const { owner, spender } = ctx.parties;
				if (owner.signer === undefined || spender.signer === undefined) {
					return unverifiable(
						"burn_from needs both keys: OWNER_SECRET to grant the allowance and SPENDER_SECRET to spend it",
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
						"holder and spender are the same address; burning your own tokens is the burn clause, not this one — set SPENDER_ADDRESS to a different account",
						elapsed(),
					);
				}

				const ownerSettled = await settleRead(readBalance(ctx, owner.address));
				// The header promises the spender's own balance does not change — a
				// contract that debited both would be double-spending — so it has to
				// be observed, not assumed.
				const spenderSettled = await settleRead(
					readBalance(ctx, spender.address),
				);
				// Defects first across both reads (transfer.ts precedent): a missing
				// answer on one must not mask a defect on the other.
				const beforeBase = baselines({
					holder: ownerSettled.read,
					spender: spenderSettled.read,
				});
				if (beforeBase.kind === "defect") {
					return failed(
						`${beforeBase.detail}; the before state cannot be trusted`,
						elapsed(),
						beforeBase.error === "" ? {} : { error: beforeBase.error },
					);
				}
				if (beforeBase.kind === "missing") {
					const thrown = readErrors([ownerSettled, spenderSettled]);
					return unverifiable(
						`${beforeBase.detail}; cannot establish a before state to compare against`,
						elapsed(),
						thrown === undefined ? {} : { error: thrown },
					);
				}
				const beforeOwnerAmount = valueFrom(beforeBase, "holder").amount;
				let spenderBaseline = valueFrom(beforeBase, "spender").amount;
				if (beforeOwnerAmount < BURN_AMOUNT) {
					return unverifiable(
						`holder has ${beforeOwnerAmount}, nothing to burn`,
						elapsed(),
					);
				}
				if (beforeOwnerAmount === ISSUER_SENTINEL_BALANCE) {
					return unverifiable(
						"holder is the asset issuer (balance reads i64::MAX); burning from an issuer does not decrease it, so the delta proves nothing — point OWNER_SECRET at a holding account",
						elapsed(),
					);
				}
				// The baseline the delta below asserts against. Re-pointed after a
				// setup submit lands: the approval is signed by the holder, so on a
				// fee-asset the reads above predate a fee debit.
				let holderBaseline = beforeOwnerAmount;

				if (spenderBaseline === ISSUER_SENTINEL_BALANCE) {
					return unverifiable(
						"spender is the asset issuer (balance reads i64::MAX); its balance does not move with a burn, so the untouched-spender assertion proves nothing — point SPENDER_SECRET at a non-issuer account",
						elapsed(),
					);
				}

				// Setup: something must be allowed before it can be consumed.
				const seeded = await readAllowance(ctx, owner.address, spender.address);
				// A defective allowance() is the contract's fault whether it is read
				// for setup or for assertion — allowanceCheck FAILs the same
				// response, and one contract must not get two answers in one run.
				if (seeded.kind === "defect") {
					return failed(
						`${seeded.detail}; the before state cannot be trusted`,
						elapsed(),
						seeded.error === "" ? {} : { error: seeded.error },
					);
				}
				if (seeded.kind !== "value") {
					return unverifiable(
						"could not read the allowance to set up the test",
						elapsed(),
					);
				}
				// Consume a standing allowance rather than replacing it — see
				// transfer_from for the reasoning and the expiry caveat.
				// Whether this run established the allowance itself is answered by
				// the registry, not by whether setup ran just now (see transfer_from).
				if (seeded.amount < BURN_AMOUNT) {
					if (!isDeclared(ctx, "approve")) {
						return unverifiable(
							"the contract spec declares no approve(), so no allowance can be established for this check",
							elapsed(),
						);
					}
					const approval = await submitApproval(
						ctx,
						BURN_AMOUNT,
						seeded.ledger,
					);
					// A setup timeout names its hash in evidence: the approval may
					// yet apply, and a reader has to be able to look it up.
					if (approval.kind === "timeout" && approval.txHash !== "") {
						return {
							...burnFromMeta,
							status: "UNVERIFIABLE",
							expected: EXPECTED,
							actual:
								"could not establish an allowance to spend; approve must work before burn_from can be assessed",
							evidence: { txHash: approval.txHash },
							durationMs: elapsed(),
						};
					}
					if (approval.kind !== "applied") {
						return unverifiable(
							"could not establish an allowance to spend; approve must work before burn_from can be assessed",
							elapsed(),
							setupEvidence(approval),
						);
					}
					setupReceipt = { txHash: approval.txHash, ledger: approval.ledger };
					// The setup submit was signed by the holder, so on an asset that
					// also pays the fee the baseline above predates a debit this
					// check itself caused — re-read it rather than report the
					// network's fee as the contract's doing (see transfer_from).
					const refreshedOwner = await settleRead(
						readBalance(ctx, owner.address),
					);
					const refreshedSpender = await settleRead(
						readBalance(ctx, spender.address),
					);
					const refreshed = baselines({
						holder: refreshedOwner.read,
						spender: refreshedSpender.read,
					});
					if (refreshed.kind === "defect") {
						return failed(
							`${refreshed.detail}; the before state cannot be trusted`,
							elapsed(),
							refreshed.error === "" ? {} : { error: refreshed.error },
						);
					}
					if (refreshed.kind === "missing") {
						const thrown = readErrors([refreshedOwner, refreshedSpender]);
						return unverifiable(
							`the setup approval applied, but the balances cannot be read afterwards: ${refreshed.detail}`,
							elapsed(),
							thrown === undefined ? {} : { error: thrown },
						);
					}
					holderBaseline = valueFrom(refreshed, "holder").amount;
					spenderBaseline = valueFrom(refreshed, "spender").amount;
					if (holderBaseline < BURN_AMOUNT) {
						return unverifiable(
							`holder has ${holderBaseline} after the setup approval, nothing to burn`,
							elapsed(),
						);
					}
				}
				const allowanceSettled = await settleRead(
					readAllowance(ctx, owner.address, spender.address),
				);
				const beforeAllowance = allowanceSettled.read;
				if (beforeAllowance.kind === "defect") {
					return failed(
						`${beforeAllowance.detail}; the before state cannot be trusted`,
						elapsed(),
						beforeAllowance.error === ""
							? {}
							: { error: beforeAllowance.error },
					);
				}
				if (beforeAllowance.kind !== "value") {
					if (
						allowanceSettled.error !== undefined &&
						setupReceipt !== undefined
					) {
						return unverifiable(
							"the setup approval applied, but reading the allowance afterwards failed",
							elapsed(),
							allowanceSettled.error,
						);
					}
					return unverifiable(
						setupReceipt === undefined
							? `${beforeAllowance.detail}; the standing allowance could not be read again before the spend`
							: `${beforeAllowance.detail}; allowance unreadable after the setup approval`,
						elapsed(),
						allowanceSettled.error,
					);
				}
				const grantedAllowance = beforeAllowance.amount;
				if (grantedAllowance < BURN_AMOUNT) {
					return unverifiable(
						setupReceipt === undefined
							? `the standing allowance was ${seeded.amount} and now reads ${grantedAllowance}; it may have expired, which allowance() cannot show`
							: `the setup approval left an allowance of ${grantedAllowance}; approve is not honouring the amount it was given`,
						elapsed(),
					);
				}

				const submitted = await submitCheckWrite(ctx, {
					method: "burn_from",
					args: [
						addressArg(spender.address),
						addressArg(owner.address),
						amountArg(BURN_AMOUNT),
					],
					signer: spender.signer,
				});

				const before = {
					holder: holderBaseline,
					spender: spenderBaseline,
					allowance: grantedAllowance,
				};
				if (submitted.kind === "timeout") {
					return {
						...burnFromMeta,
						status: "UNVERIFIABLE",
						expected: EXPECTED,
						actual:
							submitted.txHash === ""
								? "stopped waiting, and no transaction hash was observed; the burn may still apply"
								: `stopped waiting on ${submitted.txHash}; it may still apply`,
						evidence:
							submitted.txHash === "" ? {} : { txHash: submitted.txHash },
						durationMs: elapsed(),
					};
				}
				if (submitted.kind === "restore") {
					return unverifiable(
						"archived state must be restored before this call can execute",
						elapsed(),
						submitted.diagnostics,
					);
				}
				if (submitted.kind === "rejected") {
					// Reached the ledger and died there — fee, sequence race or an
					// expired footprint. None of that reached the contract's logic, so
					// a FAIL here would accuse it of a refusal it never made.
					if (submitted.settled) {
						return unverifiable(SETTLED_FAILURE_ACTUAL, elapsed(), {
							error: submitted.diagnostics,
							...(submitted.txHash === undefined
								? {}
								: { txHash: submitted.txHash }),
							...(submitted.ledger === undefined
								? {}
								: { ledger: submitted.ledger }),
						});
					}
					if (classifyStanding(submitted) !== null) {
						return unverifiable(
							"the burn was refused by the asset's own trustline policy, not by a defect in the contract",
							elapsed(),
							refusalEvidence(
								submitted.diagnostics,
								submitted.simulationLedger,
							),
						);
					}
					// Refusal against a grant this run did not create is not evidence —
					// consult the registry, which records only allowances watched land.
					if (
						!ctx.establishedAllowances.has(
							grantKey(owner.address, spender.address),
						)
					) {
						return unverifiable(
							"the burn was refused against a standing allowance this run did not create; it may have expired, which allowance() cannot show",
							elapsed(),
							refusalEvidence(
								submitted.diagnostics,
								submitted.simulationLedger,
							),
						);
					}
					// Still a FAIL on the native asset — SEP-41 declares burn_from
					// with no exemption — but named, so a reader is not left hunting
					// a defect that is a documented property of XLM. See
					// isNativeAssetRefusal.
					return failed(
						isNativeAssetRefusal(submitted)
							? "the Stellar Asset Contract refuses burn_from on the native asset, which it gates deliberately — the clause is unmet, but this is a known property of XLM rather than a defect in this contract"
							: "a burn_from within an allowance the contract itself granted was refused",
						elapsed(),
						refusalEvidence(submitted.diagnostics, submitted.simulationLedger),
					);
				}

				const settled = writeEvidence(submitted, before);
				// The burn has applied and the tokens are gone, so a failed
				// after-read must not discard the hash: it is the only record of
				// what happened to them. Each read settles on its own for the
				// same reason.
				const afterReads = await Promise.all([
					settleRead(readBalance(ctx, owner.address)),
					settleRead(readBalance(ctx, spender.address)),
					settleRead(readAllowance(ctx, owner.address, spender.address)),
				]);
				const [afterOwnerRead, afterSpenderRead, afterAllowanceRead] =
					afterReads;
				const afterOwner = afterOwnerRead?.read;
				const afterSpender = afterSpenderRead?.read;
				const afterAllowance = afterAllowanceRead?.read;
				const afterError = readErrors(afterReads);
				for (const read of [afterOwner, afterSpender, afterAllowance]) {
					if (read?.kind === "defect") {
						const defectError = [read.error, afterError]
							.filter(
								(text): text is string => text !== undefined && text !== "",
							)
							.join("; ");
						return failed(`burn applied, then ${read.detail}`, elapsed(), {
							...settled,
							...(defectError === "" ? {} : { error: defectError }),
						});
					}
				}
				const partial = partialObservations([
					{
						label: "holder",
						before: holderBaseline,
						after: afterOwner ?? { kind: "no-answer", detail: "not read" },
					},
					{
						label: "spender",
						before: spenderBaseline,
						after: afterSpender ?? { kind: "no-answer", detail: "not read" },
					},
					{
						label: "allowance",
						before: grantedAllowance,
						after: afterAllowance ?? { kind: "no-answer", detail: "not read" },
					},
				]);
				return assertDeltas(
					burnFromMeta,
					EXPECTED,
					partial.observations,
					[
						{ label: "holder", delta: -BURN_AMOUNT },
						// The spender authorises the burn but pays nothing for it, so
						// debiting it too would be a double-spend — caught here.
						// Deliberately *not* marked as a fee payer, though the spender
						// signs. Its expected delta is zero, so a fee debit and a
						// contract wrongly debiting the spender are the same shape,
						// and the second is double-spending — a finding worth more
						// than a clean verdict on the native asset. Unlike transfer,
						// there is no counterparty credit to tell them apart.
						{ label: "spender", delta: 0n },
						{ label: "allowance", delta: -BURN_AMOUNT },
					],
					{
						...writeEvidence(submitted, before, partial.after),
						...(afterError === undefined ? {} : { error: afterError }),
					},
					elapsed(),
					partial.missing,
				);
			})();
		} catch (error) {
			// A throw after the setup approval landed still names that
			// approval. The result is SKIPPED, as the runner would report it.
			if (setupReceipt === undefined) {
				throw error;
			}
			result = {
				...burnFromMeta,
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
