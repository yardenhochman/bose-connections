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
| 10 | Android: release check on the table, a deferred read no longer lost, model-level deadlines, contract error texts, a cut-short acknowledgement verified by reading (as Python), last overview and its age one value, permission denial said, dead code and the duplicate app name removed | `MachinesTest`, `TileModelTest`, `CoreTest`; `ContractTiming` ties Java timing to the contract |
| 11 | Dashboard: one `request()` with named deadlines (a timed-out switch now says so), Save devices as a machine (6c), cups settled on adoption not in render, a late cached read never overrides live state, cancelled drags end, cancel refusals said, one role-word and request-id helper, dead code removed | `web_machines.cjs` (271 checks), GUI fixtures |
| 12 | Review fixes: a noise timeout says "Controller timed out" (Mac, popup), Mac re-reads after a Refresh during a read; GUI fixtures wait for requests instead of fixed sleeps and survive midnight | fixtures 3/3 under load |

## Backlog

Ordered by value. Each has its reason for not being done in this run.

- **Dashboard: two render paths.** `renderCups`/`renderStateCups`, `renderDevices`/`renderStateDevices`,
  `renderControllers`/`renderStateControllers`, `headerStatus`/`stateHeader` draw the same screen from the overview
  (Android in-app page, older controllers) and from `/api/state`. One view model fed by both would halve the render
  code. Large, touches every GUI fixture; next round.
- **Status line ownership.** Dashboard `message()` and popup `notice` have many writers. The scheduler serializes
  changes, so late replies no longer race in practice; a notice machine (source + expiry, like the Mac's 8 s / 30 s)
  would make the rule explicit. The dashboard's line never expires: a product call (pending).
- **Device kind icons.** `deviceIcon` (web) and `kindOf` (QML) classify names with different regexes and fallbacks;
  one table would make them agree. Which icon a TV or tablet gets is a design call (pending).
- **Shared protocol fixtures.** Raw packet layouts (`parse_list`, `parse_info`, `parse_noise`, command bytes) are
  checked separately in Python and Java; one byte fixture file run by both would guard the port. Java's default
  request timeout (5 s) and redial policy differ from Python's (4 s, EBUSY retries) on purpose for Android radios.
- **`error_key` word rules in the contract.** The free-text rules for peer replies could be contract rows run by Python
  and Java (`Switcher.Fail`).
- **Popup on `/api/overview`** and **Mac interaction flags**: left on purpose (state-machines.md 6 and Backlog).
- **`build_android.py` defaults to platform android-35**, which this PC's SDK lacks (android-36 is installed): pass
  `--platform android-36` or change the default when the next release is built.
- **Checked, not a defect:** Android relay status polls wait only for the per-action Bluetooth lock (seconds), not
  the 150 s switch lock, so a switch does not starve peers.
