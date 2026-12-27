# NeuronPool

> Pool your Compute

Run models on hardware you already own and get paid for it. One gaming PC or recent Mac can serve a whole pool, and members can join from a phone. It works with Claude Code, Cursor, Open WebUI and any app that takes an OpenAI key.

## Hosted Version

The hosted site lives at [neuronpool.org](https://neuronpool.org). Public pools and prebuilt GitHub binary releases are still in early preview. To try NeuronPool today, use the Docker self-hosting flow or run the local test and red-team suites below.

## Why Use It

- **No per-request cost.** Pool requests are free.
- **You set the schedule.** Set the hours, pause at any time, or share only while the computer is idle.
- **Clear access.** Each request is encrypted in transit, locked by the server for one computer and read there to answer it. Its owner could read it. [How Security Works](https://neuronpool.org/security/trust-levels) explains the rest.
- **Open models.** Qwen, Llama, Gemma, gpt-oss and others.
- **Open source.** Read it, change it, run your own.

## Add Computer

On a Mac or Linux:

```bash
curl -fsSL https://neuronpool.org/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://neuronpool.org/install.ps1 | iex
```

Approve the computer in your browser, then pick a model from the link it prints. After that it answers.

## Connect Your Apps

Make a key on your pool's page, then give your app this address and the key:

```text
https://neuronpool.org/v1
```

Claude Code uses the address without `/v1`. The [app guide](https://neuronpool.org/docs/coding-agents) has settings to paste for each app.

## Self-Hosting

You need Docker. From a copy of this repository:

```bash
docker compose -f deploy/docker/docker-compose.yml up -d
```

Open http://localhost:8787 and create an account. There are no pool limits. The server goes online to look up models and their public prices, and for services you set up, such as Stripe or Google sign-in. `AIR_GAPPED=1` turns all of it off.

To run it on your own Cloudflare account instead:

```bash
npm install
```

```bash
npm run create-coordinator -- ./my-pool --account YOUR_ACCOUNT_ID --region enam --domain pool.example.com --deploy
```

The [self-hosting guide](apps/coordinator/content/self-hosting.md) covers HTTPS, Kubernetes, every setting, backups and updates.

### What It Costs to Run

With Docker, only your server. It takes about 1 GB of disk. On Cloudflare, plan on the $5 a month Workers plan. The AI itself runs on your own computers.

## How It Works

1. A computer runs the `neuronpool` program. It connects out to the coordinator and asks for work, so there are no ports to open at home.
2. Someone asks a question in the browser or in an app.
3. The coordinator picks a free computer in their pool, locks the question with that computer's key and hands it over.
4. The computer answers with llama.cpp, and the words stream back. To use Ollama, vLLM or MLX instead, set `NEURONPOOL_RUNNER`, as in the [self-hosting guide](apps/coordinator/content/self-hosting.md).

The coordinator is one Cloudflare Worker with a D1 database. The same Worker runs in Docker through Miniflare. [PROTOCOL.md](packages/shared/PROTOCOL.md) describes how computers and the coordinator talk to each other.

## Repository

| Folder | What it holds |
| --- | --- |
| [`apps/coordinator`](apps/coordinator) | The Worker: accounts, pools, job routing, billing and the API |
| [`apps/web`](apps/web) | Every page, in React, Tailwind and shadcn on UI SDK |
| [`apps/tray`](apps/tray) | A local page that shows what your computer is sharing |
| [`packages/host-agent`](packages/host-agent) | The program that runs on each computer |
| [`packages/shared`](packages/shared) | Types, prices and the protocol |
| [`packages/conformance`](packages/conformance) | Checks that other programs follow the protocol |
| [`packages/redteam`](packages/redteam) | Attack simulations |
| [`packages/create-coordinator`](packages/create-coordinator) | Sets up a copy on Cloudflare |
| [`deploy`](deploy) | Docker and Kubernetes |
| [`scripts`](scripts) | Installers, releases and testing |

## Local Development

You need Node.js 22 or newer.

```bash
npm install
```

```bash
npm run setup
```

```bash
npm run dev
```

Open http://127.0.0.1:8787. Before you send a change, run the full check suite and the 9 adversarial attack simulations:

```bash
npm run check
npm run redteam
```

## Contributing

Bug reports and ideas are welcome. Open an issue before you write a large change. [CONTRIBUTING.md](CONTRIBUTING.md) has the details, and [DESIGN.md](DESIGN.md) has the rules for pages.

Found a security problem? [Report it privately](SECURITY.md).

## License

[MIT](LICENSE). [Third-party notices](THIRD_PARTY_NOTICES.md) list the software NeuronPool includes.
