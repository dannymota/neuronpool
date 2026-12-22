# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

One Cloudflare Worker (Hono) serves the API, the public pages and the signed-in app. Pages are rendered on the server as React; only the parts a person operates wait for the browser.

## Users

- **A person or team with hardware.** They have a gaming PC, a Mac, a workstation or a rack, use AI every day, and want to run models on it and earn from the hours it sits idle. They set up a pool in an evening and invite people by link.
- **An invited member.** They open a link from a phone or laptop, know nothing about the product, and decide in seconds whether to join.
- **A developer.** They already use an AI app or coding agent and want to point it at the pool with a key.
- **A small organization** that wants its own models on its own machines, with member roles and sign-in rules. Secondary.

## Product Purpose

NeuronPool pools compute. People combine their computers into a pool and run open models on all of them; a request goes to whichever machine is free. Pools are free. A machine can also sell its idle compute to the network, and its owner is paid out less a payout fee. Success is hardware people already own running their models and earning.

## Positioning

Pool your Compute. Other networks rent hardware to companies, and local AI apps use only the one machine in front of you; NeuronPool pools the machines people already own, runs models across them, and pays owners for idle time.

## Operating Context

- Set-up: create an account, create a pool, send the invite link, add a computer by running three commands, approving a code and picking a model.
- Daily use: the Ask page in the browser, or any app that speaks the OpenAI or Anthropic format, with a key from the dashboard.
- Computers: Mac, Linux and Windows, all with llama.cpp. Ollama, vLLM and MLX work when set by hand.
- Signed-in areas: Home, Run, Compute, Billing, Account.

## Capabilities and Constraints

- Models are open ones: Llama, Qwen, Gemma, gpt-oss, plus speech and images. It does not run OpenAI's GPT or Claude.
- Pool use is never billed. Public work is paid from prepaid credits ($10, $25, $50 packs). A failed job is not charged.
- What a buyer pays for an answer is credited to the machine's owner. Earnings are held 7 days, and cash-out starts at $10 through Stripe. The hosted service takes a 15% payout fee.
- The person who runs a machine can read what is sent to it. Never claim otherwise. Messages are sealed on the way to the machine and the answer is signed.
- Trust levels are none, software, edr and hardware; hardware is reserved and unavailable.
- Public pages never show counts that are zero, and never invent users, machines, savings or speeds.

## Brand Commitments

- Name: NeuronPool, one word.
- Wording: "pool", "compute", "network", "requests", "fees", "computer" or "machine". Avoid "node", "inference" and "host" on pages for newcomers.
- The owner's standing design rules: Regular and Bold only, at most four type sizes, at most two colors and three shades, no monospace, no pills, no divider lines, no borders around everything, no small text above headings or under controls, no arrows after labels, no em dashes, no decorative animation, Title Case titles, American spelling.
- No star or sparkle icons.
- Backgrounds are never flat and empty; sections carry real photographs, product screens or a working demo.

## Evidence on Hand

- Working product: pools, invites, device approval, sealed chat, usage, earnings.
- Real screens of the signed-in app.
- Real model list and prices in the database.
- No testimonials, press, customer names, user counts or speed results. Do not fabricate them.

## Product Principles

1. Show which computer answered. That is the product.
2. Friends first; selling spare time is second.
3. Say plainly who can see what.
4. One next step on every screen.
