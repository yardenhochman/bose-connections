# Architecture: modules, ownership, conventions

The map an agent reads before changing code. [state-machine.md](state-machine.md) is the hub's connection spec,
[state-machines.md](state-machines.md) the inventory of every phase machine, [entropy.md](entropy.md) the progress
log and backlog of the cleanup that produced this file. `tests/test_architecture.py` enforces the rules marked
**(guarded)**.

## Who owns what

| Concept | Authoritative source | Mirrors (kept equal by a test) |
|---|---|---|
| Saved devices, connections, ANC | the headset; every controller re-reads it | `snapshot.json` per controller: display cache only |
| NC700 packets, layouts, product id | `protocol.py` (`Client`) | `android/Core.java` (direct Bluetooth) |
| Reconciled view, operation phase | `statemachine.py` (`Hub`, `Operation`, `TRANSITIONS`) | — |
| Switch algorithm (which step runs when) | `controller.py` `Controller.switch` | `android/Switcher.java`, both run `tests/switch-contract.json` scenarios |
| Switch texts, sources, labels, deadline | `tests/switch-contract.json` | `controller.MESSAGES`/`SOURCES`, `statemachine.LABELS`/`STEPS`, `Switcher`, `web/app.js` `MSG`, `BoseModel.messages` |
| Front-end input machines (interact, noiser, intents, schedule) | `tests/machine-tables.json` | `web/app.js`, `linux/BoseModel.qml`, `android/Machines.java`, `mac/Machines.h` |
| NC700 byte layouts (test cases) | `tests/protocol-fixtures.json` | run by `protocol.py` and `android/Core.java` tests |
| Device kind (icon) from role and name | `tests/machine-tables.json` `device_kinds` | `web/app.js` `iconOf`, `BoseModel.kindFor` |
| Private state directory | `controller.STATE_DIR` (guarded) | `configure.py`, `install_mac.py`, `build_android.py` import it |
| Request deadlines, noise gap | `tests/machine-tables.json` `timing` | every front end (guarded: `FrontEndTiming`) |
| Peer error words → contract key | contract `error_words` | `controller.error_key` |
| Roles (role → device address) | each controller's private `config.json`, normalized upper-case on load and on `POST /api/roles` | not synchronized between controllers (README) |
| Role set and labels | `statemachine.LABELS` (`ROLES`) | contract `labels` |

The front ends are native per platform (browser, Qt Quick, Android, AppKit), so each machine exists once per
language. That duplication is deliberate; the JSON tables are the single source and every port runs them.

## Python modules and dependency direction (guarded)

```
configure.py ──► controller.py ──► statemachine.py
                     │
                     └──────────► protocol.py
```

- `protocol.py`: bytes to and from the headset. No knowledge of roles, peers or HTTP.
- `statemachine.py`: the model every front end renders (`GET /api/state`), the operation record, BlueZ/PipeWire
  watchers, the read cadence, and the shared vocabulary (`LABELS`, `ROLES`, `redact`, `config_roles`). It imports no
  local module.
- `controller.py`: the controller process. `Controller` routes a change to the headset (local) or a peer (relay),
  runs the switch algorithm, and owns config and cache; `Audio` wraps BlueZ and PipeWire on the Linux PC;
  `Handler` is HTTP only and delegates every rule to `Controller`.

## Conventions

- **Redaction (guarded):** text that may hold a Bluetooth address goes through `statemachine.redact`. Every
  `bose.timing` line is redacted by the logger's filter, so callers log raw values.
- **Roles (guarded):** `Controller.config['roles']` is always upper-case; read it directly (`own_address()` for this
  controller's own). Never `config.get('roles', …)` or ad-hoc `.upper()` on role values.
- **Product id (guarded):** only `protocol.Client.identify` checks it.
- **BlueZ paths (guarded):** `bluez_adapter` / `bluez_device` validate and build them.
- **Errors:** a switch failure carries a contract key (`SwitchError`); `error_key` maps free text only for replies
  from peers and older builds, whose errors arrive as text. `error_reply` builds every refusal.
- **Change replies:** `reply_key` is the one reading of a failed change reply (switch loop, release, contract result).
- **Dashboard rendering:** `web/app.js` renders a view model built by `viewFromOverview` (GET /api/overview) or
  `viewFromSnapshot` (GET /api/state). A new visible difference between the modes is a view-model field, never a
  second renderer.
- **macOS threading:** methods that touch IOBluetooth carry `@main_thread_on_mac`.

## Decisions

- **D1 (2026-11-30) Contract mirrors stay copies.** Python, Java, ObjC, JS and QML each keep their copy of the
  contract texts; tests compare them with `tests/switch-contract.json`. Loading the JSON at runtime would make `tests/`
  part of every install (Mac bundle, APK) for no behavioural gain.
- **D2 (2026-11-30) Roles normalized at the boundary.** Addresses are upper-cased when a config is loaded and when
  roles are saved, instead of at each comparison. Lower-case roles in an old config now match headset reads.
- **D3 (2026-11-30) One logger filter redacts.** Replaces nine hand-written `MAC_TEXT.sub` calls; a new log line
  cannot leak an address by forgetting it.
