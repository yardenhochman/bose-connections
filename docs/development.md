# Development and tests

```sh
python3 -m unittest discover -s tests -v
npm install && npm run test:gui
```

The tests use simulated transports and have no hardware side effects. CI runs all of them on Python 3.12 and 3.13,
plus the GUI fixtures and a macOS job. A suite whose tool is missing (Node, `qml6`, a JDK, macOS) skips; with
`BOSE_REQUIRE_ALL=1` it fails instead.

## Python suites

- `tests/test_service.py` starts the controller process on a random loopback port (Linux): no idle wake-ups, Ctrl-C, and
  the Mac helper ending with its parent.
- `tests/test_state_machine.py` drives the state machine through `tests/fakeworld.py`: a simulated headset, BlueZ
  link and PipeWire sink shared by three real controllers on a fake clock. It covers every transition, the
  long-poll, the watchers' parsing and restarts, and `?wait=1`.
- `python3 tests/smoke_switch.py` runs the real HTTP server on a random loopback port over that world and prints the
  step timings.
- Seventeen tests run `/api/switch` through every scenario in
  [`tests/switch-contract.json`](../tests/switch-contract.json), with and without the Linux sink step and relayed
  through an Android-shaped phone, with a fake clock and a fake `Audio`. They check texts, connect counts, the final
  slots, the default sink and the single `bose.switch` log line.
- `tests/test_architecture.py` enforces the module and naming rules of [architecture.md](architecture.md).
- The protocol and controller tests cover packet fragmentation, rejected commands, slot and anchor protection,
  mutation verification, ambiguous-command handling, private cache persistence, ANC handling and avoiding competing
  background connections.

## Front-end contract suites

- `tests/test_omarchy_contract.py` runs `tests/bose_model.qml` offscreen
  (`QT_QPA_PLATFORM=offscreen QML_XHR_ALLOW_FILE_READ=1 qml6 tests/bose_model.qml`). It drives the Omarchy popup
  model through the same scenarios, the shared machine tables and the queued-input cases, and is skipped when `qml6`
  is missing.
- `QT_QPA_PLATFORM=offscreen qml6 tests/render_popup.qml -- <folder>` renders the popup's in-flight and queued looks,
  light and dark, to PNG files.
- `tests/web_machines.cjs` (run by `tests/test_web_machines.py`, skipped without Node) checks the transition tables
  of the dashboard's machines block in `web/app.js` ([state-machines.md](state-machines.md)). The noise writer,
  intent queue and scheduler tables live in `tests/machine-tables.json`, and both this check and the popup harness
  run them.
- `tests/test_android_contract.py` compiles the Android sources with test-only `org.json` and Android stand-ins and
  runs the switcher against every contract scenario, the shared machine tables, the tile model, the Bluetooth core
  and the protocol fixtures (`tests/protocol-fixtures.json`, also run against `protocol.py`).
- `tests/test_mac_contract.py` checks `mac/Launcher.m` against the contract on any OS and, on macOS, compiles and
  runs `tests/mac/MachinesTest.m`.

## GUI tests (`npm run test:gui`)

Install the Node dependencies (`npm install`) and Chromium, then run `npm run test:gui` (headless). Without
`BOSE_URL`, the page is served from this checkout's `web/`, so no controller needs to run. Set `BOSE_URL` to test a
running controller's copy, and `CHROMIUM_PATH` if needed.

The runner intercepts API responses with synthetic data and sends no connection changes. It checks:

- the mobile and desktop layouts, settings and the replacement dialog;
- Use here through every contract scenario: pending text before the reply, final texts, Replace offers, the replace
  payload, the Mac popover source and the Android `switchHere` bridge;
- a scripted `GET /api/state` long-poll driving the shared-state page: chips, step timings, result, auto-clear, Try
  again, the choose phase and cancel, Move-to targets, unreachable reasons and the popover (captures in
  `artifacts/state/`);
- instant input: taps queued during a change, a switch and a noise write, a held slider, cancel, revert of a failed
  queued change, and a failure if more than one `/api/override` or `/api/switch` request is ever open (captures in
  `artifacts/pending/`). Every other run answers `/api/state` with 404, which also covers the fallback to overview
  polling.

Screenshots go to the ignored `artifacts/` folder (`BOSE_ARTIFACTS` overrides it).

## README screenshots

The web captures come from the GUI runner at 2x:

```sh
BOSE_ARTIFACTS=/tmp/shots SCREENSHOT_SCALE=2 npm run test:gui
```

`docs/screenshots/phone-light.png`, `phone-dark.png` and `mac-popover.png` are `phone-light.png`, `phone-dark.png`
and `popover-light.png` from that folder; `desktop.png` is `desktop-light.png`. The desktop and popover captures are
trimmed to their content with a white border (`magick <in> -fuzz 2% -trim +repage -bordercolor white -border 48`, 28
for the popover). The Omarchy popup is rendered offscreen at `QT_SCALE_FACTOR=2` from a copy of
`tests/render_popup.qml` reduced to one idle scene (both slots connected, battery 81 %, level 7) at width 420. All
are reduced to 256 colours (`magick <in> -dither None -colors 256 PNG8:<out>`).

The Android dialog and tile captures come from a phone; `python3 build_android.py --preview` builds a debuggable APK
for emulator captures.

The design system is described in [DESIGN.md](../DESIGN.md).
