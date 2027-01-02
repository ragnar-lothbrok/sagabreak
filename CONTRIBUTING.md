# Contributing to sagabreak

Thanks for looking. sagabreak is open source under the MIT licence, and changes from outside are welcome. By sending a change you agree that it is released under the same licence.

## What you need

- git
- Node 24 or newer. The tool itself runs on Node 20, but the tests use Node's ability to run TypeScript directly.
- npm, which comes with Node

There is no database, no account and no service to start.

## Set up

```bash
git clone https://github.com/ragnar-lothbrok/sagabreak.git
cd sagabreak
npm ci
```

`npm ci` installs four packages and builds `dist/`.

## Run the checks

```bash
npm run typecheck
npm test
npm run build
```

To run one test file:

```bash
node --test test/engine.test.ts
```

| File | What it covers |
| --- | --- |
| `test/engine.test.ts` | The simulator, the search and the fix suggestions |
| `test/turns.test.ts` | A second saga taking turns, and rules checked at every moment |
| `test/choreography.test.ts` | Sagas without an orchestrator |
| `test/page.test.ts` | The page itself, in a simulated browser |
| `test/site.test.ts` | Titles, descriptions, preview picture, sitemap, colour contrast and the theme switch |
| `test/format.test.ts` | The file format, its error messages, and the README example |
| `test/cli.test.ts` | Exit codes and output of the command line |
| `test/link.test.ts` | Replay links and the name of the saved file |
| `test/docs.test.ts` | That the docs pages still match the code |

There are no automated browser tests. After a change to the page, run `npm run dev`, open the address it prints, and check by hand: a sample loads, playback steps forward and back, a fix applies, a copied link reopens the same run, and the console stays empty. Look at it once at phone width too.

## Where things are

- `src/engine/` is the simulator. It must not import anything from the page or from Node, because the page and the command line both use it.
- `src/cli.ts` is the command line. `src/web/` is the page.
- `samples/` holds each broken saga with its fixed version.
- `docs/` holds the docs pages. They are plain HTML and CSS with no build step, no scripts and nothing loaded from other sites. The pictures in `docs/diagrams/` come from `make.mjs`: change it there and run `npm run diagrams`, which writes both the `.drawio` and the `.svg`.

## Conventions the code follows

- TypeScript in strict mode, with only syntax that Node can strip: no enums, no parameter properties.
- The only runtime dependency is `yaml`. Please discuss before adding another.
- A run must depend only on the saga and the list of failures. No clock, no random numbers.
- Unknown keys in a saga file are errors. Every error message says what to fix, in plain words.
- Text shown to people is short and plain. Results always say how much was explored, and never claim that a design is proven correct.
- The page builds its content with DOM calls and `textContent`, not HTML strings, and its content security policy allows no inline scripts.
- Commit messages are one line in the imperative that says what changed, such as "README: size limits, replay options and the full example output".

## Proposing a change

1. For anything larger than a small fix, open an issue first and describe the problem. A saga file that shows it is the best bug report.
2. Create a branch from `main`.
3. Make the change together with a test that fails without it.
4. If you change the file format, the failures, the command line or the engine's exports, update `README.md` and the pages in `docs/`. `test/docs.test.ts` fails when they fall behind.
5. Run the checks above, then open a pull request. The same checks run on GitHub.

A reviewer will look for these things:

- The tests pass, and the new behaviour has a test.
- The search still tries every combination once. `test/engine.test.ts` has a brute-force count that guards this.
- Each broken sample still fails and each fixed sample still passes.
- New failure kinds and new patterns cite a primary or well-known source in the README.
- The docs and the wording on the page still match what the code does.

## Sample data

Use invented data only: made-up names, amounts and services. Never add real personal data, secrets, keys or `.env` files, in samples, tests, issues or pull requests. Do not paste a real company's saga into an issue. Change the names and numbers first.
