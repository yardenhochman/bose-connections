# Bose Connections

Bose Connections is a dashboard for owners of the **Bose Noise Cancelling Headphones 700** who move the headset
between their own PC, Mac and Android phone: it shows which devices hold the headset's two Bluetooth slots and moves
the headset to the device in your hand with one tap.

It is an independent community project, not affiliated with Bose, and supports no other Bose model.

## What it does

- **Use here**: one tap moves the headset to the device you are holding and reports whether it worked. When both
  slots are busy, it asks which device to replace instead of guessing.
- **Both slots at a glance**: the two connected devices, the other saved devices, battery, and a Connect or
  Disconnect button for each.
- **Noise cancellation**: levels 0–10 and Off with an on/off switch, read back from the headset. The slider applies when you let go;
  during a switch the chosen level shows at once and applies when the switch ends.
- **Only confirmed state**: a change shows as pending at once and settles only when the headset confirms it; a failed
  or unconfirmed change reverts to the verified state. Pending and queued changes look different from verified ones.
- **Last-known list first**: the saved devices appear at once from the last read, then a live read refreshes them.
- **Taps never wait**: a tap during another change is queued and runs when that change ends; the latest tap wins,
  and tapping the same control again cancels it. The headset still gets one change at a time.
- **Runs where you are**: a web dashboard on Linux and macOS, a macOS menu-bar popover, an Omarchy top-bar popup,
  and an Android app with a Quick Settings tile. The dashboard follows the system's light or dark setting; the
  Omarchy popup uses the active Omarchy theme's colours.
- **Optional relay over Tailscale**: a computer without a headset link sends its request through another of your
  controllers that has one.

## Screenshots

The dashboard, popover and popup captures use synthetic devices. In the Android captures, device and network names
are anonymized and unrelated phone content is removed.

<table>
  <tr>
    <th>Phone, light</th><th>Phone, dark</th><th>Desktop</th>
  </tr>
  <tr>
    <td><img src="docs/screenshots/phone-light.png" width="260" alt="Web dashboard in the phone layout, light theme: Use here button, two connected slot cards, noise cancellation switch and slider, saved devices"></td>
    <td><img src="docs/screenshots/phone-dark.png" width="260" alt="Web dashboard in the phone layout, dark theme"></td>
    <td><img src="docs/screenshots/desktop.png" width="420" alt="Web dashboard in the desktop layout with slot cards and noise cancellation beside the saved devices list"></td>
  </tr>
  <tr>
    <th>Android dialog, light</th><th>Android dialog, dark</th><th>Android Quick Settings tile</th>
  </tr>
  <tr>
    <td><img src="docs/screenshots/quick-settings-light.png" width="260" alt="Native Android Quick Settings dialog, light theme, with slot cards, ANC controls and saved devices"></td>
    <td><img src="docs/screenshots/quick-settings-dark.png" width="260" alt="Native Android Quick Settings dialog, dark theme"></td>
    <td><img src="docs/screenshots/tile.png" width="260" alt="Quick Settings panel with the Bose tile showing 2 of 2 connected and ANC 7"></td>
  </tr>
  <tr>
    <th>Omarchy popup</th><th>macOS menu-bar popover</th><th></th>
  </tr>
  <tr>
    <td><img src="docs/screenshots/omarchy-popup.png" width="260" alt="Omarchy top-bar popup in the Tokyo Night theme: Use here, slot cards, noise cancellation, saved devices and Open dashboard"></td>
    <td><img src="docs/screenshots/mac-popover.png" width="260" alt="Compact macOS menu-bar popover with Use here, slot cards, ANC controls and saved devices"></td>
    <td></td>
  </tr>
</table>

## Status: experimental

Verified on one NC700 running firmware 1.8.2:

- macOS: reading the headset, disconnect and reconnect.
- Linux: direct reads; disconnecting and reconnecting the phone; ANC levels 9 and 10.
- Android: the app builds and installs, the Quick Settings tile registers, and the dialog looks right on Samsung
  Android.

Not yet proven: Android direct Bluetooth and its recovery, relay recovery (switching through the relay has worked,
but repeated recovery checks were inconsistent), recovery after sleep or reboot, and automatic controller retention.
Dated test results are in [CHANGELOG.md](CHANGELOG.md).

## Requirements

