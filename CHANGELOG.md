# Changelog

## Not released yet

- Time in seconds: `takes`, `waits`, `pause`, `outboxTakes`, `timeLimit`, and `saga.seconds` in rules. In a choreography the time limit is a watchdog.
- A second saga can take turns with the first, message by message, and fail too.
- Sagas without an orchestrator: `style: choreography`.
- Rules that are checked after every commit: `check: always`.
- A new look, with light and dark themes, and a run of tiles that shows what each step has been through.

## 0.1.0

- First version: orchestrated sagas, nine kinds of failure, a second saga in one gap of the first, tested fixes, playback and a command line.
