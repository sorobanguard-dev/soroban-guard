# Checks reference

What each of the sixteen checks proves, needs, and reports, in the order the
suite runs them: five reads first, since they are cheap and need no keys;
then five of the six negative checks, which move no tokens on a conformant one and
whose premises the writes below would destroy; then the five writes that
actually move value. The sixth, the expiry check, runs last, because it is the
only one that waits on a ledger to close.

Two terms, used precisely throughout this repository:

- The **negative checks** are all six that assert what a contract must
  refuse or leave alone: `transfer_from-unauthorized`, `transfer-zero-amount`,
  `transfer-self`, `transfer-negative-amount`, `transfer-over-balance` and
  `transfer_from-expired`.
- The **refusal checks** are the four of those whose PASS *requires* a
  refusal: `transfer_from-unauthorized`, `transfer-negative-amount`,
  `transfer-over-balance` and `transfer_from-expired`. The remaining two —
  zero-amount and self-transfer — are **invariance checks**: SEP-41 permits
  either answer, so they assert arithmetic instead, and only a balance that
  moved is a finding.

A failed call counts as the contract refusing, for any check, only when
the simulation's diagnostic events show the contract's own code refused
it. The call's primary error must be one of two kinds:

- `Error(Contract, #n)`, where every error event carrying that code came
  from the contract itself, and at least one did. If a contract it called
  also raised the code, the events cannot say which one refused.
- `Error(WasmVm, InvalidAction)`, where an event shows the invoked method
  itself trapping, such as by panicking, and no other contract's VM
  failed. The same error also covers a module the VM could not load.

Any other failure gives no verdict, since it says nothing about the
contract: an error no event attributes, the host running out of budget,
an authorization the host required. A read then reports UNVERIFIABLE and a
write SKIPPED. A Stellar Asset Contract's own policy, such as a missing
trustline, is recognised from the refusing error event's message alone, so
a log that uses the same words changes nothing.

