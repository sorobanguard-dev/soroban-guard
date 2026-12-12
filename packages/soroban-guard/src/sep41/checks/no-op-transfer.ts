/**
 * Zero and self-transfers may be refused. An accepted call must leave
 * the balances of both parties unchanged.
 */
import { errorText } from "../../core/error-text.ts";
import { addressArg, amountArg } from "../../core/invoke.ts";
import type { CheckResult } from "../../core/types.ts";
import type { Sep41Context } from "../context.ts";
import { submitCheckWrite } from "../write.ts";
import { assessNativeTransfer } from "./native-xlm.ts";
import { type QuantityRead, readBalance } from "./quantity.ts";
import {
	inconclusiveResult,
	type RefusalWording,
	readRefusal,
} from "./refusal.ts";
import {
	type CheckMeta,
	ISSUER_SENTINEL_BALANCE,
	isDeclared,
	isFeeAssetContract,
	notImplemented,
	verdictHelpers,
} from "./shared.ts";

interface NoOpVariant {
	readonly meta: CheckMeta;
	readonly description: string;
	readonly expected: string;
	readonly wording: RefusalWording;
	readonly amount: bigint;
	readonly recipient: (parties: Sep41Context["parties"]) => string;
	readonly rationale: string;
	readonly guard?: (parties: Sep41Context["parties"]) => string | null;
	readonly minimumBalance: bigint;
	readonly watchRecipient: boolean;
}

