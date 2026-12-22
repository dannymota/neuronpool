# NeuronPool Host Protocol

This document specifies **protocol v1**, the wire contract between a NeuronPool
coordinator and a host agent. It is written from the live coordinator handlers
(`apps/coordinator/src/routes/hosts.ts`, `apps/coordinator/src/routes/jobs.ts`,
`apps/coordinator/src/routes/gateway.ts`, `apps/coordinator/src/routes/public.ts`) and the shared
constants in [`packages/shared/src/index.ts`](src/index.ts).

The host agent **pulls** work: it registers, heartbeats, then leases queued jobs
(nothing connects to the host). Buyers use a separate OpenAI-compatible surface
(`/v1/chat/completions`) that feeds the same job queue.

- **Protocol version:** `1` (`PROTOCOL_VERSION`).
- **Base URL:** the coordinator origin, e.g. `https://neuronpool.org`.
- **Content type:** `application/json`, except streamed answers (`text/event-stream`), file uploads (`multipart/form-data`) and media files.
- **License:** MIT.

## Versioning & negotiation

The coordinator advertises a single **major** protocol version, `PROTOCOL_VERSION = 1`.

- A host **may** send an `X-NeuronPool-Protocol` request header on any
  `/v1/host/*` call declaring the major version it speaks.
- If the header is **absent or empty**, the coordinator assumes the current
  version and serves the request normally.
- If the header declares a **different major version** (or an unparseable
  value), the coordinator answers `426 Upgrade Required` with
  `{ "error": "upgrade_required", "protocol_version": 1, "message": … }`.
- Every `/v1/host/*` response echoes the coordinator's version in the
  `X-NeuronPool-Protocol` response header.

A breaking change bumps `PROTOCOL_VERSION`; additive fields do not.

```
X-NeuronPool-Protocol: 1     →  200 (served)
(no header)                  →  200 (served, defaults to 1)
X-NeuronPool-Protocol: 2     →  426 upgrade_required
```

## Coordinator identity

Every host-facing response carries a `coordinator_id` field so a host (and, later,
a federated coordinator) can tell which coordinator answered. In this deployment
`coordinator_id` is `neuronpool` (derived from `SERVICE_ID` via the `COORDINATOR_ID`
constant). This is federation-ready: the field is stable and appears on
register, heartbeat, lease, `/v1/hosts`, and every job-lifecycle response.

### Discovery — `GET /.well-known/neuronpool.json`

Unauthenticated. Lets an agent discover a coordinator's protocol version,
identity, and endpoints before it holds a token.

```json
{
  "protocol_version": 1,
  "coordinator_id": "neuronpool",
  "name": "NeuronPool",
  "url": "https://neuronpool.org",
  "pubkey": "base64-ed25519",
  "pubkey_alg": "ed25519",
  "endpoints": {
    "register": "/v1/host/register",
    "heartbeat": "/v1/host/heartbeat",
    "challenge": "/v1/host/challenge",
    "rotate_keys": "/v1/host/keys/rotate",
    "lease": "/v1/host/lease",
    "job_start": "/v1/host/jobs/:id/start",
    "job_push": "/v1/host/jobs/:id/push",
    "job_complete": "/v1/host/jobs/:id/complete",
    "job_fail": "/v1/host/jobs/:id/fail",
    "models": "/v1/models",
    "chat_completions": "/v1/chat/completions",
    "completions": "/v1/completions",
    "messages": "/v1/messages",
    "responses": "/v1/responses",
    "embeddings": "/v1/embeddings",
    "image_generations": "/v1/images/generations",
    "audio_transcriptions": "/v1/audio/transcriptions",
    "docs": "/docs"
  }
}
```

## Authentication

- **Host token** — `Authorization: Bearer ht-neuronpool-…` (legacy
  `ht-sharepool-…` still accepted). Issued from the dashboard or
  `POST /v1/host-tokens`. Required for every `/v1/host/*` call. The coordinator
  stores only the SHA-256 hash of the token.
- **Buyer API key** — `Authorization: Bearer sk-neuronpool-…` (legacy
  `sk-sharepool-…`). Required for `/v1/chat/completions`, `/v1/completions`,
  `/v1/messages`, `/v1/responses`, `/v1/embeddings`, `/v1/images/generations`,
  `/v1/audio/transcriptions`, `/v1/audio/speech` and `/v1/videos`. `/v1/messages` also accepts `x-api-key`.

