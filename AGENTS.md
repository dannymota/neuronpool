# Working in This Repository

NeuronPool pools compute: people combine their computers and run open AI models on all of them. One Cloudflare Worker serves the API and every page. A program on each computer picks up questions and answers them.

## Where Things Are

| Folder | What it holds |
| --- | --- |
| `apps/coordinator` | The Worker: API, accounts, pools, billing, job routing. Source in `src`, database changes in `migrations`, page text in `content` |
| `apps/web` | Every page, in React, Tailwind and shadcn on UI SDK. `src/components/ui` is the component library, `src/pages` has one file per page |
| `apps/tray` | A small local page that shows what the program on your computer is doing |
| `packages/host-agent` | The program that runs on a computer |
| `packages/shared` | Constants, prices and types both sides use. The protocol is in `PROTOCOL.md` |
| `packages/conformance` | Checks that a host program or coordinator follows the protocol |
| `packages/redteam` | Attack simulations |
| `packages/create-coordinator` | Sets up a copy on Cloudflare |
| `deploy` | Docker, Helm and the server they run |
| `scripts` | Installers, then `release`, `testing` and `operations` |

## Commands

```bash
npm run setup
npm run dev
npm run check
```

## How a Page Works

`apps/web/src/pages/<name>.tsx` exports a component with explicit props. An adapter in `apps/coordinator/src/pages` builds those props and calls `appPage` for signed-in pages or `sitePage` for public ones. The name passed must match the file name. Props are written into the page, so never pass a database row: pick the fields the page shows.

## Rules

- Read `DESIGN.md` before changing a page and `PRODUCT.md` before writing copy.
- Write no code comments. Names and types carry the meaning.
- Add no new unit tests. Cover new behavior and every fixed bug with a deterministic simulation: `apps/coordinator/src/pages/site.sim.test.ts` for pages, `scripts/testing/sim-users.ts` for whole sessions, `packages/redteam` for attacks.
- Database changes only add. Never edit a migration that has shipped; add the next number.
- Never log a question, an answer or a key.
- Every page must work before JavaScript runs.
- Run `npm run check` before every push.
- Every push to `main` deploys to production through Cloudflare. Apply a new migration before pushing, and check afterward that the build passed.
- Do not open, reopen or revive a pull request in any repository other than `dannymota/neuronpool` unless the owner names that repository and asks for it in the current chat.
