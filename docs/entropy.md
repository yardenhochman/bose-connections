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
| 13 | Popup and Mac menu Use here posted `/api/switch` (accepted-only reply) since 71f6ffa: now the contract's `api.switch.path` (`?wait=1`), as is the dashboard overview | contract test posts the contract path (failed before) |
| 14 | Protocol byte fixtures run by Python and Java; `error_words` (peer-text rules) in the contract; `reply_key` the one reading of a failed change reply | `tests/protocol-fixtures.json`, `ErrorKeys` |
| 15 | `Hub.set_noise`: a noise change verified without a device read reaches `/api/state`; one BlueZ `Connected` read; named relay timeouts; `configure.py` names controllers by `LABELS`; Android tile labels from `Switcher.LABELS` | red → green test, `SingleSources` |
| 16 | Request deadlines and the noise gap in `machine-tables.json` `timing` | `FrontEndTiming` (every port) |
| 17 | Dashboard: one view model (`viewFromOverview`/`viewFromSnapshot`) and one renderer per region for both state sources | `web_machines.cjs` (301 checks), screenshots identical |
| 18 | CI runs every port (JDK, node, Qt6 QML, GUI fixtures, macOS); a missing tool fails instead of skipping | `Toolchain` (`BOSE_REQUIRE_ALL`) |
| 19 | Device kind: one rule table (`device_kinds`) run by the dashboard and the popup; "Headphones" was a phone in both; the dashboard's snapshot-only classes follow the mode | `web_machines.cjs`, `bose_model.qml` run the table |
| 20 | Private state directory defined once (`controller.STATE_DIR`; three scripts spelled it, one via `XDG_STATE_HOME`) | `test_state_directory_is_defined_once` (3 → 1) |
| 21 | Unused imports removed (`urllib.request`, `socket`); unreferenced-definition scan of Python, JS, QML, Java and ObjC found only framework callbacks | `test_no_unused_imports` |

## Backlog

Ordered by value. Each has its reason for not being done in this run.

- **Status line ownership.** Dashboard `message()` and popup `notice` have many writers. The scheduler serializes
  changes, so late replies no longer race in practice; a notice machine (source + expiry, like the Mac's 8 s / 30 s)
  would make the rule explicit. The dashboard's line never expires: a product call (pending).
- **`Controller` width (pending, major).** 688 lines, 57 public methods; they form one call graph around the headset
  (overview → override → switch → release), with config/cache and relay at the edges. A switch-runner split would move
  about 114 test references and the `tests/fakeworld.py` patch points; worth it only with the next feature that needs a
  second switch caller. Until then `Handler` stays HTTP-only and every rule stays on `Controller` (architecture.md).
- **Hardware polling loops** (`Audio.repair`, `ensure_flowing`, `page_until_linked`, `await_sink`): each differs in exit
  (return False, raise with a contract key, wake on a PipeWire event); one `wait_until` would hide less than it costs.
- **Popup on `/api/overview`** and **Mac interaction flags**: left on purpose (state-machines.md 6 and Backlog).
- **`build_android.py` defaults to platform android-35**; a missing platform now fails listing the installed ones.
  Change the default when the next release is built.
- **Checked, not a defect:** Android relay status polls wait only for the per-action Bluetooth lock (seconds), not
  the 150 s switch lock, so a switch does not starve peers.

## Pending product decisions

Logged, not asked; the code keeps today's behaviour until decided.

- **Dashboard status line expiry.** The popup and Mac menu clear their notice (Mac: 8 s, 30 s for errors); the
  dashboard's line stays until the next message. Expire it like the Mac, or keep it?
- **Device-kind icon for unknown names.** `deviceIcon` (web) and `kindOf` (QML) disagree on fallbacks; which icon a
  TV, tablet or unnamed device gets decides the shared table.
- **"No controller" refusal wording.** Python says "No controller can perform this change while retaining access…" and
  "No controller can read the headset"; Android says "…make this change while retaining access" and "No controller
  could read the headset". The keys are the same (`keep_one`, `unreachable`); only the detail line differs. Pick one.

## Convergence check (2026-11-30)

| Done-when item | Evidence |
|---|---|
| One authoritative implementation per core concept | architecture.md "Who owns what": every concept has one source; ports mirror JSON tables (contract, machine tables, protocol fixtures) and run them |
| Each core module has a clear job and public interface | architecture.md "Python modules"; front ends split a pure model (`machines` block, `BoseModel`, `TileModel`/`Machines`, `Machines.h`) from the view; `Controller` width is the one open item (Backlog) |
| No unexplained duplicates | per-language copies are D1 (deliberate, test-compared); scans in rounds 1–21 found no other duplicate meaning |
| No cycles between core modules | `Layers` (Python); front ends are separate programs speaking HTTP |
| Logic decoupled from UI, storage, frameworks, devices | front-end machines run without DOM/Qt/Android/AppKit (`web_machines.cjs`, `bose_model.qml`, `MachinesTest`); controller logic runs on `tests/fakeworld.py` with no Bluetooth, D-Bus or PipeWire |
| Settled conventions guarded | `tests/test_architecture.py` (layers, single sources, error keys, words, timing, toolchain, unused imports), contract and table tests, CI with `BOSE_REQUIRE_ALL` |
| Features, data and contracts preserved | full suite, GUI fixtures with identical screenshots, Mac tests, CI on every merge |

| Area | State |
|---|---|
| UI and design system | one view model per dashboard; shared words, timing and device kinds; icon fallback pending |
| Business logic, domain | switch contract and machine tables; `Hub`/`Operation` |
| APIs, data contracts | `switch-contract.json` (paths, texts, timing, error words); `/api/state` spec in state-machine.md |
| State, data flow | state-machines.md inventory, every machine explicit or left with a reason |
| Data access, caching | headset authoritative; `snapshot.json` display cache only |
| Config, env vars | roles normalized at the boundary; ports, range, channel, state dir defined once |
| Errors, retries | contract keys, `Refused`, `reply_key`; retry hints only where a tap retries |
| Logging | one `bose.switch` line per request; one redaction filter |
| Permissions, auth | mesh bearer token checked once (`hmac.compare_digest`), Tailscale range once |
| Naming, directories | flat by platform (`web/`, `linux/`, `android/`, `mac/`); no move needed |
| Utilities, shared infra | one request helper per front end; one BlueZ path builder |
| Tests, build, tooling | every port in CI; a missing tool fails; build script names installed platforms |

Remaining items are product calls (Pending, above) or the `Controller` split (major, pending). High-value cleanup has
converged for this run.