| Part | Needs |
| --- | --- |
| Headset | Bose Noise Cancelling Headphones 700, already paired in the system Bluetooth settings of each controller |
| Linux controller | Python 3.12+, BlueZ with RFCOMM, `busctl` (systemd), `gdbus` for the link watcher (`dbus-monitor` or `busctl monitor` as fallbacks); `pactl` (PipeWire) to move PC audio to the headset |
| macOS controller | Python 3.12+, Xcode Command Line Tools; the installer adds PyObjC and the bundled MIT `pybmap` package to a private venv |
| Omarchy popup | Omarchy with its Quickshell plugin system, and the Linux controller running |
| Android app | Android 8+ on the phone (build target Android 15, API 35); to build: JDK 17+, Android SDK platform 35 and its build-tools, `ANDROID_HOME` set |
| Relay (optional) | Tailscale on every controller |
| Development | Python 3.12 or 3.13; optional Node, Chromium, `qml6` and a JDK for the GUI, popup and Android tests |

## Install and run

Each device that talks to the headset runs a **controller**: the PC, the Mac and the phone. Start with one.

### Linux or macOS: the dashboard

Pair the headset in your system Bluetooth settings first and note its Bluetooth address. Then create a local-only
config (replace the example address; on a Mac use `--id mac`, see the macOS section) and start the
controller:

```sh
python3 configure.py --id pc --headset AA:BB:CC:DD:EE:FF
python3 controller.py
```

Open `http://127.0.0.1:8847`. The config and cache live in `~/.local/state/bose-control/`, outside the repository;
`configure.py` never overwrites an existing config. The controller talks to the headset on RFCOMM channel 8, the
NC700's default; set `channel` in the config if your headset or firmware differs.

On Linux, preparing a connection turns on BlueZ discovery for up to 30 seconds and then restores the previous
setting, so a powered but non-connectable adapter still accepts the headset. `adapter` in the config defaults to
`hci0`.

### macOS: the menu-bar app

Create the config with `--id mac` (on a Mac, use that in place of `--id pc` above; `configure.py` refuses to
overwrite an existing config), then install:

```sh
python3 install_mac.py --config ~/.local/state/bose-control/config.json
```

This installs `~/Applications/Bose Connections.app` and a per-user LaunchAgent, `local.bose.connections`. A
headphones icon appears in the menu bar: click it for the compact popover, which opens the full dashboard, or right-click for the native menu, whose
first item, **Use on this Mac**, moves the headphones here and offers **Replace <device>** when both slots are busy.
Allow Bluetooth when macOS asks. IOBluetooth calls run on the Python main thread inside the native app, so macOS
attributes the Bluetooth permission to the app; running the controller directly over SSH is not equivalent.

### Omarchy: the top-bar popup

Start `controller.py` at login with your preferred user service. Back up your shell config, copy the whole `linux/`
folder (several QML files and a `fonts/` directory) to `~/.config/omarchy/plugins/local.bose/`, then:

```sh
omarchy plugin validate ~/.config/omarchy/plugins/local.bose
omarchy plugin enable local.bose right
```

Click the headphones icon to open the popup. **Use here** moves the headset to this PC and plays PC audio on it.
Each slot card has Disconnect; saved devices have Connect; when both slots are full you choose which device to
replace. A tap during another change is drawn with a dotted outline until it runs; the noise switch and slider apply on release,
held until a running change ends. **Open dashboard** opens the full
dashboard in a compact window (`omarchy-launch-webapp`). Colours follow the active Omarchy theme. Other Linux
desktops can use the web dashboard; there is no generic system-tray version.

### Android: the app and Quick Settings tile

```sh
python3 build_android.py
adb install -r dist/bose-connections.apk
```

This builds a release APK signed with your own key (`--preview` adds a debuggable build for emulator screenshots).
The signing material stays in your private state directory; keep it, or later updates will not install over the
app. The APK holds no credentials or headset address. There is no prebuilt release yet.

Open **Bose Connections** and allow Nearby devices and notifications. In Settings → Set up controller links, enter
the headset's Bluetooth address. For the relay, also enter the private token and the PC and Mac Tailscale addresses;
leave them empty for phone-only use. Alternatively, create a config with `configure.py --id phone` and copy it into
the app's `files/config.json` with `adb shell run-as`.

Add the **Bose** tile with the Quick Settings panel's edit button. One tap moves the headphones to the phone: the
subtitle shows "Connecting…", then "Playing on Bose 700" or the reason (with " · tap to retry"). When both slots are
busy, the tile says so and opens a compact panel that asks which device to replace (a tile cannot show two buttons);
the panel also has Connect, Disconnect, noise level and Off controls, and shares the app's private config and cached
state. Unlock the phone first. Long-press the tile to open the app.

