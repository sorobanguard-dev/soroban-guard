/**
 * Checks a spender-signed transfer and the accompanying allowance draw-down.
 * A standalone run establishes an allowance if the existing one is insufficient.
 */
import { errorText } from "../../core/error-text.ts";
import { addressArg, amountArg } from "../../core/invoke.ts";
import type { CheckResult } from "../../core/types.ts";
import type { Sep41Context } from "../context.ts";
import { submitCheckWrite } from "../write.ts";
import { grantKey, submitApproval } from "./approve.ts";
import { assertDeltas, partialObservations, writeEvidence } from "./delta.ts";
import { assessNativeTransfer } from "./native-xlm.ts";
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
	isFeeAssetContract,
	notImplemented,
	refusalEvidence,
	SETTLED_FAILURE_ACTUAL,
	type SetupReceipt,
	setupEvidence,
	verdictHelpers,
	withSetupReceipt,
} from "./shared.ts";

const MOVE_AMOUNT = 1n;

const transferFromMeta = {
	id: "sep41-transfer_from",
	clause: "SEP-41 §transfer_from",
	layer: "behavior",
	requirement: "required",
} as const satisfies CheckMeta;

const EXPECTED =
	"transfer_from moves the amount and consumes the spender's allowance";

const { unverifiable, failed } = verdictHelpers(transferFromMeta, EXPECTED);

