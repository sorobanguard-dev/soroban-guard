/**
 * Checks the exact balance deltas of a transfer signed by the holder.
 * For issued assets and WASM tokens, concurrent activity can affect the
 * separate before and after reads.
 */
import { addressArg, amountArg } from "../../core/invoke.ts";
import type { CheckResult } from "../../core/types.ts";
import type { Sep41Context } from "../context.ts";
import { submitCheckWrite } from "../write.ts";
import { assertDeltas, partialObservations, writeEvidence } from "./delta.ts";
import { assessNativeTransfer } from "./native-xlm.ts";
import { readBalance, readErrors, settleRead } from "./quantity.ts";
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

		// Each read settles on its own: a throw on one side must not discard a
		// defect the other side already returned.
		const ownerSettled = await settleRead(readBalance(ctx, owner.address));
		const spenderSettled = await settleRead(readBalance(ctx, spender.address));
		const ownerRead = ownerSettled.read;
		const spenderRead = spenderSettled.read;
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
			const details = [ownerRead, spenderRead]
				.flatMap((read) => (read.kind === "value" ? [] : [read.detail]))
				.join("; ");
			return unverifiable(
				`balances unreadable; cannot establish a before state to compare against (${details})`,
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

		// Preserve the settled hash when a later balance read fails, and keep
		// whatever the other read answered: a throw is one unreadable
		// observation, not a reason to drop the rest.
		const before = { holder: beforeOwner, recipient: beforeSpender };
		const afterOwnerSettled = await settleRead(readBalance(ctx, owner.address));
		const afterSpenderSettled = await settleRead(
			readBalance(ctx, spender.address),
		);
		const afterOwner = afterOwnerSettled.read;
		const afterSpender = afterSpenderSettled.read;
		const afterError = readErrors([afterOwnerSettled, afterSpenderSettled]);
		const defect = [afterOwner, afterSpender].find(
			(read) => read.kind === "defect",
		);
		if (defect?.kind === "defect") {
			const defectError = [defect.error, afterError]
				.filter((text): text is string => text !== undefined && text !== "")
				.join("; ");
			return {
				...transferMeta,
				status: "FAIL",
				expected: EXPECTED,
				actual: `transfer applied, then ${defect.detail}`,
				evidence: {
					...writeEvidence(submitted, before),
					...(defectError === "" ? {} : { error: defectError }),
				},
				durationMs: elapsed(),
			};
		}
		// Values are judged before missing answers: a proven mismatch is a
		// FAIL even when the other balance timed out.
		const partial = partialObservations([
			{ label: "holder", before: beforeOwner, after: afterOwner },
			{ label: "recipient", before: beforeSpender, after: afterSpender },
		]);
		return assertDeltas(
			transferMeta,
			EXPECTED,
			partial.observations,
			[
				{ label: "holder", delta: -TRANSFER_AMOUNT },
				{ label: "recipient", delta: TRANSFER_AMOUNT },
			],
			{
				...writeEvidence(submitted, before, partial.after),
				...(afterError === undefined ? {} : { error: afterError }),
			},
			elapsed(),
			partial.missing,
		);
	},
};
