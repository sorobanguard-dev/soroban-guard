/**
 * The SEP-41 standard's entry point: which members the spec requires, which
 * of them this suite currently assesses, and the bridge between the two.
 *
 * Coverage is a first-class concern here, not an afterthought. A suite that
 * passes every check it happens to own would otherwise report "conformant"
 * for a token whose transfer was never examined — so unassessed members
 * become explicit UNVERIFIABLE rows, and the exit code follows.
 */
import type { CheckResult, Suite } from "../core/types.ts";
import { allowanceCheck } from "./checks/allowance.ts";
import { approveCheck } from "./checks/approve.ts";
import { balanceCheck } from "./checks/balance.ts";
import { burnCheck } from "./checks/burn.ts";
import { burnFromCheck } from "./checks/burn_from.ts";
import { decimalsCheck } from "./checks/decimals.ts";
import { expiredAllowanceCheck } from "./checks/expired-allowance.ts";
import { nameCheck } from "./checks/name.ts";
import { unauthorizedTransferFromCheck } from "./checks/negative.ts";
import { negativeAmountTransferCheck } from "./checks/negative-amount.ts";
import {
	selfTransferCheck,
	zeroAmountTransferCheck,
} from "./checks/no-op-transfer.ts";
import { overBalanceTransferCheck } from "./checks/over-balance.ts";
import { symbolCheck } from "./checks/symbol.ts";
import { transferCheck } from "./checks/transfer.ts";
import { transferFromCheck } from "./checks/transfer_from.ts";
import type { Sep41Context } from "./context.ts";
import { guardWriteCheck } from "./write.ts";

export type { Sep41Context } from "./context.ts";

/**
 * The ten required SEP-41 token-interface members. The suite may cover a
 * subset; anything uncovered is a gap in our knowledge, not a contract
 * verdict — see withCoverageGaps.
 */
export const SEP41_MEMBERS: readonly string[] = [
	"allowance",
	"approve",
	"balance",
	"burn",
	"burn_from",
	"decimals",
	"name",
	"symbol",
	"transfer",
	"transfer_from",
];

/**
 * Append UNVERIFIABLE rows for required members no check assessed, so the
 * report shows the gap and the exit code reflects it. Without this, a suite
 * would exit 0 — "verified conformant" — on the strength of the members it
 * happens to cover, while approve, burn and friends went unexamined.
 *
 * A member is covered only by its base check, `sep41-<member>`. A variant
 * such as `sep41-transfer-negative-amount` exercises one refusal, not the
 * member's behaviour, so it never stands in for a missing base check.
 */
export function withCoverageGaps(
	results: readonly CheckResult[],
): CheckResult[] {
	const ran = new Set(results.map((result) => result.id));
	const gaps = SEP41_MEMBERS.filter(
		(member) => !ran.has(`sep41-${member}`),
	).map(
		(member): CheckResult => ({
			id: `sep41-${member}`,
			clause: `SEP-41 §${member}`,
			// Shallowest claim: nothing was observed, not even the interface.
			layer: "interface",
			requirement: "required",
			status: "UNVERIFIABLE",
			expected: `${member}() is assessed by the suite`,
			actual: "not assessed by this suite",
			evidence: {},
			durationMs: 0,
		}),
	);
	return [...results, ...gaps];
}

/**
 * The SEP-41 suite. This object is the only thing core ever sees — the
 * runner takes a Suite, never a SEP-41 import.
 */
export const sep41Suite: Suite<Sep41Context> = {
	standard: "SEP-41",
	checks: [
		decimalsCheck,
		balanceCheck,
		allowanceCheck,
		nameCheck,
		symbolCheck,
		// Writes after reads: a read failure is cheap to learn and does not
		// spend a ledger close.
		//
		// The negative check goes first among them, for two reasons. Its
		// premise is an absence — no allowance — and approve would grant the
		// very thing it needs missing. And it needs the holder to have
		// something worth taking, which transfer and burn each spend: on a
		// holder with exactly one unit, running them first starves the check
		// that matters most into UNVERIFIABLE. It costs nothing to move,
		// since a correct contract refuses at simulation and touches no
		// state at all.
		guardWriteCheck(unauthorizedTransferFromCheck),
		// Refusal checks before the moves they would otherwise be starved by:
		// they need a readable balance, not a large one, and they spend
		// nothing when the contract behaves — but a holder drained to zero by
		// the writes below makes `balance + 1` equal 1, which a contract
		// could refuse for having nothing at all rather than for checking its
		// floor.
		//
		// Among themselves they run least-destructive first, which matters
		// only when the contract is broken — and that is exactly when a
		// verdict is worth having. A refusal check that is ignored *moves*
		// what it offered, so the four differ sharply in what they leave
		// behind: zero moves zero whatever the implementation does, because
		// the amount is the thing that would move. A self-transfer *should*
		// net zero and usually does, but it is not guaranteed to — a
		// contract that reads both balances before writing either lets the
		// second write clobber the first, and the fixture in this repo does
		// exactly that — the debit is overwritten by the credit, so the
		// holder nets the amount instead of zero. So self is
		// least-disturbance rather than
		// no-disturbance, and it goes second. A negative amount shifts one
		// unit. `balance + 1` takes everything and drives
		// the holder below zero, which is unsound accounting — and every
		// later check then reads that instead of testing its own rule (see
		// `soundness` on Sep41Context). Putting it last costs nothing on a
		// conformant token and is the difference between learning one defect
		// and learning all of them.
		guardWriteCheck(zeroAmountTransferCheck),
		guardWriteCheck(selfTransferCheck),
		guardWriteCheck(negativeAmountTransferCheck),
		guardWriteCheck(overBalanceTransferCheck),
		guardWriteCheck(transferCheck),
		guardWriteCheck(approveCheck),
		guardWriteCheck(transferFromCheck),
		guardWriteCheck(burnCheck),
		guardWriteCheck(burnFromCheck),
		// Last: the only check that waits on wall-clock time. It approves a
		// grant built to lapse, waits for its six ledgers to pass (about half
		// a minute), then spends — so running it earlier would delay every
		// verdict behind it for a question none of them depend on. Its own
		// allowance is deliberately unregistered, so it cannot disturb the
		// _from checks above either.
		guardWriteCheck(expiredAllowanceCheck),
	],
};
