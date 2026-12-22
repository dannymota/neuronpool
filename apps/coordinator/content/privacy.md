Last updated December 22, 2026.

This page covers the NeuronPool website and the service behind it, run by Danny Mota. If someone else runs their own copy of NeuronPool, ask them for their policy.

## What You Ask and What Comes Back

Your question is encrypted for the one computer that will answer it, with a new key every time. Our database and job queue hold only the encrypted copy, and we erase it after 7 days.

Two places see the words:

- **Our server, for a moment.** It encrypts your question on the way out and decrypts the answer just before sending it to you. It doesn't save either one.
- **The computer that answers.** It has to read the question to answer it. Its owner, or anyone with full control of that computer, could read it too.

An older or unofficial copy of the app can join without an encryption key. Its jobs are stored unencrypted until the same 7-day erase.

We don't write questions or answers to our logs, and we don't train models on them.

## Who Can Read a Question

| Who answers | Could its owner read the question? |
| --- | --- |
| Your own computer | It's yours |
| A computer in your pool | Yes. Its owner controls it |
| A network computer | Yes. The [terms](/terms) forbid reading, keeping or selling it, but we can't technically stop someone who controls the computer |
| A company computer | Yes, the company's administrators could |

[How security works](/security/trust-levels) explains how computers are checked.

## What We Keep

- Your email address, and your password and keys in scrambled form.
- The computers, pools and organizations you belong to.
- A record of each question: the time, the model, the length, which computer answered and what it cost. Not the words.
- Credits, payments, invoices and payouts.
- Which version of the terms you agreed to, and when.
- Security events, such as a key being created or removed.
- For organizations that connect security software, the device IDs it reports and the sign-in details for that software, encrypted.

If a computer's owner runs `neuronpool telemetry on`, that computer also sends crash reports and speed numbers. They never include questions, email addresses or computer names. It's off unless the owner turns it on.

[Data retention](/retention) says how long each of these is kept.

## Companies That Help Us Run NeuronPool

| Company | What it does | Sees your questions? |
| --- | --- | --- |
| Cloudflare | Runs our servers and database and sends our email | Only while our server handles them |
| Google | Signs you in if you choose Continue with Google | No |
| Stripe | Handles cards, receipts, invoices and payouts | No |
| GitHub | Hosts the code and the downloads | No |
| Hugging Face | Answers model searches, and sends model files to computers that add them | No |
| Sigstore | Keeps the public record that a download is official | No |

Your computer connects to Hugging Face and GitHub itself when it downloads a model or the app, so they see its internet address.

## Cookies

We use cookies only to run the site, never for advertising or tracking:

- One keeps you signed in for up to 30 days.
- One lasts a few minutes while you sign in with Google or your organization.
- One shows a new key to you once, then is removed.
- One remembers the price you typed on the Pilot page.

The Ask page keeps your open chat in its browser tab until you close the tab, start a new chat or sign out.

## Your Choices

- **Download your data.** In Settings, choose Download data. The file has your profile, computers, pools, usage and billing history. It leaves out questions, answers and secret keys.
- **Delete your account.** In Settings, choose Delete account. [Data retention](/retention) lists what is erased and when.
- **Stop emails.** Turn them off in Settings, or use the link at the bottom of any email.

For anything else, including a correction, [send us a private message on GitHub](https://github.com/dannymota/neuronpool/security/advisories/new).

## Changes

When this policy changes, we post the new version here and change the date at the top.