export const transferFromCheck = {
	...transferFromMeta,
	description: "transfer_from() moves the amount and draws down the allowance",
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
					return notImplemented(transferFromMeta, "transfer_from", elapsed());
				}
				// The premise is read through two getters. A spec that omits one
				// is answered here, rather than by a blind call whose trap would
				// be blamed on transfer_from.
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
						"transfer_from needs both keys: OWNER_SECRET to grant the allowance and SPENDER_SECRET to spend it",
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
						"holder and spender are the same address; a self-transfer nets zero and consumes no allowance — set SPENDER_ADDRESS to a different account",
						elapsed(),
					);
				}
				if (spender.isThrowaway) {
					return unverifiable(
						"the spender was generated for this run and its key is discarded at exit; set SPENDER_ADDRESS to an account you control before moving real balance",
						elapsed(),
					);
				}

				const ownerSettled = await settleRead(readBalance(ctx, owner.address));
				const spenderSettled = await settleRead(
					readBalance(ctx, spender.address),
				);
				const beforeBase = baselines({
					holder: ownerSettled.read,
					recipient: spenderSettled.read,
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
				let spenderBaseline = valueFrom(beforeBase, "recipient").amount;
				if (beforeOwnerAmount < MOVE_AMOUNT) {
					return unverifiable(
						`holder has ${beforeOwnerAmount}, nothing to transfer`,
						elapsed(),
					);
				}
				if (
					beforeOwnerAmount === ISSUER_SENTINEL_BALANCE ||
					spenderBaseline === ISSUER_SENTINEL_BALANCE
				) {
					return unverifiable(
						"one party is the asset issuer (balance reads i64::MAX); issuer transfers mint or burn rather than move, so the delta proves nothing",
						elapsed(),
					);
				}
				const native = isFeeAssetContract(
					ctx.contractId,
					ctx.networkPassphrase,
				);
				let holderBaseline = beforeOwnerAmount;

				const seededSettled = await settleRead(
					readAllowance(ctx, owner.address, spender.address),
				);
				const seeded = seededSettled.read;
				if (seeded.kind === "defect") {
					return failed(
						`${seeded.detail}; the before state cannot be trusted`,
						elapsed(),
						seeded.error === "" ? {} : { error: seeded.error },
					);
				}
				if (seeded.kind !== "value") {
					return unverifiable(
						`${seeded.detail}; the allowance cannot be read for setup`,
						elapsed(),
					);
				}
				// Use a sufficient standing allowance to avoid overwriting the existing grant.
				if (seeded.amount < MOVE_AMOUNT) {
					// A grant has to be made before it can be spent. Without
					// approve() in the spec, no grant can be established, and
					// this check has no premise to test.
					if (!isDeclared(ctx, "approve")) {
						return unverifiable(
							"the contract spec declares no approve(), so no allowance can be established for this check",
							elapsed(),
						);
					}
					const approval = await submitApproval(
						ctx,
						MOVE_AMOUNT,
						seeded.ledger,
					);
					if (approval.kind === "timeout" && approval.txHash !== "") {
						return {
							...transferFromMeta,
							status: "UNVERIFIABLE",
							expected: EXPECTED,
							actual:
								"could not establish an allowance to spend; approve must work before transfer_from can be assessed",
							evidence: { txHash: approval.txHash },
							durationMs: elapsed(),
						};
					}
					if (approval.kind !== "applied") {
						return unverifiable(
							"could not establish an allowance to spend; approve must work before transfer_from can be assessed",
							elapsed(),
							setupEvidence(approval),
						);
					}
					setupReceipt = { txHash: approval.txHash, ledger: approval.ledger };
					// Both parties are read again: the approval moved a ledger
					// forward, so the pre-setup balances may no longer describe
					// who holds what, and the next write would be credited with
					// a change setup caused. Native XLM measures the spend from
					// settled metadata instead, but its holder must still be
					// able to afford it.
					const refreshedOwner = await settleRead(
						readBalance(ctx, owner.address),
					);
					const refreshedSpender = await settleRead(
						readBalance(ctx, spender.address),
					);
					const refreshed = baselines({
						holder: refreshedOwner.read,
						recipient: refreshedSpender.read,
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
					spenderBaseline = valueFrom(refreshed, "recipient").amount;
					if (holderBaseline < MOVE_AMOUNT) {
						return unverifiable(
							`holder has ${holderBaseline} after the setup approval, nothing to transfer`,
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
				if (grantedAllowance < MOVE_AMOUNT) {
					return unverifiable(
						setupReceipt === undefined
							? `the standing allowance was ${seeded.amount} and now reads ${grantedAllowance}; it may have expired, which allowance() cannot show`
							: `the setup approval left an allowance of ${grantedAllowance}; approve is not honouring the amount it was given`,
						elapsed(),
					);
				}

				const submitted = await submitCheckWrite(ctx, {
					method: "transfer_from",
					// `to` is the spender: the only other account the run controls. A
					// contract that credits the caller instead of `to` passes too; see
					// the transfer_from entry in docs/check-reference.md.
					args: [
						addressArg(spender.address),
						addressArg(owner.address),
						addressArg(spender.address),
						amountArg(MOVE_AMOUNT),
					],
					signer: spender.signer,
				});

				const before = {
					holder: holderBaseline,
					recipient: spenderBaseline,
					allowance: grantedAllowance,
				};
				if (submitted.kind === "timeout") {
					return {
						...transferFromMeta,
						status: "UNVERIFIABLE",
						expected: EXPECTED,
						actual:
							submitted.txHash === ""
								? "stopped waiting, and no transaction hash was observed; the transfer may still apply"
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
							"the transfer was refused by the asset's own trustline policy, not by a defect in the contract",
							elapsed(),
							refusalEvidence(
								submitted.diagnostics,
								submitted.simulationLedger,
							),
						);
					}
					// allowance() omits expiry. A refusal against an older grant may mean it lapsed.
					if (
						!ctx.establishedAllowances.has(
							grantKey(owner.address, spender.address),
						)
					) {
						return unverifiable(
							"the transfer was refused against a standing allowance this run did not create; it may have expired, which allowance() cannot show",
							elapsed(),
							refusalEvidence(
								submitted.diagnostics,
								submitted.simulationLedger,
							),
						);
					}
					return failed(
						"a transfer_from within an allowance the contract itself granted was refused",
						elapsed(),
						refusalEvidence(submitted.diagnostics, submitted.simulationLedger),
					);
				}

				if (native) {
					const after = await settleRead(
						readAllowance(ctx, owner.address, spender.address),
					);
					return assessNativeTransfer(
						transferFromMeta,
						EXPECTED,
						submitted,
						[
							{ label: "holder", address: owner.address, delta: -MOVE_AMOUNT },
							{
								label: "recipient",
								address: spender.address,
								delta: MOVE_AMOUNT,
							},
						],
						elapsed(),
						{
							before: grantedAllowance,
							after: after.read,
							delta: -MOVE_AMOUNT,
						},
					);
				}

				const settled = writeEvidence(submitted, before);
				// Each read settles on its own: one throw must not discard the
				// hash, nor a defect another read already returned.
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
						return failed(`transfer applied, then ${read.detail}`, elapsed(), {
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
						label: "recipient",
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
					transferFromMeta,
					EXPECTED,
					partial.observations,
					[
						{ label: "holder", delta: -MOVE_AMOUNT },
						{ label: "recipient", delta: MOVE_AMOUNT },
						{ label: "allowance", delta: -MOVE_AMOUNT },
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
				...transferFromMeta,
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
