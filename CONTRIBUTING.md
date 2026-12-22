# Contributing

Thanks for helping. Bug reports and ideas are as useful as code.

## Before You Write Code

Open an issue first for anything larger than a small fix, so we can agree on the approach before you spend time on it.

## Set Up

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

Open http://127.0.0.1:8787 and create an account. Everything runs on your computer, including the database. If another program uses that port, run `npm run dev -- --port 8790` and set `APP_URL` in `.dev.vars` to match.

## Check Your Work

```bash
npm run check
```

This checks the types, runs the tests and builds the Worker. Run it before you open a pull request.

When you fix a bug, add the case that broke to a simulation, so it can't come back. The page simulation is in `apps/coordinator/src/pages/site.sim.test.ts` and the simulated users are in `scripts/testing/sim-users.ts`.

## Open a Pull Request

- Change one thing per pull request and say why.
- Match the code around you. Names should explain the code, so leave comments out.
- For changes to a page, add screenshots at phone and desktop width, in light and dark. [DESIGN.md](DESIGN.md) has the rules.
- New dependencies need an MIT-compatible license. GPL, AGPL and SSPL don't qualify.

Your contribution is covered by the [MIT license](LICENSE).

## Release

Maintainers push a tag such as `v0.2.0`. GitHub then builds the program for Mac, Linux and Windows, signs it and attaches it to the release.
