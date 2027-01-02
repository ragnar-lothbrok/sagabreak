# sagabreak

sagabreak is a saga pattern simulator for microservices. A saga is a distributed transaction split into steps, such as "reserve stock, charge the card, send the parcel", where a failed step makes the earlier ones be undone. The hard part is the failures in between: a lost reply, a duplicate message, a crash before the log is written. sagabreak injects them into a small model of your saga and shows the shortest failure that leaves your data wrong.

It is for backend developers, architects and reviewers who want to find the missing idempotency key or the wrongly ordered step before the code is written. It is a design check: it runs a model of your saga, not your services.

![sagabreak playing back a failed order saga as a row of dominoes](docs/screenshots/desktop-light.png)

Each tile is a step. It falls when the step is done, and falls back in blue when the step is undone. Dots on the top half count how often it was done, dots on the bottom half how often it was undone, and a red edge marks where a failure hit.

**[Open the page](https://ragnar-lothbrok.github.io/sagabreak/)**. Nothing to install, and nothing you type leaves your browser.

More detail is in the [docs](https://ragnar-lothbrok.github.io/sagabreak/docs/) (source in [`docs/`](docs/)): the file format, the command line and the engine module.

## Contents

[What it does](#what-it-does) · [The problem](#the-problem) · [Architecture and design](#architecture-and-design) · [Quick start](#quick-start) · [How to use it](#how-to-use-it) · [Check a design in CI](#check-a-design-in-ci) · [File format](#file-format) · [How the search works](#how-the-search-works) · [Limits](#limits) · [Development](#development)

## What it does

- Reads a saga from YAML or JSON: services with their data, steps, compensations, retry limits, and rules that must hold at the end.
- Injects nine kinds of failure: refusals, duplicates, lost answers, service crashes before and after a commit, short and long delays, outages, and an orchestrator crash.
- Covers both ways to build a saga: one orchestrator that asks each service, or a choreography in which each service reacts to the event before it.
- Runs up to three more sagas on the same data, whole in one gap or message by message, to find dirty reads and sagas that block each other.
- Runs steps at the same time and in every order, with joins, branches and steps that are left out on a condition.
- Checks rules at the end of a run, or after every commit for things that must never happen, such as "sent before paid".
- Counts seconds: slow services, how long the caller waits, pauses between tries, and a time limit or watchdog for the whole saga.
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

![Parts of sagabreak and what talks to what](docs/diagrams/architecture.svg)

There is no arrow from the browser back to GitHub Pages or to any other host. The page's content security policy starts from `default-src 'none'` and has no `connect-src`, so its script cannot send a request anywhere.

| Part | What it does | Code |
| --- | --- | --- |
| Engine | Reads the saga file, simulates one run, searches all combinations of failures, suggests and tests fixes, and words the results. No page code and no Node code. | `src/engine/` |
| Page | The text box, the rules list, playback, the sequence diagram, the fix buttons, the replay link and the save button. | `src/web/` |
| Command line | `check` and `replay`, with text or JSON output and exit codes. | `src/cli.ts` |
| Docs pages | Plain HTML and CSS, no script. | `docs/` |
| Theme | Colours, type, spacing and motion for the page and the docs. The light and dark switch is plain CSS, so nothing is stored. | `docs/theme.css` |
| Diagrams | The pictures in this README. Each `.drawio` file opens in draw.io, with an `.svg` of the same drawing next to it. | `docs/diagrams/` |
| Sample sagas | Nine broken sagas and a fixed version of each. The build puts them inside the page. | `samples/` |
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
  SAGA ||--o{ OTHER_SAGA : "others"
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
    string style
    list services
    string deadLetters
    string onOrchestratorCrash
    number timeLimit
    boolean timed
    list faults
    number maxFaults
    number maxRuns
  }
  OTHER_SAGA {
    string id
    string name
    string style
    boolean copy
    string turns
    boolean failures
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
    list after
    condition when
    number takes
    number waits
    number pause
    number outboxTakes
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
    boolean always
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
    string who
  }
  RUN {
    string outcome
    number size
    list unused
    list broken
    map moments
    list starts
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
    string commit
    boolean skipped
    number seconds
    map state
  }
  DELIVERY {
    string address
    list faults
    list guests
  }
  EXPLORATION {
    number runs
    list runsByFaults
    number maxFaults
    number maxRuns
    boolean complete
    number fullyExplored
    boolean withOther
    object otherMode
    list others
    boolean parallel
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

Both styles and all sagas share one scheduler. Each saga runs as a generator that pauses just before every message it sends. The first saga that is not over leads, and in it the first step that is running. The others send where the plan says so. `guests` lists who else could have gone first at that point, which is what the search goes through.

A `STATE_ENTRY` is one entry of a map from `service.field` to a number, a word, or true or false. A plan is a list of `PLANNED_FAULT`. An `EDIT` is one of several shapes, chosen by `set`, and uses only the fields that shape needs.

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
- **Counted time and no randomness.** A run is decided by the saga and the plan alone, so a link or a `--plan` always replays the same run.
- **Search by number of failures, fewest first.** The first plan found for a rule is then the shortest one, and the result can say exactly which levels were covered.
- **A failure is only added after the last one in the run.** Each combination is tried once, which keeps the run count honest and small.
- **A run limit, and a coverage sentence with every result.** The search cannot run away, and "no rule broke" is never shown without how much was tried.
- **Unknown keys are errors.** A misspelt `idempotent` would otherwise turn a protection off without a word.
- **A fix is tested before it is shown.** It must stop the plan in front of you, and the whole search is run again with it, so a fix that breaks the rule another way is shown as such.
- **Fix edits change the text, not a rebuilt file.** Comments and layout in your saga survive.
- **Taking turns is a choice, not the default.** Running the second saga whole finds dirty reads in a few thousand runs. Every possible order of two sagas costs many more, so you ask for it with `turns: step`.
- **A choreography uses the same file.** Only `style` changes, so one design can be checked both ways before you pick one.
- **Diagrams are drawn by a small script.** `npm run diagrams` writes the `.drawio` and the `.svg` from the same description, so they cannot differ.

## Quick start

On the page, pick a sample, press **Find failures**, choose a broken rule and step through it. Each suggested fix has already been tried. **Apply and run again** changes your saga and compares the results. **Open a file** reads a saga from your computer, and the page does not send it anywhere. **Save as file** downloads the saga in the box as a YAML file. The file is made in your browser. **Copy link to this run** gives a link that replays the same run.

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

## How to use it

![From a saga file to a tested fix](docs/diagrams/how-it-works.svg)

This walks through a design of your own, from nothing to a checked file. You can follow it on the [page](https://ragnar-lothbrok.github.io/sagabreak/) or on the command line.

**1. Write down the services and the data that matters.** Only the fields your rules will talk about. Made-up starting values are fine.

```yaml
name: Rent a bike

services:
  bikes:    { out: 0 }
  payments: { charged: 0 }
```

**2. Add the steps in the order they run.** `do` is the change, `undo` is the compensation. Describe the design as it is today, without protections you have not built.

```yaml
steps:
  - id: reserve-bike
    service: bikes
    do: out += 1
    undo: out -= 1

  - id: charge-rider
    service: payments
    do: charged += 12
    undo: charged -= 12
```

**3. Say what must be true.** Ask what a customer or an accountant would complain about.

```yaml
rules:
  - id: paid-means-bike
    when: payments.charged > 0
    then: bikes.out == 1
  - id: charged-once
    then: payments.charged <= 12
```

**4. Find failures.** Save the three parts as `bike.yaml`, then:

```bash
node dist/cli.js check bike.yaml --fixes
```

On the page, paste the text and press **Find failures**.

**5. Read the result.** Each broken rule comes with the shortest way to break it. Here `charged-once` breaks when `charge-rider` is delivered twice. Play it back on the page, or copy the `--plan` from the report:

```bash
node dist/cli.js replay bike.yaml --plan "charge-rider:do:1=duplicate"
```

**6. Fix and repeat.** Take a suggested fix, or change the design yourself, and check again. On the page, **Apply and run again** does both. Stop when every rule holds, or when you have decided that a remaining failure is acceptable.

**7. Keep the file.** Put it next to your code and [check it in CI](#check-a-design-in-ci), so a later change to the design is checked too.

Which settings to reach for:

| Your design | Write |
| --- | --- |
| A central service asks the others, one by one | Nothing, this is the default |
| Services listen to each other's events | `style: choreography` |
| A service ignores a request it has already handled | `idempotent: true`, and `undoIdempotent: true` for its undo |
| Messages are saved in the same transaction as the change | `outbox: true` |
| A step that only works if there is enough stock or money | `requires: stock.free >= 1` |
| A service may be slower than the caller waits | `takes` and `waits` on the step |
| The customer must hear within some time | `timeLimit:` and a rule on `saga.seconds` |
| Something must never happen, not even for a moment | `check: always` on the rule |
| Steps that run at the same time | `after:` with the steps they wait for |
| A step that is not always needed | `when:` with a condition |
| Another process uses the same data at the same time | An `other:` saga, with `turns: step` when both can be half done |
| Several customers go through the same saga at once | `other:` as a list, with `steps: same` |
| Someone handles the dead-letter queue | `deadLetters: replay` |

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
      - run: npx --yes github:ragnar-lothbrok/sagabreak check docs/order-saga.yaml --strict
```

This uses the latest version. Add `#` and a tag or commit to the address to pin one. Tag `v0.1.0` is older than `style`, `other`, `requires`, `check` and `onOrchestratorCrash`, and refuses files that use them.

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

steps:                        # run in this order, unless after: says otherwise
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
| `after` | the step above | The step, or the list of steps, that must be over first. See [Steps at the same time](#steps-at-the-same-time). |
| `when` | none | A condition on the fields of any service. The step is left out when it is false as its turn comes. |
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

### Choreography: no orchestrator

![The same saga, orchestrated and choreographed](docs/diagrams/two-styles.svg)

With `style: choreography` at the top of the file, nobody is in charge. The steps stay in the same order, but each service starts when it hears the event of the one before it. `samples/course.yaml` is an example.

- When a step is done, its service publishes an event, and the next service reacts.
- When a step is refused, that event travels back, and each earlier service undoes its own step.
- A service that crashes never confirms its message, so the queue delivers it again, up to `retries` more times. After that it goes to the dead letters.
- `lost-reply` means that the work was done but the event was never published. Nobody waits for an answer, so nobody notices, and the saga ends as `stuck`. An `outbox` repairs this.
- In a plan, the number in `take-fee:do:2` is the second message of that kind, which may be a redelivery or the result of a duplicate further up.

`onTimeout` is refused in the steps of a choreography and `orchestrator-crash` is never tried, because neither means anything there.

### Steps at the same time

![Steps that run at the same time](docs/diagrams/parallel-steps.svg)

Without `after`, each step waits for the one above it. With `after` you say what a step waits for. This is `samples/party-fixed.yaml`, shortened:

```yaml
steps:
  - { id: book-garden, service: garden, do: booked += 1, undo: booked -= 1 }
  - { id: hire-tent, service: tents, after: book-garden, when: garden.rain == 1, do: out += 1, undo: out -= 1 }
  - { id: book-band, service: band, after: book-garden, do: booked += 1, undo: booked -= 1 }
  - { id: order-food, service: kitchen, after: [hire-tent, book-band], do: meals += 40 }
```

- Steps that are running at the same time send their messages in every possible order.
- A step with a list waits for all of them. `after: []` starts at once. A step can only wait for steps above it.
- When one step is refused, the orchestrator starts nothing new, lets the steps that are already running finish, and then undoes what is done, newest first.
- A step whose `when` is false counts as over and is not undone later. Two steps with opposite conditions make a choice between two ways on.
- In a choreography each event goes to every service that listens for it. A refusal travels to all neighbours, each service undoes its step once, and an undo can overtake a step that is still on its way.

In a plan, `book-band:do:1=ahead.order-food` lets `order-food` send its message just before that one. In `samples/party.yaml` the food is ordered together with the band, the band says no, and the food cannot be taken back.

### More sagas on the same data

![Two sagas on the same data](docs/diagrams/two-sagas.svg)

`other:` describes another saga that works on the same services:

```yaml
other:
  name: Another traveller
  turns: step
  steps:
    - id: their-car
      service: cars
      do: free -= 1
      undo: free += 1
      requires: cars.free >= 1
```

It can also be a list of up to three, each with an `id`:

```yaml
other:
  - { id: ben, turns: step, steps: same }
  - { id: chi, turns: step, steps: same }
```

| Key | Default | Meaning |
| --- | --- | --- |
| `id` | needed in a list | Used in rules, as in `ben.outcome`, and in plans, as in `other-step.ben`. A single saga is always called `other`. |
| `name` | `Other saga`, or the id | For reports. |
| `style` | `orchestration` | `orchestration` or `choreography`, whatever the first saga uses. |
| `turns` | `whole` | `whole`: it runs from start to finish at every point between two messages of the sagas above it. `step`: they take turns, and every order of their messages is tried. |
| `failures` | `false` | With `true`, failures are injected into its messages as well. Its steps may then use every step key. Without it they take only `id`, `service`, `do`, `undo`, `requires`, `after` and `when`. |
| `steps` | needed | Written like the steps of the first saga, or `same` for a copy of them. The copy has the settings of the first saga, its own keys, and step ids such as `ben-take-fee`. |

`whole` is enough for dirty reads: `samples/spend.yaml` pays Ben before it charges Asha, Ben spends the money, the charge is refused, and the undo leaves Ben at -50. `step` also finds sagas that block each other: in `samples/trip.yaml` two travellers each take half of what the other one needs, and both give up. In `samples/circle.yaml` any two of three friends get along, and only all three together can block each other.

`step`, `failures` and every further saga need many more runs, so lower `maxFaults` if the search stops early. Rules can read `other.outcome`, or `ben.outcome` for a saga with that id. The values are those of `saga.outcome`.

### Time

Failures are not the only way to lose an answer. A service that is slower than its caller is willing to wait does the work and is not heard. `samples/slow.yaml` breaks that way with no failure at all.

| Key | Where | Default | Meaning, in seconds |
| --- | --- | --- | --- |
| `takes` | step | `1` | How long the service needs, for the step and for its undo. A repeat it recognises by its key is answered at once. |
| `waits` | step | `10` | How long the orchestrator waits before it gives up a try. In a choreography: how long before the queue delivers an unconfirmed message again. |
| `pause` | step | `0` | How long to wait between two tries. |
| `outboxTakes` | step | `0` | How much later an answer arrives when it has to come from the outbox. |
| `timeLimit` | file | none | When the time is up, no new step starts, retries stop, and the saga is undone. |

Undos have no time limit, and neither has a step with `onTimeout: wait`. In a choreography `timeLimit` is a watchdog: when nobody has heard how the saga ended, it asks every service to undo its step, up to three times. Some steps may never have run, so their undo needs `undoIdempotent`.

Steps that run at the same time are counted side by side. Rules can read `saga.seconds`, `other.seconds` and so on, such as `saga.seconds <= 120`, which finds the slowest combination of failures. Reports show seconds only when the file says something about time.

### Rules

A rule has an `id`, a `then` condition and an optional `when` condition. It is checked when the saga has ended. With `check: always` it is also checked on the starting data and after every commit:

```yaml
rules:
  - id: no-pass-before-payment
    check: always
    when: mail.passes > 0
    then: bank.paid > 0
```

One step is one commit, so the data between two changes of the same `do` is never seen. Such a rule cannot read `saga.outcome`, which does not exist yet while the saga is running.

Rules can use `and`, `or`, `not`, `== != < > <= >=`, `+`, `-` and brackets. `saga.outcome` is `completed`, `rolled_back` or `stuck`. Because of that, `saga` cannot be the name of a service, and neither can the id of another saga in the same file.

Size limits:

| What | Allowed |
| --- | --- |
| Steps | 1 to 20, and the same for each other saga |
| Services | 1 to 12 |
| Rules | 1 to 30 |
| File length | 100,000 characters |
| `maxFaults` | 0 to 6, default 3 |
| `maxRuns` | 1 to 2,000,000, default 60,000. The page stops at 200,000. |

`faults:` limits which failures are tried. The default is all of these except `delay-any`:

| Failure | What happens |
| --- | --- |
| `reject` | The service refuses. Nothing is committed. |
| `duplicate` | The message is delivered twice. |
| `lost-reply` | The work is committed, but the answer never arrives. |
| `crash-after-commit` | The service crashes after saving and before answering. To the orchestrator this looks the same as `lost-reply`. |
| `crash-before-commit` | The service crashes before saving. |
| `delay-short` | The message arrives just after the next one has been handled. |
| `delay-long` | The message arrives after the saga has ended. |
| `delay-any` | Only when `faults:` lists it. The message arrives after 2, 3, 4 and more later messages, up to the end. Each number is a run of its own. In a plan: `delay-any.3`. |
| `outage` | The service is down for this message on every try. |
| `orchestrator-crash` | The answer arrives, but the orchestrator crashes before it writes it to its log. What happens next depends on `onOrchestratorCrash`. |

## How the search works

A run is decided entirely by the saga and the list of failures. There is no randomness and no real clock, so a replay always gives the same result. The search first runs the saga with no failure, then with every single failure, then every pair, and so on up to `maxFaults`. "Shortest" means the fewest failures, then the fewest messages handled.

When the file has an `other:` saga, or steps that run at the same time, each of those runs is repeated for every order. In a plan this is written like a failure: `charge-asha:do:1=other-starts` runs all of it just before that message, and `charge-asha:do:1=other-step` sends one message of it there. With a list of sagas the id is added, as in `other-step.ben`. `ahead.order-food` lets a parallel step go first. Whatever is not placed runs after the first saga. These entries do not count as failures.

A fix is suggested only if it stops the sequence you are looking at. The whole search is then repeated with the fix in place, and the result says if the rule still breaks another way.

The engine in `src/engine` has no page code in it. After a build it is a single file, `dist/engine.js`. Its functions are listed in the [engine reference](https://ragnar-lothbrok.github.io/sagabreak/docs/engine.html).

## What is real and what is a model

Nothing here talks to a real queue, database or payment service. The services, the orchestrator, the dead-letter queue and the failures are all simulated in memory. The samples use invented names and numbers. The page has no server side: the search runs in your browser.

## Limits

**No failure found is not proof.** It means that no rule broke in the runs that were counted, on the model you wrote. If your real service behaves differently from the model, the result does not apply to it. Every result says how many runs were explored and whether the search stopped early.

What the model leaves out in this version:

- More than four sagas at once. Each one multiplies the number of orders, and four are already at the edge of what can be searched.
- Orchestrator crashes at other moments. The crash modelled is the one between getting an answer and logging it. With `resume` it has the same effect on the data as `duplicate`. A crash before a message is sent changes nothing in this model. A damaged log leaves the saga where `forget` leaves it.
- Time as a cause of a particular order. Seconds are counted, and every order is tried whether or not the seconds allow it, so a rule may break in an order that is unlikely in practice.
- Delays of every length, unless you ask for them with `delay-any`. Otherwise a late message arrives at one of two moments: just after the next message, or at the end.
- Steps that repeat or jump back. `after` only points upwards.

## Decisions made for the owner to confirm

These were product choices made while building the tool. Each is easy to change.

| Decision | Chosen | Why, and the other option |
| --- | --- | --- |
| Default for `onOrchestratorCrash` | `resume` | Files written before this key existed keep their meaning, since the earlier model assumed a durable log. The other option, `forget`, would make every existing saga report `stuck`. |
| `orchestrator-crash` in the default failure list | On | The tool is meant to try every failure it knows. Existing files explore a quarter to a third more runs, and the fixed samples still pass. The other option is to make it opt-in through `faults:`. |
| How much interleaving for the second saga by default | `turns: whole` and `failures: false` | This finds dirty reads and keeps the search small enough for the default limits. `turns: step` and `failures: true` are there for a closer look. |
| Who undoes what in a choreography | The refusal travels back one service at a time | It is the mirror image of the way forward. The other option is that every earlier service listens to every refusal. |
| A known message in a choreography | The service publishes its event again only if it never went out | Otherwise each harmless duplicate would start the later steps again. |
| Keys without effect | Refused, such as `onTimeout` in a choreography | The same reason as for unknown keys: a setting that does nothing should not look like a protection. |
| Where the second saga runs when a plan does not say | After the first saga is over, before any long-delayed message arrives | It is the plain "one after the other" case, so a rule that breaks there is a problem with the rule or the steps and not with timing. |
| Key and word names | `style`, `other:`, `turns`, `failures`, `other.outcome`, `requires`, `check: always`, and `other-starts` and `other-step` in a plan | Short and plain. `other` stays a legal service name in files without an `other:` saga. |
| Time values when a file says nothing | `takes: 1`, `waits: 10`, `pause: 0`, no limit | Every service then answers in time, so older files keep their meaning. |
| What the watchdog undoes | Every step, whether or not it ran | A watchdog that lost track of the saga cannot know which steps ran. The other option is a watchdog that reads every event. |
| What happens to running steps after a refusal | They finish, and are then undone | Their messages are already out. The other option is to undo the finished ones at once and the rest later. |
| Who undoes what when a choreography branches | The refusal goes to all neighbours, and each service undoes once | It needs no one who knows the whole saga. An undo can then overtake its step, which is a real risk of this design and worth seeing. |
| How many sagas | Three besides the first | More cannot be searched in a useful time. |
| `delay-any` in the default failure list | Off | It would multiply the runs of every file. |
| A dead letter that fails during a replay | It is replayed until it gets an answer | `deadLetters: replay` says that somebody takes care of the queue. |
| What `requires` may read | Only fields of the step's own service | A service cannot check another service's database in one commit. |
| Keys allowed in another saga's steps | `id`, `service`, `do`, `undo`, `requires`, `after`, `when`, and all of them with `failures: true` | Retry and idempotency settings have no effect as long as its messages cannot fail. |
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
| `samples/` | Nine broken sagas and a fixed version of each. |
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
npm run diagrams
```

`npm test` needs Node 24, which runs TypeScript directly. `npm run dev` serves the page on port 5196 of your own machine, and the `PORT` variable changes the port. There is nothing else to configure.

To change something, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

MIT. See [LICENSE](LICENSE).