function buildNoOpCheck(variant: NoOpVariant) {
	const { unverifiable, failed } = verdictHelpers(
		variant.meta,
		variant.expected,
	);
	return {
		...variant.meta,
		description: variant.description,
		async run(ctx: Sep41Context): Promise<CheckResult> {
			const started = Date.now();
			const elapsed = () => Date.now() - started;
			if (!isDeclared(ctx, "transfer")) {
				return notImplemented(variant.meta, "transfer", elapsed());
			}

			const { owner } = ctx.parties;
			if (owner.signer === undefined) {
				return unverifiable(
					"no signing authority for the holder; set OWNER_SECRET to attempt a transfer that must not move value",
					elapsed(),
				);
			}
			if (owner.signer.address !== owner.address) {
				return unverifiable(
					"the signer does not sign as the holder; supply a key for the address under test",
					elapsed(),
				);
			}
			const problem = variant.guard?.(ctx.parties) ?? null;
			if (problem !== null) {
				return unverifiable(problem, elapsed());
			}

			const before = await readBalance(ctx, owner.address);
			if (before.kind === "defect") {
				return failed(
					`${before.detail}; the premise cannot be established`,
					elapsed(),
					before.error === "" ? {} : { error: before.error },
				);
			}
			if (before.kind !== "value") {
				return unverifiable(
					"holder balance unreadable; cannot establish that it did not change",
					elapsed(),
				);
			}
			// Issuer balances use a sentinel that stays fixed even when value moves.
			if (before.amount === ISSUER_SENTINEL_BALANCE) {
				return unverifiable(
					"the holder is the asset issuer (balance reads i64::MAX); the sentinel does not move, so an unchanged balance would prove nothing",
					elapsed(),
				);
			}
			if (before.amount < variant.minimumBalance) {
				return unverifiable(
					`the holder has ${before.amount}; a refusal would say the account is empty rather than anything about this call`,
					elapsed(),
				);
			}

			// A broken zero transfer could credit only the recipient.
			let recipientBefore: bigint | null = null;
			if (variant.watchRecipient) {
				const read = await readBalance(ctx, variant.recipient(ctx.parties));
				if (read.kind === "defect") {
					return failed(
						`${read.detail}; the premise cannot be established`,
						elapsed(),
						read.error === "" ? {} : { error: read.error },
					);
				}
				if (read.kind !== "value") {
					return unverifiable(
						`recipient balance unreadable (${read.detail}); cannot establish that it did not change`,
						elapsed(),
					);
				}
				if (read.amount === ISSUER_SENTINEL_BALANCE) {
					return unverifiable(
						"the recipient is the asset issuer (balance reads i64::MAX); the sentinel does not move, so an unchanged balance would prove nothing",
						elapsed(),
					);
				}
				recipientBefore = read.amount;
			}

			const submitted = await submitCheckWrite(ctx, {
				method: "transfer",
				args: [
					addressArg(owner.address),
					addressArg(variant.recipient(ctx.parties)),
					amountArg(variant.amount),
				],
				signer: owner.signer,
			});

			if (
				submitted.kind === "applied" &&
				isFeeAssetContract(ctx.contractId, ctx.networkPassphrase)
			) {
				return assessNativeTransfer(
					variant.meta,
					variant.expected,
					submitted,
					recipientBefore === null
						? [{ label: "holder", address: owner.address, delta: 0n }]
						: [
								{ label: "holder", address: owner.address, delta: 0n },
								{
									label: "recipient",
									address: variant.recipient(ctx.parties),
									delta: 0n,
								},
							],
					elapsed(),
				);
			}

			const reading = readRefusal(submitted, variant.wording);
			if (reading.kind === "inconclusive") {
				return inconclusiveResult(
					reading,
					variant.meta,
					variant.expected,
					elapsed(),
				);
			}
			if (reading.kind === "refused") {
				return {
					...variant.meta,
					status: "PASS",
					expected: variant.expected,
					actual: `the call was refused, which moves nothing; SEP-41 permits refusing as readily as accepting it`,
					evidence: {
						before: {
							holder: `${before.amount}`,
							...(recipientBefore === null
								? {}
								: { recipient: `${recipientBefore}` }),
						},
						error: reading.diagnostics,
						...(reading.simulationLedger === undefined
							? {}
							: { ledger: reading.simulationLedger }),
					},
					durationMs: elapsed(),
				};
			}

			// Preserve the settled hash when a later balance read fails.
			let after: QuantityRead;
			try {
				after = await readBalance(ctx, owner.address);
			} catch (error) {
				return {
					...variant.meta,
					status: "UNVERIFIABLE",
					expected: variant.expected,
					actual:
						"the call was accepted but the resulting balance could not be read, so it is unknown whether anything moved",
					evidence: {
						before: {
							holder: `${before.amount}`,
							...(recipientBefore === null
								? {}
								: { recipient: `${recipientBefore}` }),
						},
						txHash: reading.txHash,
						ledger: reading.ledger,
						error: errorText(error),
					},
					durationMs: elapsed(),
				};
			}
			// A negative read records a defect for the run, so report it here.
			if (after.kind === "defect") {
				return failed(`the call was accepted and ${after.detail}`, elapsed(), {
					before: {
						holder: `${before.amount}`,
						...(recipientBefore === null
							? {}
							: { recipient: `${recipientBefore}` }),
					},
					txHash: reading.txHash,
					ledger: reading.ledger,
					...(after.error === "" ? {} : { error: after.error }),
				});
			}
			if (after.kind !== "value") {
				return unverifiable(
					`the call was accepted but ${after.detail}, so it is unknown whether anything moved`,
					elapsed(),
					{
						before: {
							holder: `${before.amount}`,
							...(recipientBefore === null
								? {}
								: { recipient: `${recipientBefore}` }),
						},
						txHash: reading.txHash,
						ledger: reading.ledger,
					},
				);
			}
			let recipientAfter: bigint | null = null;
			if (recipientBefore !== null) {
				let read: QuantityRead;
				try {
					read = await readBalance(ctx, variant.recipient(ctx.parties));
				} catch (error) {
					return {
						...variant.meta,
						status: "UNVERIFIABLE",
						expected: variant.expected,
						actual: `the call was accepted and the holder held at ${before.amount}, but the recipient's balance could not be read, so it is unknown whether value appeared there`,
						evidence: {
							before: {
								holder: `${before.amount}`,
								recipient: `${recipientBefore}`,
							},
							// Keep the recipient label from the before evidence.
							after: {
								holder: `${after.amount}`,
								recipient: "unreadable",
							},
							txHash: reading.txHash,
							ledger: reading.ledger,
							error: errorText(error),
						},
						durationMs: elapsed(),
					};
				}
				if (read.kind === "defect") {
					return failed(
						after.amount === before.amount
							? `the call was accepted and the holder held at ${before.amount}, but ${read.detail}`
							: `the call was accepted, the holder's balance moved from ${before.amount} to ${after.amount}, and ${read.detail}`,
						elapsed(),
						{
							before: {
								holder: `${before.amount}`,
								recipient: `${recipientBefore}`,
							},
							after: {
								holder: `${after.amount}`,
								recipient: "unreadable (defective read)",
							},
							txHash: reading.txHash,
							ledger: reading.ledger,
							...(read.error === "" ? {} : { error: read.error }),
						},
					);
				}
				// An observed holder change takes precedence over a missing recipient read.
				if (read.kind !== "value" && after.amount !== before.amount) {
					return failed(
						`the holder's balance moved from ${before.amount} to ${after.amount}; ${variant.rationale} (the recipient's balance could not be read, but the holder's move is the finding)`,
						elapsed(),
						{
							before: {
								holder: `${before.amount}`,
								recipient: `${recipientBefore}`,
							},
							after: {
								holder: `${after.amount}`,
								recipient: "unreadable",
							},
							txHash: reading.txHash,
							ledger: reading.ledger,
						},
					);
				}
				if (read.kind !== "value") {
					return {
						...variant.meta,
						status: "UNVERIFIABLE",
						expected: variant.expected,
						actual: `the call was accepted and the holder held at ${before.amount}, but the recipient's balance could not be read, so it is unknown whether value appeared there`,
						evidence: {
							before: {
								holder: `${before.amount}`,
								recipient: `${recipientBefore}`,
							},
							after: {
								holder: `${after.amount}`,
								recipient: "unreadable",
							},
							txHash: reading.txHash,
							ledger: reading.ledger,
						},
						durationMs: elapsed(),
					};
				}
				recipientAfter = read.amount;
			}

			const evidence = {
				before: {
					holder: `${before.amount}`,
					...(recipientBefore === null
						? {}
						: { recipient: `${recipientBefore}` }),
				},
				after: {
					holder: `${after.amount}`,
					...(recipientAfter === null
						? {}
						: { recipient: `${recipientAfter}` }),
				},
				txHash: reading.txHash,
				ledger: reading.ledger,
			};
			if (after.amount !== before.amount) {
				return failed(
					`the holder's balance moved from ${before.amount} to ${after.amount}; ${variant.rationale}`,
					elapsed(),
					evidence,
				);
			}
			if (recipientBefore !== null && recipientAfter !== recipientBefore) {
				return failed(
					`the holder held at ${before.amount} but the recipient moved from ${recipientBefore} to ${recipientAfter}; value appeared without leaving anywhere`,
					elapsed(),
					evidence,
				);
			}
			return {
				...variant.meta,
				status: "PASS",
				expected: variant.expected,
				actual:
					recipientBefore === null
						? `the call was accepted and the balance held at ${before.amount}`
						: `the call was accepted and both balances held, at ${before.amount} and ${recipientBefore}`,
				evidence,
				durationMs: elapsed(),
			};
		},
	};
}

