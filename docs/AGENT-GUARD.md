# Agent guard

The agent guard stops an agent from splitting one large USDC payment into
many small ones to stay under Kyro's advisory limit.

Kyro's decision read gives an advisory limit for each counterparty. The guard
applies that limit to everything the agent sent one payee inside a rolling
window, not to each payment alone. Every payment is then allowed, capped,
held or refused before the executor runs. Kyro never moves funds; the
agent's own policy decides.

## What it checks

- What each payee already received in the window (24 hours by default),
  read from the agent's audit log. An attempt that may have paid still
  counts.
- A payment that takes the payee past the advisory limit is held with
  `OVER_PAYEE_WINDOW_LIMIT`. The capped amount is what is left of the limit
  for that payee.
- Everything the gate already checked still applies: the verdict, caps per
  transfer and per run, duplicates and decision receipts.

## Run it

From the repository root, after `pnpm install` and `pnpm run build`:

```bash
pnpm agent-gate                                # dry-run, guard on with a 24 hour window
pnpm agent-gate -- --payee-window 72           # a 72 hour window
pnpm agent-gate -- --payee-window 0            # guard off
pnpm agent-gate -- --auto-cap                  # pay limit-only holds at the capped amount
pnpm agent-gate -- --erc8004 testnet           # also read the ERC-8004 agent registries
```

The same settings work as environment variables:
`AGENT_GATE_PAYEE_WINDOW_HOURS` and `AGENT_GATE_AUTO_CAP`.

## Auto-cap

Off by default. With `--auto-cap` a hold caused only by limits proceeds at
the capped amount without a human, and the rest of the request is not paid.
A caution verdict, a baseline answer, a duplicate or a receipt problem
always waits.

## ERC-8004 agent check

Off by default. `--erc8004 testnet` or `--erc8004 mainnet` reads the ERC-8004
agent registries on Arc, read only with no keys. An invoice that names an
`agentId` is held when the payee is not that agent's wallet or owner, the
agent is not registered or the registry cannot be read. Reviews are only
read from reviewers you list in `ERC8004_REVIEWERS` and never change a
decision. Details are in the
[agent gate README](../demos/agent-gate/README.md#erc-8004-agent-check).

## See it in the Console

Set `AGENT_GATE_REPORT=1` and `KYRO_API_KEY` to a key from the Kyro Console.
After each run the gate sends every outcome to the Console Guard page, with
its amounts and reason. Reporting is off by default, never changes a
decision or a payment, and the key is never printed. With the ERC-8004 check
on, each row also shows the agent and how the payee is linked to it. The
Console shows these rows as the agent's own report.

## Where it runs

The gate pays on Arc Testnet today. Circle agent wallet spending policies
(mainnet only) cap each transfer and the total per day, week or month, and
keep fixed recipient lists. The guard adds a limit per payee that comes from
Kyro's evidence. Details are in the
[agent gate README](../demos/agent-gate/README.md#payee-guard).
