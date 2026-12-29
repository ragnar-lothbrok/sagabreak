# sagabreak

sagabreak is a simulator for sagas: business transactions that span several services, such as "reserve stock, charge the card, send the parcel". You describe the saga in a short YAML file. sagabreak then breaks it in every way it can, within limits you set, and shows which failures leave the data wrong.

It is for people who design or review such a flow and want to find the missing idempotency key or the wrongly ordered step before the code is written. It is a design check: it runs a model of your saga, not your services.

**[Open the page](https://ragnar-lothbrok.github.io/sagabreak/)**. Nothing to install, and nothing you type leaves your browser.

More detail is in the [docs](https://ragnar-lothbrok.github.io/sagabreak/docs/) (source in [`docs/`](docs/)): the file format, the command line and the engine module.

## What it does

- Reads a saga from YAML or JSON: services with their data, steps, compensations, retry limits, and rules that must hold at the end.
- Injects nine kinds of failure: refusals, duplicates, lost answers, service crashes before and after a commit, short and long delays, outages, and an orchestrator crash.
- Can run a second saga on the same data, started at every point between two messages of the first, to find dirty reads such as money spent before it was taken back.
- Tries every combination of failures up to a limit and reports the shortest one that breaks each rule.
- Plays a run back one message at a time on a sequence diagram, with each service's data beside it.
- Suggests a fix (idempotency key, outbox, retry, undo after a timeout, a durable orchestrator log, or a new step order), tests it, and shows the result before and after.
- Saves the saga in the box as a YAML file, so a fixed version can go next to your code.
- Gives a link that replays the same run.
- Runs from the command line and exits with 1 when a rule can break, so a build can check a design.
- Always says how many runs were explored and whether the search stopped early.

## The problem

A saga is one business transaction split into steps across services: reserve stock, charge the card, send the parcel. There is no shared database transaction, so when a step fails, the earlier ones are undone with compensations.

The happy path is easy to draw. The trouble is in cases like these:

- The card was charged, but the answer was lost. The orchestrator tries again and is told no. It releases the stock, and the customer has paid for nothing.
- A request is held up, the saga gives up and undoes everything, and then the request arrives.
- The refund itself keeps failing and ends up in a dead-letter queue that nobody reads.

There are a few thousand such combinations even for a four-step saga. sagabreak runs them on a small model of your design and gives you the shortest one that breaks each of your rules.

## Architecture and design

sagabreak has no server and no database. One engine does all the work. The page runs it in your browser, and the command line runs it in Node.

### Architecture diagram

```mermaid
flowchart LR
  subgraph repo["This repository"]
    samples["Sample sagas"]
    build["Build script"]
    ci["GitHub Actions workflow"]
  end

  pages["GitHub Pages, static files only"]

  subgraph browser["Your browser, nothing typed here leaves it"]
    page["Page"]
    docs["Docs pages"]
    engineWeb["Engine, bundled into the page"]
    hash["Address bar, the part after #"]
    download["Saved YAML file"]
  end

  subgraph terminal["Your terminal or build"]
    file["Saga file, YAML or JSON"]
    cli["Command line"]
    engineNode["Engine, the same code"]
    report["Text or JSON report and exit code"]
  end

  samples --> build
  build --> ci
  ci -->|"publishes the built page and docs"| pages
  pages -->|"HTML, CSS and one script, downloaded once"| page
  pages --> docs
  page -->|"saga text, failures, limits"| engineWeb
  engineWeb -->|"results, runs, tested fixes"| page
  page <-->|"replay link"| hash
  page -->|"Save as file"| download
  file --> cli
  cli --> engineNode
  engineNode --> cli
  cli --> report
```

There is no arrow from the browser back to GitHub Pages or to any other host. The page's content security policy starts from `default-src 'none'` and has no `connect-src`, so its script cannot send a request anywhere.

| Part | What it does | Code |
| --- | --- | --- |
| Engine | Reads the saga file, simulates one run, searches all combinations of failures, suggests and tests fixes, and words the results. No page code and no Node code. | `src/engine/` |
| Page | The text box, the rules list, playback, the sequence diagram, the fix buttons, the replay link and the save button. | `src/web/` |
| Command line | `check` and `replay`, with text or JSON output and exit codes. | `src/cli.ts` |
| Docs pages | Plain HTML and CSS, no script. | `docs/` |
| Sample sagas | Four broken sagas and a fixed version of each. The build puts them inside the page. | `samples/` |
| Build script | Bundles the engine, the command line and the page with esbuild, and copies the docs next to the page. | `build.mjs` |
| GitHub Actions workflow | Type check, tests, sample checks, then publishing `dist/site` to GitHub Pages on a push to `main`. | `.github/workflows/ci.yml` |
| GitHub Pages | Outside the project. Serves the built files. It never receives a saga. | not in this repository |

### Main flows

Finding failures on the page:

```mermaid
sequenceDiagram
  actor User
  participant Page as Page in the browser
  participant Engine as Engine in the browser
  User->>Page: Press Find failures
  Page->>Engine: parseSaga(text)
  Engine-->>Page: Saga, or an error that says what to fix
  Page->>Engine: explore(saga, limits)
  Note over Engine: Runs with 0 failures, then 1, then 2, up to the limit
  Engine-->>Page: Exploration with the shortest plan per rule
  Page->>Engine: simulate(saga, shortest plan)
  Engine-->>Page: Run with its trace
  Page-->>User: Rules, coverage sentence, playback and diagram
  Page->>Engine: suggestFixes(saga, plan, rule, limits)
  Note over Engine: Keeps changes that stop this plan, then searches again with each
  Engine-->>Page: Tested fixes
  User->>Page: Press Apply and run again
  Page->>Engine: editText(text, edits)
  Engine-->>Page: New saga text
  Page->>Engine: explore(new saga, limits)
  Engine-->>Page: New exploration
  Page-->>User: Before and after, rule by rule
```

Checking a design in a build:

```mermaid
sequenceDiagram
  participant Build as Build or terminal
  participant CLI as Command line
  participant Engine
  Build->>CLI: sagabreak check order-saga.yaml --strict
  CLI->>CLI: Read the file or standard input
  CLI->>Engine: parseSaga(text)
  alt The file is wrong
    Engine-->>CLI: SagaError
    CLI-->>Build: Message and exit code 2
  else The file is fine
    CLI->>Engine: explore(saga, limits)
    Engine-->>CLI: Exploration
    opt With --fixes
      CLI->>Engine: suggestFixes for each broken rule
      Engine-->>CLI: Tested fixes
    end
    CLI-->>Build: Report, then exit 1 if a rule broke, 3 if stopped early, else 0
  end
```

### Data model

There is no database. These are the structures the engine works with. The names are the ones in `src/engine/`.

```mermaid
erDiagram
  SAGA ||--|{ STEP : "steps"
  SAGA ||--|{ RULE : "rules"
  SAGA ||--|{ STATE_ENTRY : "initial"
  SAGA ||--o| OTHER_SAGA : "other"
  OTHER_SAGA ||--|{ STEP : "steps"
  STEP ||--|{ EFFECT : "effects"
  STEP ||--o{ EFFECT : "undo"
  PLANNED_FAULT }o--|| STEP : "step"
  RUN ||--|{ TRACE_EVENT : "trace"
  RUN ||--|{ DELIVERY : "deliveries"
  RUN ||--|{ STATE_ENTRY : "state"
  EXPLORATION ||--|{ RULE_RESULT : "rules"
  RULE_RESULT }o--|| RULE : "id"
  RULE_RESULT ||--o{ PLANNED_FAULT : "shortest"
  TESTED_FIX ||--|{ EDIT : "edits"
  TESTED_FIX ||--|| EXPLORATION : "after"

  SAGA {
    string name
    list services
    string deadLetters
    string onOrchestratorCrash
    list faults
    number maxFaults
    number maxRuns
  }
  OTHER_SAGA {
    string name
  }
  STEP {
    string id
    string service
    boolean idempotent
    boolean undoIdempotent
    number retries
    number undoRetries
    boolean canFail
    boolean outbox
    string onTimeout
    condition requires
  }
  EFFECT {
    string key
    string op
    value value
  }
  RULE {
    string id
    string text
    list reads
    function holds
  }
  STATE_ENTRY {
    string key
    value value
  }
  PLANNED_FAULT {
    string step
    string action
    number attempt
    string fault
  }
  RUN {
    string outcome
    number size
    list unused
  }
  TRACE_EVENT {
    string from
    string to
    string label
    string detail
    string tone
    boolean lost
    string fault
    string step
    list changed
    map state
  }
  DELIVERY {
    string address
    list faults
  }
  EXPLORATION {
    number runs
    list runsByFaults
    number maxFaults
    number maxRuns
    boolean complete
    number fullyExplored
    boolean withOther
  }
  RULE_RESULT {
    string id
    string text
    number broken
  }
  TESTED_FIX {
    string pattern
    string title
    string why
    boolean clears
  }
  EDIT {
    string set
    string step
    string key
    value value
    string after
  }
```

A `STATE_ENTRY` is one entry of a map from `service.field` to a number, a word, or true or false. A plan is a list of `PLANNED_FAULT`. An `EDIT` is one of four shapes, chosen by `set`, and uses only the fields that shape needs.

Where state is kept:

| What | Where | How long |
| --- | --- | --- |
| The saga, the search result and the run being played | Memory of the page or of the command | Until the tab or the command ends |
| A run to replay | The part of the address after `#`: a sample name or the saga text in base64, the limits, the rule and the plan | As long as the link exists. A browser does not send this part to a server. |
| A saved saga | A file your browser downloads when you press **Save as file** | Yours to keep |

The page does not use cookies, `localStorage` or any other browser storage.

File formats:

| Format | Read or written | By |
| --- | --- | --- |
| Saga file, YAML or JSON (see [File format](#file-format)) | Read | Page and command line |
| Saga file, YAML | Written | **Save as file** on the page. Fix edits change the text in place and keep comments. |
| Plan text, such as `charge-card:do:1=lost-reply` | Read and written | `--plan`, the replay link, and reports |
| Report as text or JSON | Written to standard output | Command line |

### Design decisions

- **One engine for the page and the command line.** Both give the same answer for the same file, and the engine can be tested without a browser.
- **No server.** A saga can describe an unreleased design, so it stays on your machine. The page is static files, and its security policy blocks requests from its script.
- **No clock and no randomness.** A run is decided by the saga and the plan alone, so a link or a `--plan` always replays the same run.
- **Search by number of failures, fewest first.** The first plan found for a rule is then the shortest one, and the result can say exactly which levels were covered.
- **A failure is only added after the last one in the run.** Each combination is tried once, which keeps the run count honest and small.
- **A run limit, and a coverage sentence with every result.** The search cannot run away, and "no rule broke" is never shown without how much was tried.
- **Unknown keys are errors.** A misspelt `idempotent` would otherwise turn a protection off without a word.
- **A fix is tested before it is shown.** It must stop the plan in front of you, and the whole search is run again with it, so a fix that breaks the rule another way is shown as such.
- **Fix edits change the text, not a rebuilt file.** Comments and layout in your saga survive.
- **The second saga runs whole inside one gap.** That finds dirty reads within the default limits. Full step-by-step interleaving is left out and listed under [Limits](#limits).

## Quick start

On the page, pick a sample, press **Find failures**, choose a broken rule and step through it. Each suggested fix has already been tried. **Apply and run again** changes your saga and compares the results. **Save as file** downloads the saga in the box as a YAML file. The file is made in your browser. **Copy link to this run** gives a link that replays the same run.

On the command line you need git, npm and Node 20 or newer. `npm ci` also builds the tool into `dist/`:

```bash
git clone https://github.com/ragnar-lothbrok/sagabreak.git
cd sagabreak
npm ci
node dist/cli.js check samples/wallet.yaml --fixes
```

```
Wallet transfer
Explored 1,352 runs: every combination of up to 3 failures.

BROKEN  no-money-made-or-lost: asha.balance + ben.balance == 120
        shortest: give-to-ben: answer lost
        ends with: asha.balance is 100, ben.balance is 50
        broke in 560 runs. Replay: --plan "give-to-ben:do:1=lost-reply"
        fix (retry): Keep retrying give-to-ben until it answers. This rule then held within the same limits.
        fix (outbox): Send the answer of give-to-ben through an outbox. This rule then breaks another way: give-to-ben: arrives after the next message.
BROKEN  never-stuck: saga.outcome != stuck
        shortest: give-to-ben: refused, then undo take-from-asha: service down on every try
        ends with: saga.outcome is stuck
        broke in 57 runs. Replay: --plan "give-to-ben:do:1=reject,take-from-asha:undo:1=outage"
        fix (retry): Replay the dead-letter queue. This rule then held within the same limits.

2 rules of 2 can break.
```

`check` takes `--max-faults`, `--max-runs`, `--fixes`, `--json` and `--strict`. To see one run message by message:

```bash
node dist/cli.js replay samples/wallet.yaml --plan "give-to-ben:do:1=lost-reply"
```

`replay` also exits with 1 when a rule is broken in that run, and `--json` prints the final state and every message as JSON.

Use `-` as the file to read the saga from standard input. This works for both commands:

```bash
node dist/cli.js check - < samples/wallet.yaml
```

## Check a design in CI

Keep the saga file next to your code and let the build fail when a rule can break:

```yaml
name: saga
on: [push, pull_request]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: 24 }
      - run: npx --yes github:ragnar-lothbrok/sagabreak#v0.1.0 check docs/order-saga.yaml --strict
```

| Exit code | Meaning |
| --- | --- |
| 0 | No rule broke in the runs explored, or in the run replayed |
| 1 | At least one rule broke |
| 2 | The file or the options are wrong |
| 3 | `check --strict` only: nothing broke, but the run limit stopped the search early |

## File format

YAML or JSON. Unknown keys are errors, so a typo cannot quietly turn a protection off.

```yaml
name: Wallet transfer         # optional

services:                     # each service and the data it owns
  asha: { balance: 100 }      # numbers, words, true or false
  ben:  { balance: 20 }

deadLetters: replay           # or leave (the default)
onOrchestratorCrash: resume   # the default, or forget

steps:                        # run in this order
  - id: take-from-asha
    service: asha
    do: balance -= 30         # =, += and -=; separate several with ;
    undo: balance += 30       # leave out, or write none, when there is no way back
    idempotent: true
    undoIdempotent: true
    onTimeout: undo-too

  - id: give-to-ben
    service: ben
    do: balance += 30
    idempotent: true
    retries: 3
    outbox: true
    onTimeout: wait

rules:                        # must hold when the saga has ended
  - id: no-money-made-or-lost
    then: asha.balance + ben.balance == 120
  - id: ben-paid-means-asha-charged
    when: ben.balance > 20    # optional
    then: asha.balance == 70

limits: { maxFaults: 3, maxRuns: 60000 }   # optional
```

Step settings:

| Key | Default | Meaning |
| --- | --- | --- |
| `requires` | none | A condition on the service's own fields, such as `ben.balance >= 50`. The service checks it when the message arrives and refuses the step when it is false. |
| `idempotent` | `false` | The service remembers a key per step. A repeat changes nothing and gets the first answer again. |
| `undoIdempotent` | `false` | The undo does nothing if there is no commit to undo. It also closes the key, so an idempotent step refuses a request that arrives after its undo. |
| `retries` | `2` | Extra tries after no answer, 0 to 10. |
| `undoRetries` | same as `retries` | The same for the undo. |
| `canFail` | `true` | The service may refuse for a business reason, such as a declined card. |
| `outbox` | `false` | The answer is saved in the same commit as the change, so a crash or a lost message only delays it. |
| `onTimeout` | `assume-failed` | What to do when no try got an answer. `assume-failed` undoes the earlier steps only. `undo-too` also undoes this one. `wait` puts the message in the dead-letter queue and does not guess. |

`deadLetters: replay` means that dead letters are sent again once the service is healthy. With `leave` they stay there and the saga ends as `stuck`.

`onOrchestratorCrash` says what happens after the `orchestrator-crash` failure. With `resume`, the orchestrator reads its log, finds a message without an answer and sends it again. With `forget`, its progress was only in memory: the saga ends as `stuck`, and the steps already done are not undone.

### A second saga on the same data

`other:` describes a second saga that works on the same services. It has a `name` and `steps`. Its steps take only `id`, `service`, `do`, `undo` and `requires`, because it runs without failures of its own.

```yaml
other:
  name: Ben buys a gift card
  steps:
    - id: take-from-ben
      service: ben
      do: balance -= 50
      undo: balance += 50
      requires: ben.balance >= 50
    - id: sell-card
      service: shop
      do: takings += 50; cards += 1
```

The search starts the other saga at every point between two messages of the first one, and once after the first one is over. Each time it runs from start to finish. If a step is refused, it undoes its earlier steps. Rules can read `other.outcome`, which is `completed` or `rolled_back`. `samples/spend.yaml` shows a transfer that pays Ben before it charges Asha: Ben spends the money, the charge is refused, and the undo leaves Ben at -50.

Rules can use `and`, `or`, `not`, `== != < > <= >=`, `+`, `-` and brackets. `saga.outcome` is `completed`, `rolled_back` or `stuck`. Because of that, `saga` cannot be the name of a service, and neither can `other` in a file that has an `other:` saga.

Size limits:

| What | Allowed |
| --- | --- |
| Steps | 1 to 20, and the same for the other saga |
| Services | 1 to 12 |
| Rules | 1 to 30 |
| File length | 100,000 characters |
| `maxFaults` | 0 to 6, default 3 |
| `maxRuns` | 1 to 2,000,000, default 60,000. The page stops at 200,000. |

`faults:` limits which failures are tried. The default is all of them:

| Failure | What happens |
| --- | --- |
| `reject` | The service refuses. Nothing is committed. |
| `duplicate` | The message is delivered twice. |
| `lost-reply` | The work is committed, but the answer never arrives. |
| `crash-after-commit` | The service crashes after saving and before answering. To the orchestrator this looks the same as `lost-reply`. |
| `crash-before-commit` | The service crashes before saving. |
| `delay-short` | The message arrives just after the next one has been handled. |
| `delay-long` | The message arrives after the saga has ended. |
| `outage` | The service is down for this message on every try. |
| `orchestrator-crash` | The answer arrives, but the orchestrator crashes before it writes it to its log. What happens next depends on `onOrchestratorCrash`. |

## How the search works

A run is decided entirely by the saga and the list of failures. There is no clock and no randomness, so a replay always gives the same result. The search first runs the saga with no failure, then with every single failure, then every pair, and so on up to `maxFaults`. "Shortest" means the fewest failures, then the fewest messages handled.

When the file has an `other:` saga, each of those runs is repeated with the other saga started at each point it could start. In a plan this is written like a failure, as `charge-asha:do:1=other-starts`, and means "just before this message". It does not count as a failure.

A fix is suggested only if it stops the sequence you are looking at. The whole search is then repeated with the fix in place, and the result says if the rule still breaks another way.

The engine in `src/engine` has no page code in it. After a build it is a single file, `dist/engine.js`. Its functions are listed in the [engine reference](https://ragnar-lothbrok.github.io/sagabreak/docs/engine.html).

## What is real and what is a model

Nothing here talks to a real queue, database or payment service. The services, the orchestrator, the dead-letter queue and the failures are all simulated in memory. The samples use invented names and numbers. The page has no server side: the search runs in your browser.

## Limits

**No failure found is not proof.** It means that no rule broke in the runs that were counted, on the model you wrote. If your real service behaves differently from the model, the result does not apply to it. Every result says how many runs were explored and whether the search stopped early.

What the model leaves out in this version:

- Two sagas taking turns. The second saga runs start to finish inside one gap of the first, with no failures of its own. Anomalies that need both sagas to be part way through at the same time, or more than two sagas, are not found.
- Choreography. Only sagas with a central orchestrator are covered.
- Orchestrator crashes at other moments. The crash modelled is the one between getting an answer and logging it. With `resume` it has the same effect on the data as `duplicate`. A crash before a message is sent changes nothing in this model, and a log that is itself lost or damaged is not modelled.
- Steps in parallel, branches and time limits measured in seconds.
- Failures during a dead-letter replay. The replay is assumed to get an answer.
- Every possible delay. A late message arrives at one of the two moments listed above.
- Rules about the middle of a saga. Rules are checked at the end, after any late messages.

An outbox answer is assumed to arrive before the orchestrator gives up.

## Decisions made for the owner to confirm

These were product choices made while building the orchestrator crash and the second saga. Each is easy to change.

| Decision | Chosen | Why, and the other option |
| --- | --- | --- |
| Default for `onOrchestratorCrash` | `resume` | Files written before this key existed keep their meaning, since the earlier model assumed a durable log. The other option, `forget`, would make every existing saga report `stuck`. |
| `orchestrator-crash` in the default failure list | On | The tool is meant to try every failure it knows. Existing files explore a quarter to a third more runs, and the fixed samples still pass. The other option is to make it opt-in through `faults:`. |
| How much interleaving for the second saga | It runs whole, inside one gap of the first saga, without failures of its own | This finds dirty reads and keeps the search small enough for the default limits. Full step-by-step interleaving of two sagas, each with failures, is not built. |
| Where the second saga runs when a plan does not say | After the first saga is over, before any long-delayed message arrives | It is the plain "one after the other" case, so a rule that breaks there is a problem with the rule or the steps and not with timing. |
| Key and word names | `other:`, `other.outcome`, `requires`, `other-starts` in a plan | Short and plain. `other` stays a legal service name in files without an `other:` saga. |
| What `requires` may read | Only fields of the step's own service | A service cannot check another service's database in one commit. |
| Keys allowed in the other saga's steps | `id`, `service`, `do`, `undo`, `requires` | Retry and idempotency settings would have no effect there, and unknown keys are errors everywhere else. |
| Name of the saved file | The saga's `name` in lower case with dashes, ending in `.yaml`; `saga.yaml` when there is no name | Nothing is stored by the page. The browser's own download does the saving. |

## Sources

- Hector Garcia-Molina and Kenneth Salem, [Sagas](https://doi.org/10.1145/38713.38742), SIGMOD 1987: the saga and its compensating transactions.
- Microsoft Azure Architecture Center, [Saga](https://learn.microsoft.com/en-us/azure/architecture/patterns/saga): orchestration, why steps that cannot be undone belong after those that can, and the data anomalies between sagas that run at the same time. [Compensating Transaction](https://learn.microsoft.com/en-us/azure/architecture/patterns/compensating-transaction): compensations can fail and should be safe to repeat.
- Chris Richardson, microservices.io: [Saga](https://microservices.io/patterns/data/saga.html), [Idempotent Consumer](https://microservices.io/patterns/communication-style/idempotent-consumer.html), [Transactional Outbox](https://microservices.io/patterns/data/transactional-outbox.html).
- Amazon SQS: [at-least-once delivery](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/standard-queues-at-least-once-delivery.html) and [dead-letter queues](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-dead-letter-queues.html).

## Project layout

| Path | What is in it |
| --- | --- |
| `src/engine/` | The simulator, the search, the fix suggestions and the file format. No page or Node code. |
| `src/cli.ts` | The command line. |
| `src/web/` | The page: playback, sequence diagram and links. |
| `samples/` | Four broken sagas and a fixed version of each. |
| `test/` | Tests, run with Node's own test runner. |
| `docs/` | The docs pages, plain HTML and CSS. The build copies them next to the page. |
| `build.mjs` | Builds `dist/engine.js`, `dist/cli.js` and `dist/site/`. |

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run dev
```

`npm test` needs Node 24, which runs TypeScript directly. `npm run dev` serves the page on port 5196 of your own machine, and the `PORT` variable changes the port. There is nothing else to configure.

To change something, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

MIT. See [LICENSE](LICENSE).