The app runs a foreground service with a quiet notification: the relay that the PC and Mac call. It starts by itself
after a reboot, after an app update and whenever the Quick Settings panel opens, once a connection code is set.

### Optional: the Tailscale relay

With the relay, a controller that cannot reach the headset asks one that can. Use each controller's real Tailscale
IPv4 address; every address below is a placeholder:

```sh
python3 configure.py --id pc --headset AA:BB:CC:DD:EE:FF \
  --bind 100.64.0.1 --peer mac=100.64.0.2 --peer phone=100.64.0.3 \
  --role pc=11:22:33:44:55:66 --role mac=22:33:44:55:66:77 \
  --role phone=33:44:55:66:77:88
```

The first config generates a random token without printing it. Copy that config privately to the next machine and
create its config with `--token-from /private/path/config.json`, changing the ID, bind address and peer list. Keep
every config private and out of this repository. The `--role` mappings tell the controllers which saved device is
which; they can also be read from the headset's saved-device list in Settings.

The dashboard listens on loopback port **8847** with Host and Origin checks. Controllers talk to each other on port
**8848** of their Tailscale address, only from tailnet sources and only with the shared bearer token. That traffic is
plain HTTP inside Tailscale's encrypted network; there is no public server or cloud API. Never expose these ports
through public port forwarding.

## How it works

The headset is the source of truth for its saved devices and active connections. Each controller keeps a private,
timestamped `snapshot.json` so a menu can show the last-known list at once; it then reads the headset directly or
through a peer; that cache never replaces the fresh reads around a change. Every connection change reads the headset
before and after, preserves a known control device, verifies the result, and never sends an
ambiguous command a second time through another peer. A controller with no OS Bluetooth link never reports its own
device as connected, even when the headset's list still shows it, and never appears in a last-known slot. When no controller can reach the headset, the
dashboard says so and gives each controller's reason (not connected, app not running, no answer).

Noise changes are read back from the headset. A packet layout the controller does not recognise refuses the write,
and a missing acknowledgement triggers a read, never a blind repeat. Turning noise cancellation on may reset the NC700
to its maximum level, so the chosen level is written a second time only after a read confirms that reset.

Controller roles, peer addresses and the relay token live in each controller's private `config.json`. **Role and
settings edits are not synchronized**: give every controller the same role mappings and token. Snapshots can briefly
differ between refreshes; this is not a distributed database and promises no continuous connectivity. If every
controller loses the headset, reconnect one through the system Bluetooth settings or the Bose app.

Further reading:

- [docs/api.md](docs/api.md): the HTTP API (`/api/state`, `/api/switch`, `/api/override`), the switch steps, error
  keys and log lines. Read it before changing a front end or the switch flow.
- [docs/state-machine.md](docs/state-machine.md) and [docs/state-machines.md](docs/state-machines.md): the
  connection state machine and every other machine in the app, with the open backlog.
- [docs/architecture.md](docs/architecture.md): module and naming rules, enforced by `tests/test_architecture.py`.
- [DESIGN.md](DESIGN.md) and [PRODUCT.md](PRODUCT.md): the design system and product brief.

## Development

```sh
python3 -m unittest discover -s tests -v   # unit, contract and simulated-hardware tests
npm install && npm run test:gui            # dashboard in headless Chromium
```

The tests use simulated transports and never touch real hardware. Tests whose tool is missing (Node, `qml6`, a JDK,
macOS) skip; `BOSE_REQUIRE_ALL=1` makes them fail instead, as CI does on Python 3.12 and 3.13 plus a macOS job. What
each suite covers, the offscreen popup harness and how to regenerate the screenshots: [docs/development.md](docs/development.md).

## Remove

- Linux: stop your controller service; disable and remove the `local.bose` plugin.
- macOS: unload and remove `~/Library/LaunchAgents/local.bose.connections.plist`, then remove
  `~/Applications/Bose Connections.app`.
- Android: stop the relay in the controller-link settings, or uninstall the app.

Keep the private config and signing files if you plan to reinstall. The controller never deletes pairings or updates
firmware, and changes noise settings only when you ask.

## License and credits

GPL-3.0; see [LICENSE](LICENSE). The BMAP protocol references and the vendored MIT Mac transport are credited in
[THIRD_PARTY.md](THIRD_PARTY.md), with revisions in [upstream-revisions.json](upstream-revisions.json). Security
reports: [SECURITY.md](SECURITY.md).
