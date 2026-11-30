import { Account, Asset, Networks, xdr } from "@stellar/stellar-sdk";
import type { Signer } from "@stellar/stellar-sdk/contract";
import { afterEach, expect, it, vi } from "vitest";
import { RESULT_META } from "../../../src/core/invoke.ts";
import {
	selfTransferCheck,
	zeroAmountTransferCheck,
} from "../../../src/sep41/checks/no-op-transfer.ts";
import { transferCheck } from "../../../src/sep41/checks/transfer.ts";
import { transferFromCheck } from "../../../src/sep41/checks/transfer_from.ts";
import type { Sep41Context } from "../../../src/sep41/context.ts";
import receipts from "../../fixtures/native-xlm-transfers.json" with {
	type: "json",
};
import { okResponse, sequencedServer, stubSubmit } from "../fixtures.ts";

const OWNER = "GDMEI62DG7T56E2CRGHQBK66ZT73ITHV5VMNCUZUQLO53RHUAPVDGCDU";
const SPENDER = "GBGGCUZZDRWDTOI246OIC52Y2PQHBU4EHTIJ6GXP5LS2IZWK6CNGHVZQ";

function context(reads: readonly unknown[]): Sep41Context {
	return {
		contractId: Asset.native().contractId(Networks.TESTNET),
		networkPassphrase: Networks.TESTNET,
		server: sequencedServer(
			reads.map((amount) => ({
				...okResponse(amount),
				latestLedger: 6_000_000,
			})),
		),
		source: new Account(OWNER, "1"),
		specFunctions: null,
		establishedAllowances: new Set(),
		soundness: {},
		parties: {
			owner: {
				address: OWNER,
				signer: { address: OWNER } as Signer,
				isThrowaway: false,
			},
			spender: {
				address: SPENDER,
				signer: { address: SPENDER } as Signer,
				isThrowaway: false,
			},
		},
	};
}

function observed(id: keyof typeof receipts) {
	const { txHash, ledger, resultMetaXdr } = receipts[id];
	return {
		kind: "applied",
		txHash,
		ledger,
		[RESULT_META]: xdr.TransactionMeta.fromXdr(resultMetaXdr, "base64"),
	} as const;
}

afterEach(() => vi.restoreAllMocks());

it.each([
	["sep41-transfer", transferCheck, [100n, 5n], "holder -1, recipient +1"],
	[
		"sep41-transfer-zero-amount",
		zeroAmountTransferCheck,
		[100n, 5n],
		"holder 0, recipient 0",
	],
	["sep41-transfer-self", selfTransferCheck, [100n], "holder 0"],
	[
		"sep41-transfer_from",
		transferFromCheck,
		[100n, 5n, 2n, 2n, 1n],
		"holder -1, recipient +1, allowance -1",
	],
] as const)(
	"reads the settled operation for %s",
	async (id, check, reads, changes) => {
		const applied = observed(id);
		stubSubmit(applied);
		const result = await check.run(context(reads));
		expect(result.status).toBe("PASS");
		expect(result.actual).toContain(changes);
		expect(result.evidence).toMatchObject({
			txHash: applied.txHash,
			ledger: applied.ledger,
		});
	},
);

function withChanges(
	applied: ReturnType<typeof observed>,
	edit: (changes: readonly xdr.LedgerEntryChange[]) => xdr.LedgerEntryChange[],
) {
	const meta = applied[RESULT_META];
	if (meta.type !== "v4") throw new Error("expected a v4 Testnet receipt");
	const [operation] = meta.value.operations;
	if (operation === undefined) throw new Error("missing fixture operation");
	return {
		...applied,
		[RESULT_META]: xdr.TransactionMeta.v4(
			new xdr.TransactionMetaV4({
				...meta.value,
				operations: [
					new xdr.OperationMetaV2({
						...operation,
						changes: edit(operation.changes),
					}),
				],
			}),
		),
	};
}

it("FAILs a one-sided transfer even when the other account update is missing", async () => {
	const applied = observed("sep41-transfer");
	const zero = observed("sep41-transfer-zero-amount")[RESULT_META];
	if (zero.type !== "v4") throw new Error("expected a v4 Testnet receipt");
	const [operation] = zero.value.operations;
	if (operation === undefined) throw new Error("missing fixture operation");
	const ownerPair = operation.changes.slice(0, 2);
	stubSubmit(withChanges(applied, () => ownerPair));
	const result = await transferCheck.run(context([100n, 5n]));
	expect(result.status).toBe("FAIL");
	expect(result.actual).toContain("holder 0, expected -1");
});

it("keeps a settled transfer UNVERIFIABLE when balance metadata is missing", async () => {
	const { txHash, ledger } = observed("sep41-transfer");
	stubSubmit({ kind: "applied", txHash, ledger });
	const result = await transferCheck.run(context([100n, 5n]));
	expect(result.status).toBe("UNVERIFIABLE");
	expect(result.actual).toContain("XLM balance metadata");
	expect(result.evidence).toMatchObject({ txHash, ledger });
});

it("keeps a self-transfer UNVERIFIABLE when its balance update is incomplete", async () => {
	const applied = observed("sep41-transfer-self");
	stubSubmit(
		withChanges(applied, (changes) =>
			changes.filter((change) => change.type !== "ledgerEntryUpdated"),
		),
	);
	const result = await selfTransferCheck.run(context([100n]));
	expect(result.status).toBe("UNVERIFIABLE");
	expect(result.actual).toContain("holder was not observed");
});

it("FAILs if the delegated transfer did not consume allowance", async () => {
	stubSubmit(observed("sep41-transfer_from"));
	const result = await transferFromCheck.run(context([100n, 5n, 2n, 2n, 2n]));
	expect(result.status).toBe("FAIL");
	expect(result.actual).toContain("allowance 0, expected -1");
});

it("reports a defective allowance read even when XLM balance metadata is missing", async () => {
	const { txHash, ledger } = observed("sep41-transfer_from");
	stubSubmit({ kind: "applied", txHash, ledger });
	const result = await transferFromCheck.run(context([100n, 5n, 2n, 2n, 1]));
	expect(result.status).toBe("FAIL");
	expect(result.actual).toContain("allowance() returned");
	expect(result.evidence).toMatchObject({ txHash, ledger });
});

it("keeps a delegated transfer UNVERIFIABLE when the allowance cannot be read", async () => {
	const applied = observed("sep41-transfer_from");
	stubSubmit(applied);
	const result = await transferFromCheck.run(context([100n, 5n, 2n, 2n]));
	expect(result.status).toBe("UNVERIFIABLE");
	expect(result.actual).toContain("allowance was not observed");
	expect(result.evidence).toMatchObject({
		txHash: applied.txHash,
		ledger: applied.ledger,
	});
});
