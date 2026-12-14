/**
 * Checks the exact balance deltas of a transfer signed by the holder.
 * For issued assets and WASM tokens, concurrent activity can affect the
 * separate before and after reads.
 */
import { errorText } from "../../core/error-text.ts";
import { addressArg, amountArg } from "../../core/invoke.ts";
import type { CheckResult } from "../../core/types.ts";
import type { Sep41Context } from "../context.ts";
import { submitCheckWrite } from "../write.ts";
import { assertDeltas, writeEvidence } from "./delta.ts";
import { assessNativeTransfer } from "./native-xlm.ts";
import { type QuantityRead, readBalance } from "./quantity.ts";
import {
	type CheckMeta,
	classifyStanding,
	ISSUER_SENTINEL_BALANCE,
	isDeclared,
	isFeeAssetContract,
	notImplemented,
	refusalEvidence,
	SETTLED_FAILURE_ACTUAL,
	verdictHelpers,
} from "./shared.ts";

/** One unit of the token's smallest denomination: the least disruptive move. */
const TRANSFER_AMOUNT = 1n;

const transferMeta = {
	id: "sep41-transfer",
	clause: "SEP-41 §transfer",
	layer: "behavior",
	requirement: "required",
} as const satisfies CheckMeta;

const EXPECTED = "transfer moves the amount from holder to recipient";

const { unverifiable } = verdictHelpers(transferMeta, EXPECTED);