export const zeroAmountTransferCheck = buildNoOpCheck({
	meta: {
		id: "sep41-transfer-zero-amount",
		clause: "SEP-41 §transfer",
		layer: "behavior",
		requirement: "required",
	} as const satisfies CheckMeta,
	description:
		"transfer() of zero moves nothing, whether it is accepted or refused",
	expected: "a transfer of zero leaves both balances unchanged",
	wording: {
		attempt: "the zero-amount transfer",
		rule: "a zero transfer leaves balances alone",
	},
	amount: 0n,
	recipient: (parties) => parties.spender.address,
	rationale: "a transfer of zero must move nothing",
	minimumBalance: 0n,
	watchRecipient: true,
	guard: (parties) => {
		if (parties.owner.address === parties.spender.address) {
			return "holder and recipient are the same address; that is the self-transfer case, not this one — set SPENDER_ADDRESS to a different account";
		}
		// A defective zero transfer can still send funds to a discarded key.
		if (parties.spender.isThrowaway) {
			return "the recipient was generated for this run and its key is discarded at exit; a contract that moved value on a zero transfer would send it somewhere unrecoverable — set SPENDER_ADDRESS to an account you control";
		}
		return null;
	},
});

export const selfTransferCheck = buildNoOpCheck({
	meta: {
		id: "sep41-transfer-self",
		clause: "SEP-41 §transfer",
		layer: "behavior",
		requirement: "required",
	} as const satisfies CheckMeta,
	description:
		"transfer() to yourself nets zero, whether it is accepted or refused",
	expected: "a transfer to oneself leaves the balance unchanged",
	wording: {
		attempt: "the self-transfer",
		rule: "a self-transfer nets zero",
	},
	amount: 1n,
	recipient: (parties) => parties.owner.address,
	rationale:
		"debiting and crediting the same address must net zero, so a change means one side was applied without the other",
	// A funded holder lets us attribute a refusal to self-transfer behavior.
	minimumBalance: 1n,
	watchRecipient: false,
});