Tokens and keys are never logged. Prompt and response content is never logged.

## Timing constants

| Constant | Value | Meaning |
| --- | --- | --- |
| `HEARTBEAT_INTERVAL_MS` | 15 s | Host heartbeat cadence. |
| `OFFLINE_AFTER_MS` | 150 s | A host with no heartbeat within this window is offline and is not leased jobs. |
| `LEASE_MS` | 120 s | Lease duration. Every heartbeat, lease poll, and `start` renews the host's in-flight leases, so a long generation on a live host is never requeued. A lease that lapses (host stopped heartbeating) is requeued if the job is younger than `JOB_WAIT_MS`, otherwise failed and refunded. |
| `JOB_WAIT_MS` | 180 s | How long a non-streaming buyer request waits for a result before timing out (504 `job_timeout`). For streams it is an **idle** timeout: it resets on every token. A job nobody is waiting for any more is failed and its hold refunded. |
| `SSE_KEEPALIVE_MS` | 10 s | Streaming buyers receive an SSE comment (`: ping`) on this cadence while waiting. |
| `FIRST_TOKEN_DEADLINE_MS` | 10 s | If the assigned host has not produced a first token (or claimed) in this window, the coordinator re-assigns + re-seals once to the next scored-eligible host. |
| `HOST_KEY_ROTATION_GRACE_MS` | 24 h | Previous Ed25519 `sign_pubkey` may still answer challenges after `POST /v1/host/keys/rotate`. |

