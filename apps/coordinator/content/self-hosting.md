You get the same website, the same pools and the same apps, on a server you control. There are no pool limits and no fees.

## Start with Docker

You need [Docker](https://docs.docker.com/get-started/get-docker/) and a copy of the code.

```
git clone https://github.com/dannymota/neuronpool.git
cd neuronpool
docker compose -f deploy/docker/docker-compose.yml up --build
```

Open `http://localhost:8787` and create your account. The first account works like any other, so there is no separate administrator to set up.

## Let Friends In

Friends need an address they can reach.

1. Point a domain at your server.
2. Put a web server with HTTPS in front of port 8787. [Caddy](https://caddyserver.com) gets a certificate for you.
3. Set `TRUST_PROXY` to `1`, so sign-in limits count each visitor and not the web server.
4. Set `APP_URL` to the full address, such as `https://pool.example.com`, and restart. NeuronPool needs a domain of its own, not a folder on one.
5. Publish your own terms and privacy policy if other people sign up. Ours cover neuronpool.org only.

Sign-in, invite links and the commands on the Add Computer page all use `APP_URL`.

## Add Computer

Open Add Computer on your own copy and run the command it shows. It already contains your address.

When a computer runs in a container, keep its `~/.neuronpool` folder on a volume. Without it, every restart adds another computer.

To set up many computers from a script, create a sign-in key on the Computers page and pass it as a setting. Nobody has to approve each computer.

```
NEURONPOOL_API_URL=https://pool.example.com NEURONPOOL_HOST_TOKEN=YOUR_SIGN_IN_KEY neuronpool serve
```

| Setting | What it does |
| --- | --- |
| `NEURONPOOL_API_URL` | The address of your copy |
| `NEURONPOOL_HOST_TOKEN` | The sign-in key |
| `NEURONPOOL_CONFIG_DIR` | The folder for settings, keys and models, instead of `~/.neuronpool` |
| `NEURONPOOL_MODELS_DIR` | A folder for models alone, such as a larger disk |

## Work Without Internet

Set `AIR_GAPPED` to `1`. Model search is off then, so copy models into Ollama on each computer yourself and share them as below.

## Use Ollama or vLLM

A computer that already runs [Ollama](https://ollama.com) or [vLLM](https://docs.vllm.ai) can share the models it holds.

```
NEURONPOOL_RUNNER=ollama neuronpool serve
```

Every chat model in Ollama then answers for you and your pools under its own name, such as `llama3.2:3b`. New models join within a minute. Models Ollama runs in its cloud stay out. For vLLM, use `NEURONPOOL_RUNNER=vllm`.

| Setting | What it does |
| --- | --- |
| `NEURONPOOL_MODELS` | Shares only these models, separated by commas |
| `NEURONPOOL_MODEL_NAMES` | Gives a model another name, such as `llama-3.2-1b-instruct=llama3.2:1b` |
| `NEURONPOOL_OLLAMA_URL` | Where Ollama runs, if not `http://127.0.0.1:11434` |
| `NEURONPOOL_VLLM_URL` | Where vLLM runs, if not `http://127.0.0.1:8000` |

The network pays for answers from models on the [price list](/pricing). To earn with one, give it the name used there.

## Use Cloudflare

Cloudflare runs NeuronPool without a server to look after. The setup tool creates the database, storage and settings in your account.

```
npm install
npm run create-coordinator -- ./my-pool --account YOUR_ACCOUNT_ID --region enam --domain pool.example.com --deploy
```

## Use Kubernetes

The chart is in `deploy/helm/neuronpool`. Build the image, push it to your registry, then install it.

```
VERSION=$(git rev-parse --short HEAD)
docker build -f deploy/docker/Dockerfile -t YOUR_REGISTRY/neuronpool:$VERSION .
docker push YOUR_REGISTRY/neuronpool:$VERSION
helm upgrade --install neuronpool deploy/helm/neuronpool \
  --set image.repository=YOUR_REGISTRY/neuronpool \
  --set image.tag=$VERSION \
  --set config.appUrl=https://pool.example.com
```

Run one copy only. The data lives on one disk, and a second server on the same data stops with a message.

## Settings

| Setting | Starts as | What it does |
| --- | --- | --- |
| `APP_URL` | `http://localhost:8787` | The address people use |
| `TRUST_PROXY` | Empty | Set to `1` when a web server you run sits in front and adds `X-Forwarded-For`. Leave it empty when people connect directly |
| `APP_NAME` | `NeuronPool` | The name shown to connected apps |
| `POOL_LIMITS` | `off` | Set to `on` to use the same daily limits as the hosted version |
| `AIR_GAPPED` | `0` | Set to `1` to keep the server from calling Stripe, Google, OpenRouter, Hugging Face and Rekor. People then can't search for models on the Models page |
| `GOOGLE_CLIENT_ID` | Empty | Turns on Continue with Google on the sign-in and create-account pages. Add `${APP_URL}/auth/google/callback` as an authorized redirect URI in Google Cloud, and set `GOOGLE_CLIENT_SECRET` too |
| `GOOGLE_CLIENT_SECRET` | Empty | Secret paired with `GOOGLE_CLIENT_ID`. Needs `AIR_GAPPED` left at `0` |
| `STRIPE_SECRET_KEY` | Empty | Turns on cash-outs, and paid credits once `STRIPE_WEBHOOK_SECRET` is set too. A live key takes real payments, a test key takes test ones. Needs `AIR_GAPPED` left at `0` |
| `STRIPE_WEBHOOK_SECRET` | Empty | Needed to sell credits. In Stripe, add a webhook to `${APP_URL}/v1/stripe/webhook` for `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `invoice.paid`, `invoice.payment_succeeded`, `invoice_payment.paid`, `invoice.voided`, `invoice.marked_uncollectible`, `refund.created`, `refund.updated`, `refund.failed`, `charge.dispute.funds_withdrawn` and `charge.dispute.funds_reinstated`, then paste its signing secret here |
| `PAYOUT_FEE_BPS` | `0` | Your fee on each cash-out, in hundredths of a percent. `1500` keeps 15% |
| `NOTIFY_FROM` | Empty | The sender of emails, such as `NeuronPool <hello@pool.example.com>`. Emails go out only when `RESEND_API_KEY` is set too |
| `RESEND_API_KEY` | Empty | A key from [Resend](https://resend.com), the service that delivers the emails. Needs `AIR_GAPPED` left at `0` |
| `ALERT_EMAIL` | Empty | Where to email you when a model has no online computer or answers start failing |
| `ALERT_WEBHOOK_URL` | Empty | An address that gets the same alerts as a message, such as a Slack webhook |
| `OPS_KEY` | Empty | A password you choose for the server's own maintenance addresses under `/ops` |
| `COORDINATOR_SIGNING_KEY` | Made for you | 32 random bytes in base64. Signs receipts and unsubscribe links. The server makes one on its first start and keeps it in `keys.json` beside the database |
| `EDR_KMS_KEY` | Made for you | 32 random bytes in base64. Locks the device security details organizations save. Kept in `keys.json` too |
| `ALLOW_PRIVATE_ADDRESSES` | Empty | Set to `1` when company sign-in, a word checker, device security or another NeuronPool server is at an address inside your own network, such as `http://10.0.0.5` |
| `SEARCH_INDEX` | `0` | Set to `1` to let search engines list your server's pages |
| `TIME_ZONE` | The server's own | The time zone of dates on pages, such as `America/New_York`. Docker runs in UTC |
| `MAX_COMPUTERS_PER_ACCOUNT` | `1000` | The most computers one account can share |
| `SIEM_WEBHOOK_URL` | Empty | An address that receives every organization's audit log. Set `SIEM_HEC_TOKEN` too when it is a Splunk collector |

Make a 32-byte key with `openssl rand -base64 32`. With Docker, put settings in a file named `.env` beside `docker-compose.yml`. With Kubernetes, pass each one as `--set secrets.NAME=value`.

## Back Up

Everything is in the Docker volume `neuronpool_data`. This command saves a complete copy while the server runs.

```
docker compose -f deploy/docker/docker-compose.yml exec -T neuronpool node deploy/backup.mjs > neuronpool.tgz
```

The copy holds your keys, so keep it somewhere private. Copying the volume's files by hand works only while the server is stopped.

To put a copy back, stop the server, then unpack it over an empty volume. This replaces what is there now.

```
docker compose -f deploy/docker/docker-compose.yml stop
docker run --rm -v neuronpool_data:/data -v "$PWD:/backup" busybox sh -c "find /data -mindepth 1 -delete && tar xzf /backup/neuronpool.tgz -C /data"
docker compose -f deploy/docker/docker-compose.yml start
```

## Update

```
git pull
docker compose -f deploy/docker/docker-compose.yml up --build -d
```

With Kubernetes, run the three commands above again. The new version tag starts a new copy.

Changes to the database are applied when the server starts.

## Fix a Server That Won't Start

| Message | What to do |
| --- | --- |
| Can't write to the data folder | In the container NeuronPool runs as user 1000. Run `chown -R 1000` on a folder you mount yourself |
| Port is in use | Stop the other program, or set `PORT` |
| Another server is using the data | Stop it first. Two servers on one database lose data |
| Disk almost full | Free some space. `/health` answers `disk_full` until then |
