# Attack Simulations

Tries to break a coordinator on purpose: skipping sign-in, claiming the same job
twice, changing sealed jobs, replaying old challenges, getting past limits and
racing the ledger. PASS means the defense held. FAIL is a real break.

## Usage

```sh
# all scenarios against an in-process coordinator + mock host
npm run redteam

# JSON report
npm run redteam -- --json /tmp/redteam.json --seed 1
```

`REDTEAM_MODEL_URL` / `REDTEAM_MODEL_KEY` enable the optional LLM mutation
layer. Without them the runner is deterministic (seeded RNG, no
network beyond the local coordinator).
