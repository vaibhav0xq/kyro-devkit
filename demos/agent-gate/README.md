# Agent gate

An agent that pays USDC invoices on Arc Testnet through the Circle CLI, with
Kyro in the approval path. `--network mainnet` points the same gate at Arc
Mainnet, with extra guards, see [Mainnet](#mainnet). Every payment the planner proposes passes through
one gate before anything is submitted:

```
planner  ->  pre-screen  ->  Kyro decision read  ->  operator policy  ->  decision receipt  ->  audit  ->  executor
             (no network)    (anonymous, 1 unit)    (proceed / hold / refuse) (live or --receipts on)      (Circle CLI)
```

Kyro answers with a verdict (allow, caution or block), an advisory USDC limit,
reasons, warnings and freshness. The agent's own policy decides what to do
with that. Kyro never moves funds and never blocks a transaction.

Two modes. **Dry-run**, the default, needs no credentials: for a proceed the
executor builds the exact Circle CLI command and prints it without running it.
**Live** spawns that command through the Circle CLI on the operator's machine,
once per proceed with an idempotency key, then reports what the CLI answered.
Everything before the executor is the same code in both modes.

**Status: the first live transfer through this gate ran on 9 September 2026
on Arc Testnet.** `--mode live --only inv-001` on Windows paid 1.5 USDC to the
inv-001 recipient through the Circle CLI, which reported state `COMPLETE` and
transaction
`0xe855692eff6927a7711c7dc483db6b82c4132d29eadbdd63f8a49165fe14f873`
([explorer](https://testnet.arcscan.app/tx/0xe855692eff6927a7711c7dc483db6b82c4132d29eadbdd63f8a49165fe14f873)).
One spawn with the run's own idempotency key, nothing retried; inv-002 and
inv-003 have not been run live. That transfer predates decision receipts in
the gate; no receipted live run has happened yet. The test suite still uses a
stand-in binary and never reaches Circle. A model-driven planner remains
planned, see [`CHANGELOG-ETHONLINE.md`](../../CHANGELOG-ETHONLINE.md).

## Run it

From the repository root, no credentials needed:

```bash
pnpm install
pnpm run build          # builds @kyrodev/sdk, which the demo imports from the workspace
pnpm agent-gate
```

Three scenes in [`tasks/invoices.example.json`](./tasks/invoices.example.json):

| Invoice | What it is | Kyro says | Policy does |
| --- | --- | --- | --- |
| inv-001 | 1.5 USDC to a claimed identity with committed evidence | allow, inside the advisory limit | proceed, prints the command |
| inv-002 | 2 USDC to a wallet Kyro has never indexed | caution, `indexing_required` baseline | hold |
| inv-003 | 1200 USDC to the same identity as inv-001 | allow, above the advisory limit | hold, offers a capped alternative |

A run costs three anonymous rate units against the live API, plus one
receipt creation per proceed when receipts are on (off by default in
dry-run, see [Decision receipts](#decision-receipts)).

Watch the gate fail closed without touching the network:

```bash
pnpm agent-gate -- --simulate timeout        # also rate_limit, server_error
pnpm agent-gate -- --only inv-002            # one scene
pnpm agent-gate -- --interactive             # a human may approve the capped amount on a hold
pnpm agent-gate -- --receipts on             # mint a decision receipt for the proceed, dry-run included
pnpm agent-gate -- --help
```

Simulated failures make no real read and say so wherever they surface: the
header, the Kyro line, the refusing condition and the summary. Flags and environment variables are listed by `--help` and in
[`.env.example`](./.env.example); flags win over the environment, the
environment wins over defaults. A `.env` file next to this README is read
without overriding variables that are already set.

## Live mode

Live mode is the same gate with a real executor. Nothing about the read, the
policy or the audit changes; what changes is that a proceed becomes one
`circle wallet transfer` on ARC-TESTNET (ARC with `--network mainnet`), paid from an agent wallet the
operator controls. Kyro is not in the payment: it answered a read, the
operator policy decided and the Circle CLI moved the USDC.

### Requirements

- Circle CLI 1.0.0 or later on this machine (`npm install -g @circle-fin/cli`),
  its terms accepted and a testnet agent session
  (`circle wallet login <email> --type agent --testnet`). Mainnet and testnet
  sessions are separate; `circle wallet status` shows both. Accepting the
  terms and the telemetry choice are the operator's; the demo never sets
  `CIRCLE_ACCEPT_TERMS`, `DO_NOT_TRACK` or `CIRCLE_VERSION_CHECK` on your
  behalf. Export them yourself if you want a non-interactive run.
- `AGENT_WALLET_ADDRESS`: the agent wallet's address on ARC-TESTNET (from
  `circle wallet list --chain ARC-TESTNET --type agent`; run
  `circle wallet create --testnet` if none is listed, without `--testnet`
  the CLI creates mainnet wallets). Live mode refuses to start without it,
  before the first read.
- Testnet USDC in that wallet
  (`circle wallet fund --address <AGENT_WALLET_ADDRESS> --chain ARC-TESTNET`
  drips from the Circle faucet). Gas on Arc is paid in USDC too.
- A task file whose recipients you control. The shipped example pays a real
  claimed identity in `inv-001`; `inv-002` pays `0x...dead`, a burn address
  that is there to be held, not paid. Replace it before a live run.
- One live run at a time per audit log. Live mode takes an exclusive lock
  (`agent-gate.audit.log.lock` next to the log) before it reads anything and
  removes it when the run ends, because the duplicate guard and the key
  reuse read the log and then write it. A second live run exits 1 and names
  the holder. If a run was killed and the file is left behind, check that no
  run is active, then delete it.

### Windows

`npm install -g @circle-fin/cli` on Windows leaves `circle.cmd`, a batch
shim, and Node refuses to start batch files without a shell (`EINVAL`, its
CVE-2024-27980 hardening). Point `CIRCLE_BIN` at the shim's full path, what
`where circle` prints, for example
`C:\Users\<you>\AppData\Roaming\npm\circle.cmd`. A bare `circle` is not
found from Node on Windows (`ENOENT`) because PATH lookup without a shell
does not try `.cmd`; the demo says so in the failure.

When `CIRCLE_BIN` ends in `.cmd` or `.bat` on Windows the demo starts it
through `cmd.exe /d /s /c` with one pre-quoted line: the shim path in double
quotes, then the same arguments dry-run prints. Before that line is built the
path is refused if it holds a character cmd.exe acts on (`" % ! ^ & | < >`),
and every argument is checked against the set the gate produces (letters,
digits, `.`, `_`, `-`); anything else is a `failed` spawn with nothing
started. It is still one process start per proceed with the same idempotency
key, and the audit log still records the CLI argv, not the cmd.exe line.
Anything that is not a batch file, on Windows or elsewhere, is spawned
directly as before.

One difference to know: if a run through the shim overruns
`CIRCLE_TIMEOUT_MS`, the demo stops cmd.exe, not the CLI's own Node process
underneath, which may keep running; the demo then waits for it to end (it
holds the output pipes) before reporting, so the timeout is not a hard
deadline on Windows. The result is `unknown` either way, the key stays with
the intent and nothing is retried; reconcile as described below before
running again.

### Manual preflight

The demo does not probe the CLI before a run; do these yourself once:

```bash
circle --version
circle wallet list --chain ARC-TESTNET --type agent --output json
circle wallet balance --address <AGENT_WALLET_ADDRESS> --chain ARC-TESTNET --output json
```

Then:

```bash
AGENT_WALLET_ADDRESS=0x... pnpm agent-gate -- --mode live --only inv-001
```

`--simulate` is refused in live mode; simulated failures are for dry-run.

### What a live proceed prints

```
receipt     rcp_Zt3kQ9wXb2LmNpQr (new), https://www.thekyro.co/check/r/rcp_Zt3kQ9wXb2LmNpQr
            verdict allow, limit 1000 USDC advisory, payload hash 9f2c6b0e4d1a7c3f8b5e2d9a1c4f7e0b3d6a9c2e5f8b1d4a7c0e3f6b9d2a5c8e
executor    circle wallet transfer 0xbb30...3252 --amount 1.5 --address 0x1a1a...1a1a --chain ARC-TESTNET --idempotency-key 3f2a9c1e-... --output json
            waiting for the Circle CLI, it answers once the transfer reaches a terminal state (up to 240 s)
tx          0xabab...abab (CONFIRMED), https://testnet.arcscan.app/tx/0xabab...abab
            circle transaction id 7f1e2d3c-..., idempotency key 3f2a9c1e-...
outcome     proceeded
```

The CLI's JSON envelope is read, not its prose. A transfer counts as
`submitted` only when the CLI exits 0 with `data.state` of `CONFIRMED` or
`COMPLETE`, a well-formed `data.txHash` plus a `destinationAddress`,
`amounts` and `blockchain` that match the request. Anything else is one of
two other states:

- `failed`: the CLI said nothing moved. It exited 1 with an error envelope
  whose code is `AUTH_REQUIRED`, `VERSION_BLOCKED` or `INVALID_ARGUMENT`; or
  `INTERNAL` with a terminal onchain reason (`Transaction failed|cancelled|denied`);
  or the binary could not be started at all. Fix the cause and run again; the
  next attempt gets a new idempotency key.
- `unknown`: the CLI answered `TIMEOUT` (it stopped waiting, the transfer may
  still be in flight); or it printed anything the demo cannot read, including
  an error envelope with a different exit code or no message; or it was
  stopped by `CIRCLE_TIMEOUT_MS`; or it exited 0 with an answer that does not
  match the request. The demo does not retry. It prints the reconcile steps
  and exits 4 at the end of the run, also when the run itself dies afterwards.

Each proceed is exactly one spawn. There is no automatic retry in any state.

### Idempotency

Every live proceed gets a UUID v4 idempotency key, written on the audit
`intent` line before the CLI starts and passed as `--idempotency-key`, so
Circle deduplicates a request it may already have. The key is per payment
intent, not per run: when a later run reaches the same invoice, recipient and
amount and the last live attempt ended `unknown` (or wrote an intent and no
result, an interrupted run), the earlier key is reused and the output says
so. After `submitted` or `failed` a fresh key is used. A different amount or
recipient is a different intent with its own key. Dry-run never carries a
key and its output is unchanged.

### Reconcile after an unknown

An unknown means the demo does not know whether USDC moved. Either settle it
with `resume` below, or look by hand:

```bash
circle transaction list --address <AGENT_WALLET_ADDRESS> --chain ARC-TESTNET --operation transfer --tx-type outbound --output json
```

Match `destinationAddress`, `amounts[0]` and a `createDate` after the time on
the intent line, then confirm on
`https://testnet.arcscan.app/address/<AGENT_WALLET_ADDRESS>`. The demo prints
this command, the values to match and the explorer link under every unknown.
A repeat of the same payment is held by the duplicate guard for ten minutes
after the intent (the intent alone counts, so an interrupted run holds too).
After that a run reuses the idempotency key rather than inventing one, and
its reconcile hint keeps the time of the intent that first sent the key,
because Circle answers a reused key with the original transaction.

### resume

`resume` does that lookup for you. It reads the audit log, finds every live
attempt with no terminal answer, runs the listing above once and records
what each one turned out to be.

```bash
pnpm agent-gate -- resume
```

It needs `AGENT_WALLET_ADDRESS` and takes the same live lock as a live run,
because it reads the log and then appends to it. It transfers nothing, it
retries nothing and it never edits a line that is already there.

An attempt is unresolved when a live `proceed` intent carrying an
idempotency key has no `submitted` or `failed` result after it and no
resolution. A result of `unknown` leaves it unresolved, which is the whole
point. Dry-run entries are ignored.

Matching is the weak part and the code treats it that way. **The provider
response carries no idempotency key**: a transaction object has `id`,
`state`, `blockchain`, `txHash`, `sourceAddress`, `destinationAddress`,
`amounts`, `operation`, `transactionType`, `createDate`, `updateDate` and
`firstConfirmDate`, and nothing that echoes the key the transfer was sent
with. So a candidate has to agree on the paying wallet, the recipient, the
amount, the chain, an outbound transfer, and a `createDate` at or after the
moment the intent line was written.

From there only a single terminal candidate settles anything:

- exactly one candidate in `CONFIRMED` or `COMPLETE`: **confirmed**, the
  payment went through and must not be sent again
- exactly one candidate in `FAILED`, `CANCELLED` or `DENIED`: **failed**,
  nothing moved and the invoice can be proposed again
- anything still moving (`INITIATED`, `QUEUED`, `SENT`, `CLEARED`, `STUCK`),
  a state the demo does not recognise, an empty listing, an unreadable
  answer, or **two candidates that look alike**: still **unknown**

Two lookalike candidates stay unknown on purpose. Without a key in the
response there is no way to tell a second payment from the first one, and
deciding wrongly is the expensive direction. An empty listing resolves
nothing either, because a very recent transfer may simply not be there yet.

Each attempt gets one `resolution` line, written after the interpretation,
never before it. `resume` exits 4 while anything is still unresolved and 0
when nothing is left. Running it again after everything is settled reads the
log, finds nothing open, spawns no process and writes no line.

### Caps

`MAX_USDC_PER_TRANSFER` (default 5) and `MAX_USDC_PER_RUN` (default 10) apply
in both modes and are enforced by the policy before the executor. Circle
spending policies are mainnet only, so on testnet these caps are the only
limits between the planner and the wallet. Keep them small on testnet too.
Mainnet has smaller defaults and a daily cap, see [Mainnet](#mainnet).

## Mainnet

`--network mainnet` (or `AGENT_GATE_NETWORK=mainnet`) runs the gate on Arc
Mainnet: Circle chain `ARC`, chain id 5042, USDC as the native gas token,
explorer `https://explorer.arc.io`. Testnet stays the default. Nothing else
about the read, the policy, receipts, the payee guard or the audit changes;
what changes is the chain on the command and the guards around it.

```bash
pnpm agent-gate -- --network mainnet                       # dry-run, pays nothing
pnpm agent-gate -- --network mainnet --simulate timeout    # fail closed, no network call
```

Guards that only apply on mainnet:

- **Typed confirmation.** `--mode live` on mainnet also needs
  `--confirm-mainnet` on the command line. It is a flag only: the environment
  and `.env` cannot set it, so `AGENT_GATE_NETWORK=mainnet` left in a `.env`
  file never turns a live run into a mainnet payment. Without it the run
  exits 1 before the first read.
- **Chain match.** The run pays on exactly one chain. A task file whose
  `chain` is not `ARC`, or that names no chain, is refused at the pre-screen
  with `CHAIN_NOT_ALLOWED` on mainnet, and an `ARC` file is refused on
  testnet. The executor puts no chain on a command line other than
  `ARC-TESTNET` or `ARC`, and a success counts only when the CLI reports the
  run's chain.
- **Your own recipient.** [`tasks/invoices.mainnet.example.json`](./tasks/invoices.mainnet.example.json)
  is the dry-run default on mainnet. Its recipient is not yours, so a live
  mainnet run refuses that file: copy it, put a wallet you control in `to`
  and pass the copy with `--tasks`.
- **Smaller caps.** Unset, `MAX_USDC_PER_TRANSFER` is 1 and
  `MAX_USDC_PER_RUN` is 2 on mainnet. Setting them raises or lowers them on
  purpose.
- **Daily cap.** `MAX_USDC_PER_DAY` (default 5 on mainnet, off on testnet)
  limits live USDC across all payees in a rolling 24 hours. It is read from
  the audit log before the run, counted the way the payee guard counts (each
  idempotency key once, failed attempts dropped, unknown ones kept) and
  shrinks this run's budget to what is left. When nothing is left the run
  exits 1 before the first read.
- **Separate audit log.** The default log is `agent-gate.mainnet.audit.log`,
  so testnet history never counts toward mainnet guards and `resume` never
  chases a testnet attempt on the mainnet listing. Keep the two apart if you
  set `AGENT_GATE_AUDIT_LOG` yourself.

Receipts are on in live mode on mainnet as on testnet.

### Mainnet requirements

- A Circle CLI **mainnet** agent session: `circle wallet login <email> --type agent`
  (no `--testnet`). Testnet and mainnet sessions are separate.
- A mainnet agent wallet: `circle wallet list --chain ARC --type agent`, or
  `circle wallet create --type agent` if none is listed. Agent wallets cannot
  be deleted and an account holds at most five.
- USDC on Arc Mainnet in that wallet, enough for the payment plus gas (gas is
  paid in USDC). `circle wallet fund --address <addr> --chain ARC --amount <n> --method crypto|fiat`
  or a transfer from another wallet.
- A Circle spending policy on the wallet as a second layer. Circle enforces it
  on mainnet whatever the agent does, for example
  `circle wallet limit set --address <addr> --chain ARC --per-tx 1 --daily 5`
  (it asks for an emailed code; `circle wallet limit --address <addr>` shows
  the current rules).

### First mainnet transfer

```bash
circle wallet balance --address <AGENT_WALLET_ADDRESS> --chain ARC --output json
cp tasks/invoices.mainnet.example.json tasks/first-mainnet.json   # then put your own recipient in "to"
pnpm agent-gate -- --network mainnet --tasks tasks/first-mainnet.json              # dry-run first
AGENT_WALLET_ADDRESS=0x... pnpm agent-gate -- --network mainnet --mode live --confirm-mainnet --tasks tasks/first-mainnet.json
```

After an unknown, settle it on the same network:
`AGENT_WALLET_ADDRESS=0x... pnpm agent-gate -- resume --network mainnet`.

## What the policy does

The verdict is Kyro's. The action is the operator's. They are never the same
word on purpose.

Refused before any read, so never sent to Kyro:

- the task file names a chain other than the run's (`ARC-TESTNET`, or `ARC`
  with `--network mainnet`)
- the recipient is not a 0x-prefixed 40-hex address
- the recipient is the agent wallet itself
- the recipient is not on the task list (for planners that pick recipients)
- the amount is not a finite number above zero with at most six decimals

Refused after the read:

- Kyro gave no usable answer: timeout, rate limit, server error, network
  failure or a malformed payload. The gate fails closed, it never guesses.
- the verdict is block

Held (a human may approve a capped amount with `--interactive`):

- the verdict is caution
- the answer is a baseline, `freshness.cacheStatus` other than `cached`,
  so there is no committed evidence behind it
- the amount is above Kyro's advisory limit
- with the payee guard on (the default), what this payee already received in
  the guard window plus this amount is above Kyro's advisory limit, see
  [Payee guard](#payee-guard)
- the amount is above `MAX_USDC_PER_TRANSFER` (default 5)
- the amount would take the run past `MAX_USDC_PER_RUN` (default 10)
- an identical payment (same recipient, same amount) went through the gate
  inside the last ten minutes, in this run or as a live intent or result in the
  audit log

Refuse beats hold beats proceed. Every triggered condition is printed, not
only the winning one. The capped alternative offered on a hold is the smallest
of the requested amount, the advisory limit, the per-transfer cap, what is
left of the run budget and, with the payee guard on, what is left of the
advisory limit for that payee in the window.

The operator caps live in the agent because Circle spending policies are
mainnet only.

## Payee guard

Kyro's advisory limit says how much to send one counterparty. Without the
guard the gate checks it against each payment alone, so an agent can stay
under it by splitting one large payment into many small ones. Circle agent
wallet spending policies (mainnet only) can cap each transfer and the total
per day, week or month, and keep fixed recipient allow and block lists, but
they set no amount per payee from evidence. The guard does that in the
agent, before the executor.

It adds up what each payee already received inside a rolling window (24 hours
by default) and applies the advisory limit to that total:

- live payments come from the audit log: every live proceed intent, counted
  once per idempotency key, dropped only when a result or a `resume` says it
  failed; an attempt that ended `unknown` still counts, because it may have
  paid
- in dry-run, the proceeds earlier in the same run count too, so the split is
  visible without paying anything
- a payment that takes the payee past the limit is held with
  `OVER_PAYEE_WINDOW_LIMIT`; the capped alternative is what is left of the
  limit for that payee, and none is offered once it is used up
- a first payment above the limit keeps the `OVER_ADVISORY_LIMIT` hold it
  always had

`--payee-window <hours>` or `AGENT_GATE_PAYEE_WINDOW_HOURS` sets the window
(0 turns the guard off, at most 720). With the guard off the policy decides
exactly as it did before the guard existed.

`--auto-cap` or `AGENT_GATE_AUTO_CAP=1` pays a hold at its capped amount
without a human, but only when every condition behind the hold is a limit:
`OVER_ADVISORY_LIMIT`, `OVER_PAYEE_WINDOW_LIMIT`, `OVER_TRANSFER_CAP` or
`RUN_BUDGET_EXCEEDED`. A caution verdict, a baseline answer, a duplicate, an
already confirmed payment or a receipt problem always waits. Auto-cap is off
by default; the rest of the request is not paid and is not retried.

Watch it in dry-run with a task file that sends the same payee several small
payments of different amounts, for example 0.6, 0.7, 0.8 and 0.9 USDC to a
payee whose advisory limit is 2: the first two proceed and the last two are
held with 0.7 USDC offered as the capped amount. Identical amounts within 10
minutes were already held as `DUPLICATE_RECENT`; the guard catches the split
that varies the amount.

### Console reporting

`AGENT_GATE_REPORT=1` with `KYRO_API_KEY` set to a key from the Kyro Console
sends every outcome of a run to the Console Guard page once the run has
ended: allowed, capped, held or refused, with the amounts, the verdict, the
advisory limit, what the payee already received in the window and the
conditions. Each outcome is one keyed request with a 5 second timeout. A
report that fails is counted on the `console` line and never changes a
decision or a payment. Reporting is off by default, refused with
`--simulate` and the key is never printed. When the ERC-8004 agent check is
on, each outcome also carries what it read: the network, the agent id, how
the payee is linked to that agent, the agents the payee owns and the review
summary. Error text is never sent. The Console shows these rows as the
agent's own report; they do not feed Kyro scores or decisions.

## ERC-8004 agent check

Optional and off by default. `--erc8004 testnet` or `--erc8004 mainnet` (or
`AGENT_GATE_ERC8004`) reads the ERC-8004 identity and reputation registries
on Arc for each payee that got a usable Kyro answer. It is read only: plain
`eth_call` requests, no keys, no signing and no transactions. The network
named here is only where the registries are read; payments go on the chain
`--network` picks, so a mainnet run usually wants `--erc8004 mainnet` too.

| Network | Chain id | Identity registry | Reputation registry |
| --- | --- | --- | --- |
| Arc Testnet | 5042002 | `0x8004A818BFB912233c491871b3d84c89A494BD9e` | `0x8004B663056A597Dffe9eCcC1965A193B7388713` |
| Arc Mainnet | 5042 | `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` | `0x8004BAa17C55a88189AE136b182e5fdA19dE9b63` |

The addresses and chain ids are the ones the Arc docs list. Before the first
read of a run the gate checks them onchain once: the RPC must report the
expected chain id, the identity registry address must hold code and the
reputation registry must point at it. If that fails nothing the registry
says is used for the rest of the run.

An invoice can name the agent it pays with an `agentId` (a whole number, as
a JSON number or string):

```json
{ "id": "inv-004", "to": "0x...", "amountUsdc": 2, "agentId": 42 }
```

- the payee is the agent's payment wallet (`getAgentWallet`) or its owner
  (`ownerOf`): nothing is added
- the payee is neither: held with `AGENT_PAYEE_MISMATCH`
- the agent id is not registered: held with `AGENT_NOT_REGISTERED`
- the registry cannot be read or failed the startup check: held with
  `AGENT_REGISTRY_UNAVAILABLE`

These are holds, so a human can still approve the capped amount with
`--interactive`, and auto-cap never pays them. A Kyro block stays a refuse.

Without an `agentId` the gate only prints how many registered agents the
payee owns (`balanceOf`) and never holds for it.

`ERC8004_REVIEWERS` takes a comma separated list of reviewer addresses you
trust (at most 50). With it the gate prints the agent's review count and
summary value from those reviewers only (`getSummary` with empty tags).
Without it reviews are not read, because a summary over every reviewer can
be filled by anyone. The ERC-8004 spec does not say whether the summary value
is an average or a sum, so it is printed as the registry returns it and
never changes a decision.

`ERC8004_RPC_URL` points the reads at another https RPC; the default is the
Arc RPC for the chosen network (`https://rpc.testnet.arc.io` or
`https://rpc.mainnet.arc.io`). What was read goes on the intent line as
`agentCheck`.

## Decision receipts

A receipt is Kyro's immutable record of one decision state: verdict,
advisory limit, reasons, evidence, freshness and model version, hashed and
published at a URL anyone can open without an account. With receipts on,
the gate mints one for every proceed after the policy (and, on a hold, the
human) has settled the action and before the audit line and the executor.
The receipt is for the recipient wallet and the payment use case, created
anonymously through `@kyrodev/sdk`, the same client and throttle as the
read. The output prints the receipt id, whether it is new or deduped (Kyro
returns the same receipt when an identical decision state was already
minted that day) and the share URL. The intent line in the audit log records
`receiptId`, `receiptPayloadHash`, `receiptDeduped` and `receiptUrl`.

Two things can go wrong and both keep the money where it is:

- The receipt disagrees with the read the policy acted on: a different
  verdict or an advisory limit below the amount about to be paid, which can
  happen when Kyro's evidence changed between the read and the mint. The
  proceed becomes a hold with `RECEIPT_MISMATCH`. The hold is not offered to
  a human in that run; run again for a fresh read.
- The receipt could not be minted: timeout, rate limit, server error, network
  failure, an answer for another wallet or a malformed payload. The proceed
  becomes a refuse with `RECEIPT_UNAVAILABLE`. No receipt, no payment.

In both cases the intent line carries the receipt's fields when one exists
and `null` otherwise, the action it records is the hold or the refuse, and
no idempotency key is assigned, so nothing is spawned and nothing counts as
an earlier payment for the duplicate guard.

Receipts are on by default in live mode and off by default in dry-run, where
nothing is paid and a run is meant to cost nothing but reads. `--receipts on`
or `--receipts off` sets it either way, as does `AGENT_GATE_RECEIPTS`; the
flag wins. Each receipt spends one anonymous rate unit plus a slot in the
receipt creation budget documented in the public spec. A deduped receipt is
still one creation request. With `--simulate` every read fails, so no proceed
is reached and nothing is minted, whatever the setting.

## Audit log

Every proposal appends an `intent` line to `agent-gate.audit.log` (JSONL,
gitignored) once its action is final: the request, the verdict and advisory
limit, freshness, the decision model version, the action, every condition,
whether a human approved, for a live proceed the idempotency key and, when
a receipt was minted, its id, payload hash, deduped flag and share URL
(`null` otherwise), and for the payee guard what the payee had already
received in the window (`payeeWindowPaidUsdc`, `payeeWindowHours`, `null`
when the guard is off), whether the guard auto-capped the amount
(`autoCapped`) and, with the ERC-8004 check on, what it read (`agentCheck`,
absent when the check is off). Every executor call appends a `result` line with the
argv and, in live mode, the state (`submitted`, `failed` or `unknown`), the
transaction hash, the Circle transaction id, the error code and the key.
Dry-run results never count as payments for the duplicate guard, because
nothing moved. Live intents and results all do, including `failed` and
`unknown`, because the guard would rather hold once too often than pay twice.

`resume` appends a third line type, `resolution`, carrying the idempotency
key of the attempt it settles, the outcome (`confirmed`, `failed` or
`unknown`), the provider transaction id and hash when there are any, where
the answer came from and why. It is a new line, not an edit: the intent and
result lines it settles stay exactly as they were, so the log stays
append-only and the history of the uncertainty is kept. A resolution is
never counted as a payment by the duplicate guard and never becomes the
prior attempt whose key a later run reuses.

## Exit codes

- `0`: the run completed, whatever the mix of proceed, hold and refuse; or
  `resume` left nothing unresolved
- `1`: configuration, task file or lock problem, printed to stderr; or, in
  live mode, at least one transfer the Circle CLI rejected with nothing moved
- `4`: at least one live transfer ended in an unknown state and needs the
  reconcile steps above (wins over 1, kept even if the run dies before its
  summary; not reachable in dry-run); or `resume` could not settle every
  attempt it found

## Layout

```
src/main.ts              entry: flags, env, wiring, exit codes
src/config.ts            flags, environment, .env loader
src/network.ts           testnet and mainnet: chain, explorer, default caps, audit log, daily cap
src/planners/scripted.ts task file loader and validation
src/kyro.ts              decision read and receipt creation through @kyrodev/sdk, throttle, failure mapping, simulations
src/policy.ts            pre-screen, decision, capped alternative (pure)
src/circle.ts            Circle CLI argv builder, the dry-run executor, the live executor and its output reader
src/audit.ts             JSONL audit log, the duplicate-guard and payee-guard readers and unresolved-attempt discovery
src/reconcile.ts         reads one transaction listing into confirmed, failed or unknown (pure)
src/resume.ts            the resume command: discover, list once, record a resolution per attempt
src/gate.ts              the loop that ties them together
src/render.ts            terminal output
src/report.ts            optional Console reporting of each outcome, after the run (off by default)
src/erc8004.ts           optional ERC-8004 agent check: read-only registry calls over JSON-RPC (off by default)
tests/                   node:test, run with pnpm test here or pnpm run verify at the root
tests/fixtures/          recorded Circle CLI answers, redacted
```

## Tests

```bash
pnpm --filter @kyro-devkit/agent-gate test
```

The suite is offline: a queue-based fake fetch stands in for the API, the
CLI tests spawn the real entry point with `--simulate` or stop it at the
pre-screen and the audit log goes to a temporary directory. The live
executor is tested against fixtures of the Circle CLI 1.0.0 JSON output
(success envelope, error envelope, timeout, non-JSON) and against a stand-in
shell script that records its argv and answers like the CLI, including one
that overruns `CIRCLE_TIMEOUT_MS`. The Windows path runs on every OS through
a recording spawn: the cmd.exe line for a `.cmd` shim, the direct spawn for
everything else, the refused characters and the `EINVAL` hint, without
starting a process. The ERC-8004 check runs against a fake Arc RPC that
answers the registry calls from a state object. No test reaches Circle or
Arc.
