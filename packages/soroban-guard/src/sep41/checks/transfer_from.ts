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
import { assertDeltas, writeEvidence } from "./delta.ts";
import { assessNativeTransfer } from "./native-xlm.ts";
import { type QuantityRead, readAllowance, readBalance } from "./quantity.ts";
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

/** A defect is the contract's fault; anything else leaves us without a baseline. */
function baselineProblem(
	read: QuantityRead,
	elapsed: () => number,
): CheckResult | null {
	if (read.kind === "defect") {
		return failed(
			`${read.detail}; the before state cannot be trusted`,
			elapsed(),
			read.error === "" ? {} : { error: read.error },
		);
	}
	if (read.kind !== "value") {
		return unverifiable(
			`${read.detail}; cannot establish a before state to compare against`,
			elapsed(),
		);
	}
	return null;
}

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

				const beforeOwner = await readBalance(ctx, owner.address);
				const beforeSpender = await readBalance(ctx, spender.address);
				// A known defect takes precedence over a missing read.
				for (const read of [beforeOwner, beforeSpender]) {
					if (read.kind === "defect") {
						return failed(
							`${read.detail}; the before state cannot be trusted`,
							elapsed(),
							read.error === "" ? {} : { error: read.error },
						);
					}
				}
				const ownerProblem = baselineProblem(beforeOwner, elapsed);
				if (ownerProblem !== null) {
					return ownerProblem;
				}
				const spenderProblem = baselineProblem(beforeSpender, elapsed);
				if (spenderProblem !== null) {
					return spenderProblem;
				}
				if (beforeOwner.kind !== "value" || beforeSpender.kind !== "value") {
					return unverifiable("balances unreadable", elapsed());
				}
				if (beforeOwner.amount < MOVE_AMOUNT) {
					return unverifiable(
						`holder has ${beforeOwner.amount}, nothing to transfer`,
						elapsed(),
					);
				}
				if (
					beforeOwner.amount === ISSUER_SENTINEL_BALANCE ||
					beforeSpender.amount === ISSUER_SENTINEL_BALANCE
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
				let holderBaseline = beforeOwner.amount;

				const seeded = await readAllowance(ctx, owner.address, spender.address);
				const seededProblem = baselineProblem(seeded, elapsed);
				if (seededProblem !== null) {
					return seededProblem;
				}
				if (seeded.kind !== "value") {
					return unverifiable("allowance unreadable", elapsed());
				}
				// Use a sufficient standing allowance to avoid overwriting the existing grant.
				if (seeded.amount < MOVE_AMOUNT) {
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
					if (!native) {
						let refreshedOwner: QuantityRead;
						try {
							refreshedOwner = await readBalance(ctx, owner.address);
						} catch (error) {
							// The setup approval landed, so a failed read keeps its receipt: a
							// reader can still find the transaction it settled.
							return unverifiable(
								"the setup approval applied, but reading the holder's balance afterwards failed",
								elapsed(),
								errorText(error),
							);
						}
						if (refreshedOwner.kind !== "value") {
							return (
								baselineProblem(refreshedOwner, elapsed) ??
								unverifiable("balances unreadable", elapsed())
							);
						}
						holderBaseline = refreshedOwner.amount;
					}
				}

				let beforeAllowance: QuantityRead;
				try {
					beforeAllowance = await readAllowance(
						ctx,
						owner.address,
						spender.address,
					);
				} catch (error) {
					if (setupReceipt === undefined) {
						throw error;
					}
					return unverifiable(
						"the setup approval applied, but reading the allowance afterwards failed",
						elapsed(),
						errorText(error),
					);
				}
				const allowanceProblem = baselineProblem(beforeAllowance, elapsed);
				if (allowanceProblem !== null) {
					return allowanceProblem;
				}
				if (beforeAllowance.kind !== "value") {
					return unverifiable(
						"allowance unreadable after the setup approval",
						elapsed(),
					);
				}
				if (beforeAllowance.amount < MOVE_AMOUNT) {
					return unverifiable(
						`the setup approval left an allowance of ${beforeAllowance.amount}; approve is not honouring the amount it was given`,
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
					recipient: beforeSpender.amount,
					allowance: beforeAllowance.amount,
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
					const after = await readAllowance(
						ctx,
						owner.address,
						spender.address,
					).catch(
						(error: unknown): QuantityRead => ({
							kind: "no-answer",
							detail: errorText(error),
						}),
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
							before: beforeAllowance.amount,
							after,
							delta: -MOVE_AMOUNT,
						},
					);
				}

				const settled = writeEvidence(submitted, before);
				// Preserve the settled hash when a later state read fails.
				let afterOwner: QuantityRead;
				let afterSpender: QuantityRead;
				let afterAllowance: QuantityRead;
				try {
					afterOwner = await readBalance(ctx, owner.address);
					afterSpender = await readBalance(ctx, spender.address);
					afterAllowance = await readAllowance(
						ctx,
						owner.address,
						spender.address,
					);
				} catch (error) {
					return {
						...transferFromMeta,
						status: "UNVERIFIABLE",
						expected: EXPECTED,
						actual: "transfer applied, but reading the state afterwards failed",
						evidence: {
							...settled,
							error: errorText(error),
						},
						durationMs: elapsed(),
					};
				}
				for (const read of [afterOwner, afterSpender, afterAllowance]) {
					if (read.kind === "defect") {
						return failed(`transfer applied, then ${read.detail}`, elapsed(), {
							...settled,
							...(read.error === "" ? {} : { error: read.error }),
						});
					}
				}
				if (
					afterOwner.kind !== "value" ||
					afterSpender.kind !== "value" ||
					afterAllowance.kind !== "value"
				) {
					return {
						...transferFromMeta,
						status: "UNVERIFIABLE",
						expected: EXPECTED,
						actual: "transfer applied but the state was unreadable afterwards",
						evidence: settled,
						durationMs: elapsed(),
					};
				}

				return assertDeltas(
					transferFromMeta,
					EXPECTED,
					[
						{
							label: "holder",
							before: holderBaseline,
							after: afterOwner.amount,
						},
						{
							label: "recipient",
							before: beforeSpender.amount,
							after: afterSpender.amount,
						},
						{
							label: "allowance",
							before: beforeAllowance.amount,
							after: afterAllowance.amount,
						},
					],
					[
						{ label: "holder", delta: -MOVE_AMOUNT },
						{ label: "recipient", delta: MOVE_AMOUNT },
						{ label: "allowance", delta: -MOVE_AMOUNT },
					],
					writeEvidence(submitted, before, {
						holder: afterOwner.amount,
						recipient: afterSpender.amount,
						allowance: afterAllowance.amount,
					}),
					elapsed(),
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