> Challenge-response (every 5 min) is live (see `POST /v1/host/challenge`). Sealed
> job payloads are live for hosts that publish a `seal_pubkey`; see
> [Sealed job payloads](#sealed-job-payloads).

## Host plane

### `POST /v1/host/register`

Register (or re-register / upsert) a host. Pass `host_id` to update an existing host.

Request:

```json
{
  "host_id": "optional-existing-id",
  "os": "linux",
  "hostname": "gpu1",
  "runner": "llamacpp",
  "models": ["gpt-oss-20b"],
  "hardware": { "arch": "x64", "cpu": "…", "ram_gb": 32, "gpus": [ … ] }
}
```

- `os` ∈ `linux | macos | windows` (defaults to `linux`).
- `runner` ∈ `llamacpp | mlx` at the coordinator (D1 CHECK). Any other value → `400 invalid_runtime`. The agent also runs `vllm`, `ollama`, `image`, and `stt`; those processes register as `llamacpp` and advertise catalog model ids.
- `models` — catalog ids this host advertises (exact-match routing).
- `hardware` — optional; `hardware.arch` is echoed back as `arch`.

Response `200`:

```json
{
  "coordinator_id": "neuronpool",
  "host": { "id": "…", "os": "linux", "hostname": "gpu1", "runner": "llamacpp", "arch": "x64" }
}
```

### `POST /v1/host/heartbeat`

Keep the host online and optionally refresh advertised models.

Request: `{ "host_id": "…", "models": ["gpt-oss-20b"] }` (`models` optional).

Response `200`:

```json
{
  "coordinator_id": "neuronpool",
  "ok": true,
  "online": true,
  "last_heartbeat_at": 1710000000000,
  "challenge": { "id": "chal_…", "nonce": "…" }
}
```

`challenge` is present only when a new challenge is due — the last one is older
than the 5-minute cadence (`CHALLENGE_INTERVAL_MS`), or the host has never been
challenged; otherwise it is `null`. If a prior challenge went unanswered past the
window, the host is demoted to trust `none` on this beat.

`404 unknown_host` if the host id is unknown or owned by another account.

#### Models chosen on the site

A host that registers with `"library": true` runs whatever models its owner picks
on the site. Heartbeats and lease polls then carry `library_rev`, the last list it
applied, and `library`, the state of each model:
`{ "id": "qwen/qwen3.5-2b", "state": "downloading", "done": 1048576, "error": null }`.
When the list has changed, the answer carries the whole new one:

```json
{
  "library": {
    "rev": 7,
    "training": null,
    "models": [
      {
        "id": "qwen/qwen3.5-2b",
        "alias": null,
        "kind": "chat",
        "attempt": 1,
        "files": [{ "part": "model", "name": "Qwen3.5-2B-Q8_0.gguf", "size": 2012012608, "sha256": "…", "urls": ["https://…"] }]
      }
    ]
  }
}
```

The host downloads each file, checks its SHA-256, starts it, and advertises the id
once it answers. `training` names a shared training the host should join (see
[Shared training](#shared-training)).

### `POST /v1/host/challenge`

Answer the most recent challenge. The host signs
`nonce || build_hash || posture` with its Ed25519 identity key (registered at
login) and reports its OS posture. `posture` bits are `true`/`false`/`null`
(unknown): `sip` (macOS), `secure_boot` (Linux/Windows UEFI), `lockdown` (Linux
kernel lockdown), `debugger_blocked` (kernel debug / ptrace).

Request:

```json
{
  "host_id": "…",
  "challenge_id": "chal_…",
  "build_hash": "…",
  "posture": { "sip": true, "secure_boot": true, "lockdown": null, "debugger_blocked": null },
  "signature": "base64-ed25519"
}
```

Response `200`:

```json
{ "coordinator_id": "neuronpool", "ok": true, "trust_level": "software" }
```

The coordinator verifies the signature and freshness, re-checks the build hash is
still blessed, and applies the posture policy for the tier (public-eligible
`software` rejects `secure_boot=false`). A valid, fresh answer keeps/grants
`software`; a stale answer, bad signature, unblessed build, or disallowed posture
demotes the host to `none` (`ok: false, trust_level: "none"`).

`404 unknown_host` / `unknown_challenge` for an unknown host or challenge;
`409 already_answered` if the challenge was already answered.

After `POST /v1/host/keys/rotate`, challenge signatures verify against the
current `sign_pubkey` **or** `prev_sign_pubkey` while `now <
prev_key_valid_until` (24 h). Sealing always uses the new `seal_pubkey`.

### `POST /v1/host/keys/rotate`

Rotate the host's Ed25519 / X25519 identity (`neuronpool keys rotate`). The
body carries the **new** public halves; `handover_sig` is Ed25519 over
`neuronpool-host-key-rotate` then host id, new sign pubkey, and new seal
pubkey on separate lines (`hostKeyRotateMessage`) verified against the
**current** `sign_pubkey`. On success the previous pair is kept for 24 h
(`HOST_KEY_ROTATION_GRACE_MS`) so in-flight challenges still verify.
`POST /v1/hosts/:id/revoke` nulls both generations at once.

Request:

```json
{
  "host_id": "…",
  "sign_pubkey": "base64-ed25519",
  "seal_pubkey": "base64-x25519",
  "handover_sig": "base64-ed25519"
}
```

Response `200`:

```json
{
  "coordinator_id": "neuronpool",
  "ok": true,
  "host": {
    "id": "…",
    "sign_pubkey": "…",
    "seal_pubkey": "…",
    "prev_key_valid_until": 1710086400000
  }
}
```

`401 unauthorized` without a host token; `403 host_revoked`; `404
unknown_host`; `400 missing_fields` / `missing_keys` / `bad_signature`.

### `POST /v1/host/lease`

Lease the next queued job the host is eligible for. Also refreshes the heartbeat.
A host holds at most `slots` jobs at once, the number it sent when it registered.

Request: `{ "host_id": "…" }`.

Empty queue → `200`:

```json
{ "coordinator_id": "neuronpool", "job": null }
```

Job leased → `200`:

```json
{
  "coordinator_id": "neuronpool",
  "job": {
    "id": "job_…",
    "model": "gpt-oss-20b",
    "attempt": 1,
    "stream": false,
    "request": { "model": "gpt-oss-20b", "messages": [ … ], "max_tokens": 4096 },
    "lease_expires_at": 1710000120000
  }
}
```

`lease_expires_at` is roughly `now + LEASE_MS` (120 s). `request` is an
OpenAI-shaped chat request with a capped `max_tokens`.

### Job lifecycle

All four calls authenticate with the host token, require the job to be leased by
the calling host, and return `{ "coordinator_id": "neuronpool", "ok": true }` on
success.

- Send the headers `X-NeuronPool-Host-Id: <host id>` and
  `X-NeuronPool-Attempt: <attempt>` on every `/v1/host/jobs/*` call. `attempt`
  comes with the leased job and grows each time the job is leased. An account
  can have several hosts and a job moves between them, sometimes back to the
  same host: a call from a host or an attempt that no longer holds the job gets
  `409 held_elsewhere`, and that attempt must stop. Without the headers the
  coordinator checks the account only.
- **`GET /v1/host/link?host_id=…`** — optional WebSocket that stays open. The
  coordinator sends the text `ring` when there is something to fetch, and the
  host calls `POST /v1/host/lease` at once. The host sends the text `ping` every
  20 s and expects `pong`. While it is open the host may send heartbeats every
  60 s and stop polling. Closing it with code `1000` marks the host offline
  immediately; a dropped link marks it offline after 5 s. Without a link, poll
  `lease` every second.
- **`GET /v1/host/jobs/:id/line`** — optional WebSocket for one job. It replaces
  `start` and `push`. The coordinator's first message is `{ "from": n }`: send
  every piece from number `n` on. A piece is `{ "words": "…" }` or
  `{ "sealed": { "epk": "…", "nonce": "…", "ct": "…" } }`. Send `ping` every 4 s.
  `{ "stop": true }` means nobody is reading, so finish with what you have. If
  the line drops, open it again within 4 s and continue from the new `from`.
  After that another host takes the job and continues the answer: its request
  ends with an `assistant` message holding the words already sent.
- **`POST /v1/host/jobs/:id/start`** — mark the job `running`. Body: `{}`.
- **`POST /v1/host/jobs/:id/push`** — push a streaming token/chunk. A
  `403`/`404`/`409` means the job is gone (the buyer gave up, or it was
  reassigned): stop generating and do not call `fail`.
  Body: `{ "content": "partial text" }`. For a video, add `"progress": n`, the
  percent made so far (1 to 99), and send `"content": ""`.
- **`POST /v1/host/jobs/:id/complete`** — finish the job. The coordinator settles
  the ledger from `usage` and delivers the result to the waiting buyer.
  With a line, add `"pieces": n`, the number of pieces sent, so the last words
  are never overtaken.

  ```json
  {
    "result": { "id": "job_…", "choices": [ { "message": { "role": "assistant", "content": "…" } } ] },
    "usage": { "prompt_tokens": 12, "completion_tokens": 34 },
    "logprobs": [
      { "token": "Hello", "logprob": -0.12, "top": [{ "token": "Hello", "logprob": -0.12 }] }
    ]
  }
  ```

  `logprobs` is the per-token chosen logprob plus top-k (llama.cpp `logprobs`/
  `n_probs`, MLX `logprobs`). Length equals `usage.completion_tokens`. The
  coordinator **seals** the array and stores it in R2 at `logprobs/{job_id}`
  — it is never logged and never written as plaintext in D1. A backend that
  cannot return logprobs still completes the job; the coordinator marks the
  job `unverifiable` and the host ineligible for the public tier (pool/self
  jobs are unaffected). Never a crash.

- **`POST /v1/host/jobs/:id/fail`** — abandon the job; the buyer receives an error
  and is not billed. Body: `{ "error": "reason" }`.

- **`PUT /v1/host/jobs/:id/files/:number`** — store a finished picture, sound or
  video (number 0 to 3, up to 60 MB) before `complete`. The result then says
  `{ "files": [{ "type": "image/png", "size": 481224 }] }`. Files are deleted
  after about an hour.
- **`GET /v1/host/jobs/:id/sound/:sound`** — fetch the recording of a
  transcription job. `sound` is the request's `audio_id`.

Job-endpoint error contract:

| Status | `error` | When |
| --- | --- | --- |
| `401` | `unauthorized` | Missing/invalid host token. |
| `404` | `unknown_job` | Job id not found. |
| `409` | `not_leased` | Job has no host assigned. |
| `403` | `forbidden` | Job leased by a different host/account. |
| `409` | `bad_status` | Job is not `leased`/`running`. |

### `GET /v1/hosts`

List hosts for the caller (host token or dashboard session). Returns
`{ "coordinator_id": "neuronpool", "hosts": [ … ] }` with per-host `online`
computed against `OFFLINE_AFTER_MS`, plus `max_concurrency` (job cap, default 1),
`sell_idle`, `revoked_at`, `trust_level` (default `none`), reputation
(`reputation`, `probation`, `quarantined`), and `created_at`.

## Buyer plane (OpenAI-compatible)

### `GET /v1/models`

Lists catalog models that at least one online host advertises, with per-token
pricing and `providers_online`. Response: `{ "object": "list", "data": [ … ] }`.

### `POST /v1/chat/completions`

Standard OpenAI chat-completions request (`model`, `messages`, optional
`stream`, `max_tokens`). The coordinator authorizes the key, prices against the
catalog, **reserves** credits on the estimate, queues a job, and waits up to
`JOB_WAIT_MS` (180 s) for a host to complete it. Streaming responses are
`text/event-stream` and emit an SSE keep-alive comment (`: ping`) every 10 s
while waiting. If the assigned host misses the 10 s first-token deadline or
fails before any token, the waiting Worker **re-assigns and re-seals** to
the next scored-eligible host on the same buyer stream. A failure after
the first token is an OpenAI-shaped `502`. When no online host holds the model
the coordinator returns **`503` `no_hosts`**. When every host that holds it is
busy past the line it keeps, it returns **`429` `overloaded` with
`Retry-After`**.

Errors carry a sentence in `error.message`, a stable name in `error.code`, and
`error.type` and `error.param`. Read `code`, never `message`: `401 invalid_api_key`,
`400 messages_required`, `404 model_not_found`, `402 insufficient_credits` (with
`checkout_url`), `429 overloaded` (`Retry-After`), `503 no_hosts`. Account and
computer routes answer `{"error": "<code>", "message": "<sentence>"}`.

## Shared training

Several computers train one model together in rounds. Each computer trains on its
own part of the examples, uploads what changed as one chunk, and every computer
applies the same set of chunks, so all of them keep identical weights. The round
rules live in `apps/coordinator/src/training/room.ts`, and `trainer/` in the
computer app holds the maths.

Every call needs the host token and `?computer=<host_id>`. A training the host
does not take part in answers `404 unknown_training`.

- **`GET /v1/host/trainings/:id`** — the plan: method, starting model files with
  SHA-256 sums, examples, seed and settings. `410 already_over` when it has ended.
- **`POST /v1/host/trainings/:id/say`** — say what happened and get the next order.
- **`PUT /v1/host/trainings/:id/files/:file`** — upload up to 95 MB, with its
  SHA-256 in `X-File-Hash`; a mismatch is refused. File ids start with the
  uploader's host id.
- **`POST /v1/host/trainings/:id/files/:file/begin`**,
  **`PUT /v1/host/trainings/:id/files/:file/pieces/:number`** and
  **`POST /v1/host/trainings/:id/files/:file/end`** — the same for larger files.
- **`GET /v1/host/trainings/:id/files/:file`** — download a chunk or a saved copy.

| The host says | Meaning |
| --- | --- |
| `here` | Which round's weights it holds, with a fingerprint of them. |
| `busy` | Still working. Sent at least every 10 s. |
| `chunk` | Its part of the round: weights it started from, text used, score, file. |
| `checked` | Another computer's chunk, scored before and after on that chunk's own text. |
| `saved`, `result` | Uploaded copies of the weights, or the finished model. |
| `failed` | Why it can't go on. |

| The order | What the host does |
| --- | --- |
| `train` | Trains on the given blocks for the given time, then sends a chunk. |
| `check` | Tests another computer's chunk. |
| `apply`, `load`, `keep` | Moves to the next round's weights. |
| `save`, `finish` | Uploads a copy, or writes the finished model. |
| `restart` | Starts again without the named graphics mode. |
| `wait`, `stop` | Waits, or leaves. |

A chunk is signed with the host's signing key over
`neuronpool-chunk|training|host|round|start|weight|blocks|sha256`. It counts only
if it started from the weights most computers agree on, its score is within 2% of
the others, and at least half of the computers that tested it saw an improvement.

## Sealed job payloads

Sealed payloads keep buyer prompts and host responses out of
D1 and the Durable Object: **plaintext exists only transiently at the two trusted
edges** — the coordinator Worker isolate handling the buyer request, and the host
process running inference. Everything persisted or relayed in between is
ciphertext.

**Scheme.** X25519 ECDH → HKDF-SHA256 → XChaCha20-Poly1305 with a **fresh
ephemeral keypair per question and per answer**. The KDF `info`
mixes both public keys (`neuronpool-seal-v1 || epk || recipient_pub`) to bind the
derived key to that sender/recipient pair, and the Poly1305 tag makes any tamper
of the ciphertext or nonce fail closed on open. A sealed blob is a base64
`SealedEnvelope`:

```json
{ "epk": "base64-ephemeral-x25519-pubkey", "nonce": "base64-24-byte", "ct": "base64-ciphertext" }
```

**When it engages.** Sealing is opt-in per host: it happens only when the leased
host published a `seal_pubkey`. A
sealed job is **pre-assigned** to that host (`assigned_host_id`) because sealing
needs a known recipient at queue time. Hosts without a `seal_pubkey`
(legacy / trust `none`) keep the unsealed pull-any path unchanged — nothing
breaks.

**Request (coordinator → host).** For a sealed job the lease `request` is not the
raw chat request but a wrapper: the chat request sealed to the host's
`seal_pubkey`, plus the coordinator's fresh per-job response public key.

```json
{
  "sealed": { "epk": "…", "nonce": "…", "ct": "…" },
  "coordinator_epk": "base64-x25519-pubkey"
}
```

The host opens `sealed` with its X25519 secret key to recover the OpenAI chat
request, then seals every response back to `coordinator_epk`. The coordinator
holds the matching private key **only in the waiting Worker isolate's memory**,
keyed by job id; it is never written to D1, never sent to the Durable Object, and
never logged.

**Streamed chunks (host → coordinator).** `POST /v1/host/jobs/:id/push` carries a
sealed envelope instead of `content`. The plaintext token is the sealed frame's
delta text:

```json
{ "sealed": { "epk": "…", "nonce": "…", "ct": "…" } }
```

**One key per answer.** A host makes one ephemeral keypair for an answer and
uses it for every chunk and the result, so the key exchange runs once. Each
attempt at a question gets its own keypair. Every envelope of the answer has the
same `epk`, and its nonce is 16 zero bytes followed by its place in the answer
as a big-endian 64-bit number: chunks are 0, 1, 2 and so on, and the result
comes after the last chunk. A nonce is never used twice with a key. Someone who
got an answer's key could read that whole answer, and no other. When a chunk
is sent again, the same envelope is sent again.

The coordinator takes numbered chunks only in order, starting at 0. It leaves out
a chunk that is repeated or out of place and completes the reader's text from the
result, which holds the whole answer. A host may also use a new `epk` and a
random nonce for each envelope, as older versions do. Those chunks carry no
place, so their order is not checked.

**Result (host → coordinator).** `POST /v1/host/jobs/:id/complete` seals the
result and leaves `usage` in plaintext (metering needs the token counts):

```json
{
  "sealed": { "epk": "…", "nonce": "…", "ct": "…" },
  "usage": { "prompt_tokens": 12, "completion_tokens": 34 }
}
```

D1 persists only `{ "sealed": … }` in `result_json` — never the plaintext
completion.

**Relay + edge decryption.** The Durable Object relays sealed pushes/results as
**opaque ciphertext frames** and never decrypts them. The waiting Worker decrypts
at the SSE edge with the job's in-memory channel key just before emitting each
chunk (and the final result) to the buyer, then drops the key once the wait
settles. A push/complete whose envelope fails to open (wrong key / tamper) is
rejected.

## Sequence (public happy path)

```mermaid
sequenceDiagram
    participant H as Host agent
    participant C as Coordinator
    participant B as Buyer

    H->>C: POST /v1/host/register (ht-…)
    C-->>H: { coordinator_id, host }
    loop every 15 s
        H->>C: POST /v1/host/heartbeat
        C-->>H: { coordinator_id, ok, online, challenge? }
        opt challenge due (every 5 min)
            H->>C: POST /v1/host/challenge (sign nonce||build_hash||posture)
            C-->>H: { coordinator_id, ok, trust_level }
        end
    end
    B->>C: POST /v1/chat/completions (sk-…)
    Note over C: authorize → price → reserve → queue job
    H->>C: POST /v1/host/lease
    C-->>H: { coordinator_id, job }
    H->>C: POST /v1/host/jobs/:id/start
    H->>C: POST /v1/host/jobs/:id/push (stream)
    H->>C: POST /v1/host/jobs/:id/complete { result, usage }
    Note over C: settle ledger (0 % fee) → release hold
    C-->>B: OpenAI completion
```

## Trust & confidentiality (live)

These are additive and did not bump the version (they
apply only to hosts that opt in by publishing keys / a blessed build):

- `build_hash` — blessed-build identity for the host binary (challenge answer).
- `pubkeys` — host identity (Ed25519) and sealing (X25519) public keys, sent at
  register.
- Challenge-response every 5 min — see `POST /v1/host/challenge` above.
- `sealed` — sealed job payloads (X25519 + XChaCha20-Poly1305, fresh ephemeral
  key per job) — see [Sealed job payloads](#sealed-job-payloads).
- `logprobs` — per-token logprobs on complete, sealed in R2 like the payload. See [Teacher-forced logprob verification](#teacher-forced-logprob-verification).

## Teacher-forced logprob verification

Hosts that can return logprobs include them on `POST /v1/host/jobs/:id/complete`.
The coordinator stores a **sealed** `logprobs_blob` in R2 keyed by job id.
An explicit `logprobs: null` or empty array marks the job `unverifiable` and
the host ineligible for the **public** tier (pools and self jobs unaffected).
A legacy complete body that omits the field still completes; the job is
unverifiable and is never sampled.

Hosts opt into the verifier pool with `neuronpool serve --verifier`, which
registers at:

- **`POST /v1/host/verifier`** — `{ host_id, artifact_sha256, backend, quant }`.
  `backend` is `metal` | `cuda` | `rocm` | `vulkan` | `cpu`.

Verifier hosts then pull work:

- **`POST /v1/host/verify/lease`** — `{ host_id }`. Returns `{ job: { id, job_id, model, token_ids } | null }`.
  `token_ids` are opaque ids for teacher-forced prefill (`n_predict: 0` +
  `logprobs`); never prompt or response text.
- **`POST /v1/host/verify/:id/complete`** — `{ logprobs: [ … ] }`. The coordinator
  compares at K random positions against published tolerances, pays the verifier
  at the prefill token rate from `VERIFY_BUDGET_BPS` (default 50 = 0.5% of
  gross) as a `verify_pay` ledger row, and folds the verdict into the host’s
  reputation (`applyEvent` mismatch × 2 = −20; a second mismatch quarantines).

A verifier never scores its own account's or pool's jobs.

The coordinator sends its own test question after about 2 in 100 paid answers and
compares K random positions. `apps/coordinator/src/jobs/verify.ts` holds the limits. Ops: `GET /v1/ops/verify` and `GET /ops/verify` (OPS_KEY).

## Pricing overrides (ops)

A nightly cron positions each catalog model at
`max(floor, OpenRouter median × target_ratio)`, bounded by the operator policy
(min/max per side and a max-%-change cap per run). A per-model **override**
pins a price; `frozen` rows are skipped by the cron. Both routes take
`Authorization: Bearer <OPS_KEY>` — 503 `ops_unconfigured` when that secret is
unset, 401 `unauthorized` on a wrong key — and carry numbers only. Prices are
the catalog unit, integer micro-USD per 1,000,000 tokens.

### `GET /ops/pricing/overrides`

Query `model_id` (filter both lists) and `limit` (history rows, default 100,
max 500). Returns `{ policy, overrides: [ … ], changes: [ … ] }`: the active
policy bounds, every override row, and the `pricing_changes` history newest
first (`reason` is `auto` for the cron, `override` for a pin).

### `PUT /ops/pricing/overrides/:modelId`

Body `{ "prompt_microusd"?: int | null, "completion_microusd"?: int | null, "frozen": bool }`.
A given price is clamped to the policy min/max and applied immediately; a side
left null keeps its current catalog price. `frozen` is required. Returns
`{ override, model: { id, input_microusd_per_token, output_microusd_per_token }, change }`
where `change` is the `pricing_changes` row written (null when nothing moved).
An applied change also emits a `pricing.update` audit event.

- Pin: `{ "prompt_microusd": 12000, "completion_microusd": 18000, "frozen": true }`.
- Freeze at the current price: `{ "frozen": true }`.
- Clear: `{ "frozen": false }` — the row stays with null prices and the next
  nightly run resumes auto-positioning (one capped step per night).

404 `model_not_found` for an id not in the catalog; 400 `invalid_override`
(with `field`) for a negative or non-integer price or a missing `frozen`.

## E-mail delivery check (ops)

Owner notifications and `ALERT_EMAIL` alerts go out through the Cloudflare
Email Service `EMAIL` binding (or Resend when `RESEND_API_KEY` is set), from
the address in `NOTIFY_FROM`. Without `NOTIFY_FROM` no mail is sent. This
route sends one fixed test message so an operator can confirm the sending
domain and the destination before relying on them. Takes
`Authorization: Bearer <OPS_KEY>` — 503 `ops_unconfigured` when that secret is
unset, 401 `unauthorized` on a wrong key.

### `POST /ops/notify/test`

Body `{ "to": "ops@example.com" }`. Returns `{ sent: true, transport }` where
`transport` is `cloudflare` or `resend`. 400 `invalid_to` for a malformed
address; 503 `email_unconfigured` when `NOTIFY_FROM` is unset or neither the
`EMAIL` binding nor `RESEND_API_KEY` exists; 503 `air_gapped` on an air-gapped coordinator; 502
`send_failed` with `detail` (the provider's rejection — before the sending
domain is onboarded, Cloudflare only accepts the account's verified destination
addresses). The message carries fixed copy and the coordinator origin only; the
address is never logged.

## Poe bots (ops)

A `poe_bots` row maps one Poe server-bot handle to a catalog model and the
creator account its public-tier jobs bill to. These routes replace the
hand-written D1 insert. All three take `Authorization: Bearer <OPS_KEY>` —
503 `ops_unconfigured` when that secret is unset, 401 `unauthorized` on a wrong
key — and carry ids only. The table stores no price: Poe's per-message label
is derived from catalog pricing, so every row is returned with a read-only
`cost_label` (`"<n>+ points/message"`, null once the model has left the
catalog).

### `GET /ops/poe/bots`

Returns `{ bots: [ … ] }`, every row (disabled included) sorted by handle:
`{ bot, model, account_id, enabled, created_at, updated_at, cost_label }`.

### `PUT /ops/poe/bots/:bot`

Body `{ "model": string, "account_id": string, "enabled"?: bool }`. Creates
the handle or replaces it in place (`created_at` is kept, `updated_at` bumped).
`enabled` defaults to true; `false` seeds the bot parked so it can be wired on
Poe's side first. Returns `{ bot }` in the list shape and writes a
`poe_bot.update` audit event (actor `ops`, meta `model` / `account_id` /
`enabled` / `created`).

400 `invalid_bot` (with `field`) when the handle is not `[A-Za-z0-9_-]{1,64}`,
`model` or `account_id` is missing, or `enabled` is not a boolean; 404
`model_not_found` for a model not in the public catalog, 404
`account_not_found` for an unknown creator account.

### `DELETE /ops/poe/bots/:bot`

Soft disable: sets `enabled` to 0 and keeps the row, so `POST /poe/bots/:bot`
answers 404 `bot_not_found` from the next request on. Returns `{ bot }`;
idempotent (a parked bot is a 200 with the same row and no new audit event).
404 `bot_not_found` for an unknown handle. Re-enable with a `PUT`.

## Poe server bots (channel)

### `POST /poe/bots/:bot`

Poe's server-bot protocol posts `settings`, `query`, `report_feedback`
and `report_error` to the bot URL. A `query` runs through the same chat/job
pipeline as `/v1/chat/completions` (public tier, billed to the bot's creator)
and streams back as Poe events (`meta`, `text`, `done`). Every request takes
`Authorization: Bearer <POE_ACCESS_KEY>` — 503 `poe_unconfigured` when that
secret is unset, 401 `unauthorized` on a wrong or missing key. Unset fails
closed like the other optional-secret channels: a `query` bills the creator,
so a forgotten secret must never leave the route open. The check runs before
the bot lookup, so an unconfigured deploy reveals no bot handles.

404 `bot_not_found` for an unknown or disabled bot, 404 `model_not_found` when
its model is not in the catalog. Pipeline failures (`insufficient_credits`,
`no_hosts`, `overloaded`, …) are delivered as a Poe `error` event on a 200
stream, not as an HTTP status.

## Conformance

The `packages/conformance` suite (`neuronpool-conformance --api URL --token ht-…`)
exercises register → heartbeat → lease → job lifecycle against a coordinator and
asserts the shapes and timing constants above. Running it clean against your
coordinator is the practical meaning of "speaks protocol v1".
