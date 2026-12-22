# Protocol Checks

Tests for the NeuronPool host protocol, version 1.

Use it to check that your own host program or coordinator speaks the
[protocol](../shared/PROTOCOL.md) correctly.

## What it checks

Every request goes through a small `Fetcher` abstraction, so the same checks run
in-process (Vitest, against the reference coordinator) and against a live
`wrangler dev` (CLI).

- **Registration** — `/health`, `/v1/host/register`, `/v1/host/heartbeat`,
  `/v1/hosts` shapes; host comes back online after a heartbeat.
- **Job lifecycle** — `/v1/host/lease` (incl. `job:null` on an empty queue) and
  `/v1/host/jobs/:id/{start,push,complete,fail}`, including the error contract
  for unknown jobs.
- **Timing** — heartbeat cadence, offline threshold, and lease duration asserted
  against the constants in `@neuronpool/shared`; a leased job's `lease_expires_at`
  is checked to land ~`LEASE_MS` in the future.

The full job lifecycle (lease → start → push → complete → fail with a real job)
runs only when an API key from the same account is supplied. It needs no credits, because the questions go to that account's own computer; otherwise those checks report
`SKIP` and only the unknown-job error contract is exercised.

## Usage

```sh
# host-only checks (register/heartbeat/lease-empty/timing/error-contract)
npx tsx packages/conformance/src/cli.ts --api http://127.0.0.1:8787 --token ht-neuronpool-…

# full suite including the job lifecycle
npx tsx packages/conformance/src/cli.ts --api http://127.0.0.1:8787 \
  --token ht-neuronpool-… --api-key sk-neuronpool-…
```

Flags: `--api`, `--token`, `--api-key`, `--os`, `--runner`, `--models`, `--suite`, `--route`. The CLI
prints a PASS/FAIL/SKIP table and exits non-zero if any check fails (skips do
not fail). Prompt/response content is never logged.
