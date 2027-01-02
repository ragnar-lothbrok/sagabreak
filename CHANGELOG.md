# Changelog

## Not released yet

- Steps at the same time: `after` with one or several steps, joins, and `when` for steps that are not always needed, in both styles.
- Up to three other sagas: `other` as a list with an `id` each, `steps: same` for a copy, and `style` for each of them. Files with one `other` saga work as before.
- Failures during a dead-letter replay. Files with `deadLetters: replay` explore more runs than before.
- `delay-any`: a message that arrives any number of messages later. Only tried when `faults:` lists it.
- The page can open a saga file.
- Time in seconds: `takes`, `waits`, `pause`, `outboxTakes`, `timeLimit`, and `saga.seconds` in rules. In a choreography the time limit is a watchdog.
- A second saga can take turns with the first, message by message, and fail too.
- Sagas without an orchestrator: `style: choreography`.
- Rules that are checked after every commit: `check: always`.
- A new look, with light and dark themes, and a run of tiles that shows what each step has been through.

## 0.1.0

- First version: orchestrated sagas, nine kinds of failure, a second saga in one gap of the first, tested fixes, playback and a command line.
