import { StrKey, type xdr } from "@stellar/stellar-sdk";
import { RESULT_META, type SubmitResult } from "../../core/invoke.ts";
import type { CheckResult } from "../../core/types.ts";
import {
	assertDeltas,
	type Expectation,
	type Observation,
	writeEvidence,
} from "./delta.ts";
import type { QuantityRead } from "./quantity.ts";
import type { CheckMeta } from "./shared.ts";

type Applied = Extract<SubmitResult, { kind: "applied" }>;

interface AccountExpectation extends Expectation {
	readonly address: string;
}

/** Compare an existing account's balance using one prior state and one update. */
function accountBalance(
	changes: readonly xdr.LedgerEntryChange[],
	{ address, label }: AccountExpectation,
): Observation | undefined {
	const accountChanges = changes.filter((change) => {
		const data =
			change.type === "ledgerEntryRemoved" ? change.removed : change.value.data;
		const account = data.type === "account" ? data.account : undefined;
		return (
			account !== undefined &&
			StrKey.encodeEd25519PublicKey(account.accountId.ed25519.toXdrObject()) ===
				address
		);
	});
	const [before, after] = accountChanges;
	if (
		accountChanges.length !== 2 ||
		before?.type !== "ledgerEntryState" ||
		after?.type !== "ledgerEntryUpdated"
	) {
		return undefined;
	}
	const oldEntry = before.state.data;
	const newEntry = after.updated.data;
	if (oldEntry.type !== "account" || newEntry.type !== "account") {
		return undefined;
	}
	return {
		label,
		before: oldEntry.account.balance,
		after: newEntry.account.balance,
	};
}

export function assessNativeTransfer(
	meta: CheckMeta,
	expected: string,
	submitted: Applied,
	accounts: readonly AccountExpectation[],
	durationMs: number,
	allowance?: {
		readonly before: bigint;
		readonly after: QuantityRead;
		readonly delta: bigint;
	},
): CheckResult {
	const resultMeta = submitted[RESULT_META];
	const operations =
		resultMeta?.type === "v3" || resultMeta?.type === "v4"
			? resultMeta.value.operations
			: undefined;
	// The check submits a single operation. A different count leaves its changes unverified.
	const changes = operations?.length === 1 ? operations[0]?.changes : undefined;
	const observations: Observation[] = [];
	if (changes !== undefined) {
		for (const account of accounts) {
			const observation = accountBalance(changes, account);
			if (observation !== undefined) observations.push(observation);
		}
	}
	const expectations: Expectation[] = [...accounts];
	if (allowance !== undefined) {
		expectations.push({ label: "allowance", delta: allowance.delta });
		if (allowance.after.kind === "value") {
			observations.push({
				label: "allowance",
				before: allowance.before,
				after: allowance.after.amount,
			});
		}
	}
	const evidence =
		observations.length === 0
			? { txHash: submitted.txHash, ledger: submitted.ledger }
			: writeEvidence(
					submitted,
					Object.fromEntries(
						observations.map(({ label, before }) => [label, before]),
					),
					Object.fromEntries(
						observations.map(({ label, after }) => [label, after]),
					),
				);
	if (allowance?.after.kind === "defect") {
		const { detail, error } = allowance.after;
		return {
			...meta,
			status: "FAIL",
			expected,
			actual: `transfer applied, then ${detail}`,
			evidence: { ...evidence, ...(error === "" ? {} : { error }) },
			durationMs,
		};
	}
	const verdict = assertDeltas(
		meta,
		expected,
		observations,
		expectations,
		evidence,
		durationMs,
		allowance?.after.kind === "no-answer"
			? `operation balance metadata or the allowance was unavailable (${allowance.after.detail})`
			: "the settled operation did not provide the required XLM balance metadata",
	);
	return {
		...verdict,
		actual: `settled transfer, excluding network fees: ${verdict.actual}`,
	};
}