export const transferCheck = {
	...transferMeta,
	description: "transfer() moves the amount between two observed balances",
	async run(ctx: Sep41Context): Promise<CheckResult> {
		const started = Date.now();
		const elapsed = () => Date.now() - started;
		if (!isDeclared(ctx, "transfer")) {
			return notImplemented(transferMeta, "transfer", elapsed());
		}

		const { owner, spender } = ctx.parties;
		if (owner.signer === undefined) {
			return unverifiable(
				"no signing authority for the holder; set OWNER_SECRET to an account that both signs and holds this token",
				elapsed(),
			);
		}

		// Library callers can supply a signer for a different address.
		if (owner.signer.address !== owner.address) {
			return unverifiable(
				`the holder is ${owner.address} but the signer signs as ${owner.signer.address}; supply a signer for the holder`,
				elapsed(),
			);
		}

		if (spender.isThrowaway) {
			return unverifiable(
				"the recipient was generated for this run and its key is discarded at exit; set SPENDER_ADDRESS to an account you control before moving real balance",
				elapsed(),
			);
		}

		if (owner.address === spender.address) {
			return unverifiable(
				"holder and recipient are the same address; a self-transfer nets zero and proves nothing — set SPENDER_ADDRESS to a different account",
				elapsed(),
			);
		}

		const ownerRead = await readBalance(ctx, owner.address);
		const spenderRead = await readBalance(ctx, spender.address);
		// Look for a defective balance on either side before handling missing answers.
		for (const read of [ownerRead, spenderRead]) {
			if (read.kind === "defect") {
				return {
					...transferMeta,
					status: "FAIL",
					expected: EXPECTED,
					actual: `${read.detail}; the before state cannot be trusted`,
					evidence: read.error === "" ? {} : { error: read.error },
					durationMs: elapsed(),
				};
			}
		}
		if (ownerRead.kind !== "value" || spenderRead.kind !== "value") {
			return unverifiable(
				"balances unreadable; cannot establish a before state to compare against",
				elapsed(),
			);
		}
		const beforeOwner = ownerRead.amount;
		const beforeSpender = spenderRead.amount;
		if (beforeOwner < TRANSFER_AMOUNT) {
			return unverifiable(
				`holder has ${beforeOwner}, nothing to transfer`,
				elapsed(),
			);
		}
		// Issuer transfers mint or burn, so the issuer has no comparable balance.
		if (beforeOwner === ISSUER_SENTINEL_BALANCE) {
			return unverifiable(
				"holder is the asset issuer (balance reads i64::MAX); sending from an issuer mints rather than debits, so the delta proves nothing — point OWNER_SECRET at a holding account",
				elapsed(),
			);
		}
		if (beforeSpender === ISSUER_SENTINEL_BALANCE) {
			return unverifiable(
				"recipient is the asset issuer (balance reads i64::MAX); sending to an issuer burns rather than credits, so the delta proves nothing — point SPENDER_ADDRESS at a non-issuer account",
				elapsed(),
			);
		}

		const submitted = await submitCheckWrite(ctx, {
			method: "transfer",
			args: [
				addressArg(owner.address),
				addressArg(spender.address),
				amountArg(TRANSFER_AMOUNT),
			],
			signer: owner.signer,
		});

		if (submitted.kind === "timeout") {
			return {
				...transferMeta,
				status: "UNVERIFIABLE",
				expected: EXPECTED,
				actual:
					submitted.txHash === ""
						? "stopped waiting, and no transaction hash was observed; the transfer may still apply"
						: `stopped waiting on ${submitted.txHash}; it may still apply`,
				evidence: submitted.txHash === "" ? {} : { txHash: submitted.txHash },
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
					refusalEvidence(submitted.diagnostics, submitted.simulationLedger),
				);
			}
			return {
				...transferMeta,
				status: "FAIL",
				expected: EXPECTED,
				actual:
					"a transfer of an affordable amount, signed by the holder, was refused",
				evidence: refusalEvidence(
					submitted.diagnostics,
					submitted.simulationLedger,
				),
				durationMs: elapsed(),
			};
		}

		if (isFeeAssetContract(ctx.contractId, ctx.networkPassphrase)) {
			return assessNativeTransfer(
				transferMeta,
				EXPECTED,
				submitted,
				[
					{ label: "holder", address: owner.address, delta: -TRANSFER_AMOUNT },
					{
						label: "recipient",
						address: spender.address,
						delta: TRANSFER_AMOUNT,
					},
				],
				elapsed(),
			);
		}

		// Preserve the settled hash when a later balance read fails.
		const before = { holder: beforeOwner, recipient: beforeSpender };
		let afterOwner: QuantityRead | null = null;
		let afterSpender: QuantityRead | null = null;
		try {
			afterOwner = await readBalance(ctx, owner.address);
			afterSpender = await readBalance(ctx, spender.address);
		} catch (error) {
			return {
				...transferMeta,
				status: "UNVERIFIABLE",
				expected: EXPECTED,
				actual: "transfer applied, but reading the balances afterwards failed",
				evidence: {
					...writeEvidence(submitted, before),
					error: errorText(error),
				},
				durationMs: elapsed(),
			};
		}
		if (afterOwner?.kind !== "value" || afterSpender?.kind !== "value") {
			const reason =
				afterOwner?.kind === "defect"
					? afterOwner
					: afterSpender?.kind === "defect"
						? afterSpender
						: null;
			return {
				...transferMeta,
				status: reason === null ? "UNVERIFIABLE" : "FAIL",
				expected: EXPECTED,
				actual:
					reason === null
						? "transfer applied but balances were unreadable afterwards"
						: `transfer applied, then ${reason.detail}`,
				evidence: {
					...writeEvidence(submitted, before),
					...(reason === null || reason.error === ""
						? {}
						: { error: reason.error }),
				},
				durationMs: elapsed(),
			};
		}
		const after = {
			holder: afterOwner.amount,
			recipient: afterSpender.amount,
		};
		return assertDeltas(
			transferMeta,
			EXPECTED,
			[
				{ label: "holder", before: beforeOwner, after: afterOwner.amount },
				{
					label: "recipient",
					before: beforeSpender,
					after: afterSpender.amount,
				},
			],
			[
				{ label: "holder", delta: -TRANSFER_AMOUNT },
				{ label: "recipient", delta: TRANSFER_AMOUNT },
			],
			writeEvidence(submitted, before, after),
			elapsed(),
		);
	},
};