Attribution needs the simulation's diagnostic events, which an RPC can be
run without (stellar-rpc's `preflight-enable-debug`). Against such an RPC
no refusal is credited, and the evidence says the events were missing.

Every observation describes state from the latest ledger a transaction of
the run settled in, or later: the funding, a trustline, or a write,
including one that failed on the ledger. Servers behind one RPC URL can
answer from a backend still before that ledger, with state from before the
transaction. Such an answer is asked again for up to 20 seconds, then
refused: a read reports UNVERIFIABLE with the reason, and a write SKIPPED
without sending anything.

When a passage below says the four checks between `unauthorized` and the
writes "run least-destructive first", it means zero-amount, self-transfer,
negative-amount and over-balance in that order — two invariance checks and
two refusal checks, grouped by what they leave behind rather than by what
they assert.

Within that middle group the order is itself a safety property, and matters
only when the contract is broken — which is exactly when a verdict is worth
having. A check whose attempt the contract *ignores* moves what it offered,
so they run least-destructive first: a zero transfer moves zero whatever
the implementation does, since the amount is the thing that would move. A
self-transfer *should* net zero, but a contract that reads both balances
before writing either lets the credit clobber the debit and nets the
amount instead — so it is least-disturbance, not no-disturbance. A
negative amount shifts a single unit, either out of the holder or, if the
sign is read as a direction, out of the recipient. `balance + 1` takes
everything and leaves an account below zero. Once any quantity reads
negative the accounting is unsound, and later checks that read that
account report the reason instead of testing their own rule — so
`over-balance` goes last among them. The suite's ordering rules are pinned
by unit test rather than left to the comments.

A premise is what must be true *before* the check can say anything at all.
When a premise is missing the check reports UNVERIFIABLE — never FAIL,
because a missing key, an empty holder, or an unreadable balance is a fact
about the run, not about the contract. *Missing* is the operative word: a
premise read that arrives carrying something impossible is a different
case, and FAILs — see the paragraph below.

Unreadable and defective reads get different verdicts wherever a balance
or allowance is read. A read that simply did not arrive — no answer, an
archived entry, a trustline the asset never granted — is UNVERIFIABLE, as
above. A read that *did* arrive carrying something impossible — a value
that is not an `i128`, or a getter that trapped for no reason the asset
explains — is the contract misbehaving, and FAILs, whether it was taken to
establish a premise or to assert one.

A negative quantity FAILs once. The first check that reads one, whether
`sep41-balance`, `sep41-allowance` or a write establishing its premise,
FAILs it; every later check that meets a negative value reports
UNVERIFIABLE, because the contract's accounting can no longer be trusted
and one missing bounds check should not read as many findings.

Two inferences use observed values. A balance of exactly
`i64::MAX` is read as the SAC issuer's sentinel, and a trap whose text
matches the SAC host's trustline wording is downgraded to UNVERIFIABLE —
both on the *value observed*, never on proof of what contract produced it.
A custom token could trip either by coincidence (a genuine 922-billion-unit
holding, an error string that happens to match), and would then be skipped
rather than judged. Both fail safe — they withhold a verdict rather than
invent one — but the Status table's coverage claims should be read with
this in mind: "assessed" means observed and judged, except where these two
rules declined to judge.

## Reads

### `sep41-decimals` — interface

`decimals()` returns the token's decimal precision: a non-negative integer.
Any `u32` passes; an implausible one passes with the anomaly visible in the
message rather than failing a spec-legal value.

### `sep41-balance` — behavior

`balance()` returns a non-negative holding for the holder address. A
generated probe reporting `0` is UNVERIFIABLE instead of a vacuous pass —
`0` distinguishes nothing, while any other value rules out an always-zero
bug and PASSes.

### `sep41-allowance` — behavior

`allowance()` returns a non-negative approval from holder to spender. Same
probe rule as balance: `0` on a generated pair is UNVERIFIABLE.

### `sep41-name` — interface

`name()` returns a string. Empty is spec-legal, so it passes with the
anomaly visible rather than failing a contract the spec allows.

### `sep41-symbol` — interface

As `name`: any string passes, empty included, anomaly visible.

## Writes

Most writes move **1 unit**, sign, submit, and assert the before/after
state with the transaction hash and ledger as evidence — but the family
varies: `transfer_from-unauthorized` passes on a refusal and records the
refusal's error text instead of a transaction, and `approve` sets an
absolute allowance (including a confirming second approval of 2) rather
than a delta.

A holder needs **five** units plus XLM for fees for the full suite to
assess everything; with less, later checks honestly report UNVERIFIABLE.
Four of those five are spent: only `transfer`, `transfer_from`, `burn` and
`burn_from` move anything on a conformant token, since the refusal checks
are refused, the zero transfer moves nothing, and the self-transfer
returns what it sends. The fifth is not spent but must still be *there* —
`transfer_from-expired` runs last and needs a unit to attempt, so a holder
funded with exactly four arrives at it empty and gets an UNVERIFIABLE for
a drained account rather than a verdict about expiry. A token that does *not* refuse them spends more —
which is itself the finding.

### `sep41-transfer_from-unauthorized` — behavior

Attempts a spend with no allowance and **passes only when the contract
refuses** — the inverted mapping that catches a `transfer_from` which never
consults the allowance, something no positive check can distinguish because
a spend *within* a grant behaves identically either way. It does not test
`from.require_auth()` on `transfer`: every write here is signed by the
party the clause names, so a contract that forgot to demand that signature
is indistinguishable from one that demands it. Premise: the spender holds no
allowance, the holder holds something worth taking, neither party is the
asset issuer, the holder and spender differ, the spender is not a generated
address, and the spender's signer signs as the spender. Needs the spender's
key. Runs before `approve`, which would otherwise grant the allowance whose
absence is the premise.

### `sep41-transfer-zero-amount` — behavior

Transfers `0` and asserts the balance **did not change**. Unlike the
refusal checks, both answers are conformant: SEP-41 imposes no rule on a
zero amount, so a contract may accept it as a no-op or reject it, and
asserting "must reject" would invent a requirement and FAIL a correct
token. The FAIL is a balance that moved, or an after-read that came back
defective — a contract minting or burning on
a zero transfer. Needs the holder's key and a distinct recipient; no
minimum balance, since zero moves nothing even from an empty account.
First of the four because it is the only one that cannot disturb what
follows in any position: the amount is the thing that would move.
On native XLM, balance changes come from the settled operation, which
excludes transaction fees. Missing changes leave the corresponding balance
UNVERIFIABLE. An observed wrong delta still produces FAIL.

### `sep41-transfer-self` — behavior

Transfers one unit from the holder to itself and asserts the balance
**netted zero**. Same rule as the zero case: refusing and accepting are
both conformant, so a change is a finding — in either direction — and so is
an after-read that comes back defective rather than merely unreadable. A contract that debits without crediting when both
addresses match loses a unit on every self-send; one that reads both
balances into locals before writing either lets the credit overwrite the
debit and *gains* a unit instead. The second is what
`fixtures/vulnerable-token` does, and what the live log caught
(`1000 → 1001`). Needs the holder's key and at least one unit, or a
refusal would mean "empty account" rather than anything about
self-transfers. The recipient is the holder by construction, so
`SPENDER_ADDRESS` is irrelevant. Native XLM uses the same settled-operation
evidence as the zero case.

### `sep41-transfer-negative-amount` — behavior

Attempts a transfer of `-1` and **passes only when the contract refuses**.
SEP-41 types amounts as `i128`, which is signed, so a negative value
encodes cleanly and reaches the contract. The obvious implementation of one
is a reversed transfer: `transfer(attacker, victim, -1)` debits the victim
while the authorization check passes on the attacker, so the contract fails
to reject a reversed transfer. On a FAIL the direction the balance moved names which bug it
is: the holder gaining means the sign was honoured and the transfer ran
backwards; the holder losing means the sign was discarded; an unchanged
balance with the recipient's falling means a third party was debited.
Premises match over-balance; needs the holder's key.

### `sep41-transfer-over-balance` — behavior

Attempts to move `balance + 1` and **passes only when the contract
refuses** — a balance is a count of units that exist, so a transfer taking
it below zero has nothing to move. A contract that allows it either mints
silently or wraps the subtraction, and both let a holder spend value that
was never issued. Invisible to `sep41-transfer`, which moves an amount the
holder does own and behaves identically either way.

One unit past the balance rather than a huge number: a contract could
reject `u128::MAX` for an encoding reason that says nothing about its
arithmetic. Premise: the holder's balance is readable, neither party is the
asset issuer, the two differ, and the recipient is not a generated address
— a contract that wrongly allowed this would move the whole balance
somewhere unrecoverable. Needs the holder's key. Last of the four because
it is the most destructive when ignored: it takes the entire balance and
leaves an account below zero, after which later checks read the damage
instead of testing their own rule. It still runs before the spending
writes, which would otherwise leave `balance + 1` equal to 1, refusable for
having nothing at all rather than for checking a floor.

### `sep41-transfer` — behavior

Moves one unit from holder to recipient and asserts holder `-1`,
recipient `+1` exactly — a fee-on-transfer token FAILs here, correctly
against SEP-41, which gives transfer no fee semantics. Needs the holder's
key; the signing key must sign as the holder, the recipient must be a
distinct, non-generated, non-issuer address, and a non-issuer holder needs
a balance. Proves liveness only: it does not show the contract would refuse
an unauthorized move.

For native XLM, both balances are compared within the settled operation.

### `sep41-approve` — behavior

Sets the allowance to exactly 1 (overwriting, per the spec) and asserts
the exact value. It then confirms with a second approval of the observed
allowance plus one, which separates overwriting from accumulating or
ignoring the approval whatever the starting allowance. Needs the holder's
key.
Assertion is absolute, not a delta. Does not check the stored expiration:
`allowance()` returns the amount alone.

### `sep41-transfer_from` — behavior

Moves one unit holder → spender as the spender and asserts holder `-1`,
recipient `+1`, allowance `-1` — the draw-down is the distinguishing
requirement. Needs both keys. Establishes its own allowance when none
suffices; consumes a standing one when it does (never overwrites it).
On native XLM the balance deltas come from the settled operation. The
allowance is still checked with before and after reads.

The spender is also the `to` address, because the suite has only two
accounts it can sign for and trust to hold the token. So the check does not
tell apart a contract that credits `to` from one that credits the caller:
both pass. Spending an allowance into a third account is not exercised.

### `sep41-burn` — behavior

Destroys one unit of the holder's balance and asserts `-1`. Irreversible.
Needs the holder's key. Cannot show supply actually fell — SEP-41 declares
no `total_supply`, so a mint elsewhere during the burn is invisible.

### `sep41-burn_from` — behavior

Burns one unit as the spender, asserting holder `-1`, allowance `-1`, and
spender `0` — a debited spender alongside would be double-spending. Needs
both keys. Irreversible.

### `sep41-transfer_from-expired` — behavior

Approves a grant with a deliberately short `live_until_ledger`, reads it
back, waits for the ledger to pass it, then spends — and **passes only
when the contract refuses**. A contract that stores the amount and ignores
the deadline leaves every approval permanent: a spender authorized once
can return later and spend again. No read distinguishes the two, because
`allowance()` returns the amount alone and never the ledger it dies at.

It reads the standing allowance first. A grant already in place could
stand in for the short one: a token that ignores `approve` would leave it
there, and the spend after the wait would use it. So the check approves an
amount the read-back can tell apart: 1, or 2 when a grant of 1 is already
standing. It goes on only when the read-back equals that amount, and
reports UNVERIFIABLE when it does not. A token that adds to a standing 0,
or caps at or above the requested amount, reads back the same as a
correct one, so the check cannot tell those apart. It also assumes nothing
else changes the allowance between the standing read and the spend.

Every read after the wait, and the spend's simulation, comes from the
ledger the wait observed or a later one. A refusal counts only when one
ledger shows the spend refused by the contract, the holder holding enough
and the recipient's balance readable, so it was for the deadline rather
than for funds or a trustline. Those are read-only, so they are asked for
together, and again when the answers come from different ledgers, up to
four times; otherwise the check reports UNVERIFIABLE. A spend that
succeeds reports FAIL.

The spend's refusal is the verdict. If `allowance()` still reports a
positive amount after the deadline, the result says so, but it stays PASS:
SEP-41 says an expired entry "should be treated as a 0 amount allowance",
and `should` is not a MUST this check gates on. The clause under test is
`transfer_from`'s refusal, and failing the getter here would accuse the
contract of something this check did not set out to prove. The amount is
kept in the sentence and in the `allowance` evidence field.

The only check that creates the condition it tests, and the only one that
waits on wall-clock time — roughly half a minute. The 60-second budget covers
the polling, and one ledger request may still be in flight when it ends, so a
network that does not advance reports UNVERIFIABLE rather than hanging. Its
grant is deliberately **not** recorded in the run's allowance registry: that
registry means "fresh, so a refusal is the contract's answer", which is
the opposite of a grant built to lapse. Needs both keys, a funded holder,
and non-issuer parties. Runs last, so its wait delays nothing else.
Side effect to know: the setup approval overwrites any standing allowance
between the pair with a grant that lapses within six ledgers — after the
run the operator's grant is effectively zero, even where `approveCheck`
left it alone. Unlike the `_from` checks, which consume rather than
replace, this one cannot test expiry without granting first.

## Verdicts

- `PASS` — the clause was exercised and held.
- `FAIL` — the clause was exercised and was violated.
- `UNVERIFIABLE` — the clause could not be exercised; no verdict either way.
- `SKIPPED` — the check could not run (harness or network failure, a
  write whose simulation failed without its trace showing the contract
  refusing, or one the
  RPC kept simulating from before the run's latest transaction), or was
  not attempted because an earlier transaction's outcome is unknown.
  The check whose transaction that was reports UNVERIFIABLE with its hash,
  since it may still apply; every later write check then reports SKIPPED
  with the same hash, because it would be measuring state that
  transaction can still change.
- `NOT_IMPLEMENTED` — the contract does not declare this member (WASM
  spec introspection; SACs have no spec, so every member is attempted).

Exit codes follow: `0` conformant, `1` violation, `2` unknown. Anything
unassessed appears as a row with its explicit status (`UNVERIFIABLE`,
`SKIPPED` or `NOT_IMPLEMENTED`) rather than a silent omission.
