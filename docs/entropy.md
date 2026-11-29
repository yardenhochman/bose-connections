# Entropy reduction: progress and backlog

Started 2026-11-30 on branch `entropy-reduction`. Each round: scan, pick the lowest-complexity fix, baseline with
tests, migrate every caller, delete the old code, review, add a guard. Rules that came out of it are in
[architecture.md](architecture.md); state machines in [state-machines.md](state-machines.md).

## Progress

| Round | Change | Guard |
|---|---|---|
| 1 | Python: one `redact` (logger filter on `bose.timing`), one role set (`statemachine.LABELS`/`ROLES`), roles normalized on load and save, `POST /api/roles` rule moved from `Handler` into `Controller.save_roles`, product-id check only in `Client.identify`, BlueZ paths built and validated once, `@main_thread_on_mac` instead of two inline dispatches, `config_path` a constructor argument, one `error_reply` (busy included) and `switch_error_key` | `tests/test_architecture.py` |
| 2 | `Controller.view` builds the overview shape (was spelled out three times); `/api/diagnostics` moved out of `Handler` | tests |
| 3 | Own refusals carry their contract key (`Refused`); word matching only for text from peers and older builds | `ErrorKeys` |
| 4 | Noise fast path: a failed local write marks the local link down (the Python twin of Android's `LOCAL_OK` bug) | red → green test |
| 5 | `release_check` and input `texts` in `tests/machine-tables.json`; one pure release check per front end, run against the table | every port runs the table; `FrontEndWords` |
| 6 | Mac menu: release check on the table (caught a queued Move to refused as unreachable), deadlines per request kind (noise was 160 s), re-read after a dropped read, a failed change and a Refresh click, retry hint only where a tap retries | `MachinesTest` (142 checks on macOS) |
| 7 | Omarchy popup: release check on the table, "Setting level N…" sending cue, cancelled Save dropped, helper-down from every request, unverified noise state adopted, slider re-asserted on a refused input, named deadlines, dead signal/property removed | `bose_model.qml` (256 checks) |
| 8 | Tailscale range, ports, role set and RFCOMM channel defined once in Python (the controller's fallback channel was 2, the NC700's is 8) | `test_mesh_address_rules_are_defined_once` |
| 9 | Switch timing (resend minimum, prelude reuse, grace, poll, waits, channel) moved into the contract's `rules` | contract test |

## Backlog

Ordered by value. "Pending" items need a decision or a platform this run cannot build on.

- GUI fixture "The same tap again cancels it" is timing-sensitive (a 900 ms fake write against a screenshot): it fails
  on a loaded machine, on main too.
