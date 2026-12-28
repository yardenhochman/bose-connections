# Changelog

Dated changes, test results and incidents, newest first. The current behaviour is described in
[README.md](README.md) and [docs/api.md](docs/api.md).

## 2026-12-28

- Switching to the Linux PC no longer fails with "PC audio didn't switch" when the headphones' audio transport drops and
  returns just after connecting: the default sink is looked up and set again for up to 3 s. Seen once at 18:17 (transport
  error 0.1 s before the read-back, back 0.1 s after it; a second press worked). Reproduced with a fake sink only.

## 2026-12-27

- The dashboard reads the headset at once when it opens on old data: open to live state 3.6 s → 0.9 s (median, fake
  0.6 s read). On a Mac controller the page no longer stays on unknown states until Refresh. A hidden idle page stops
  polling.
- The Linux controller sleeps while idle: 7 → 0 timed wake-ups a second (service process; the 5 s read scheduler tick and the watchers remain). The Mac helper
  checks its parent once a second instead of five times.
- PipeWire stream events no longer spawn `pactl` reads.

## 2026-12-21

- README rewritten for first-time readers. The HTTP API and switch flow moved to [docs/api.md](docs/api.md), the test
  guide to [docs/development.md](docs/development.md), and dated results to this file. The web dashboard, macOS
  popover and Omarchy popup screenshots were captured fresh offscreen; they now show the **Use here** button.

## 2026-12-07

- **Stuck Bluetooth adapter on the Linux PC** (30fe456). Every page hung until the adapter was power-cycled, after
  which the headset linked in 2 s; what wedged it is not proven. The switch now power-cycles a stuck adapter once
  when nobody is using it, otherwise fails fast as `adapter_stuck`.

## 2026-11-30

- Dashboard overview mode: Use here waits for the result; the noise gap and deadlines come from the machine-tables
  timing (f26fe74).

## 2026-11-10

- **A controller with no OS Bluetooth link never reports its own device as connected**, neither in its stale
  `/api/status` rows nor in the overview, even when the headset's list still shows it (f931bd8). The contract also
  keeps the phone on a both-busy switch from the desk.
- PC state machine: `/api/state` long-poll and a step-by-step switch to PC, Mac or phone that is done only when audio
  flows (a1fd034). It replaced two separate switch flows that had drifted apart and left a Mac→PC tap unfinished
  that day.

## 2026-11-09

- **Forgotten pairing** (242e0f7, c906892). The PC's connection refusals between 2026-11-07 and 11-09 were the headset
  forgetting the PC's link key, not full slots: btmon showed the stored key rejected, then "Pairing Not Allowed". The
  PC now detects it and re-pairs in the same tap through a peer's pairing mode. Measured on the NC700: playing on the
  PC 21 s after the tap, phone back at 24.5 s.
- **Android 0.6** (ff1bb4b): the relay is always on (boot, update, Quick Settings panel), listens on the Tailscale
  `tun*` interface instead of the carrier's `rmnet*` CGNAT address, and reads the headset on RFCOMM channel 8.
  Verified on a Galaxy S22 Ultra: the relay came back on its own after the update; from the PC over Tailscale,
  `/api/status` read the headset in 0.3–1 s, and a `pairing` request for an unknown address was refused without
  touching the headset. Pairing mode and switching through the phone were not run, because the headphones were in
  use.
- **Android 0.7** (8714f80): redials a control channel the headset refuses right after a close. Before 0.7, one tap in four
  failed in 0.7 s, because the phone redialled the control channel 30 ms after closing it.
- **QA, normal taps** (PC dropped, phone kept, Android 0.7; e7234e3): 8 of 8 played on the PC, 3.0–10.9 s from the
  tap (median 4 s). The spread is the headset's own connect, which took 2–9.6 s to confirm.
- **QA, same-tap recovery**, started directly with the PC already re-paired (a controlled repeat, since the headset
  cannot be made to forget on purpose): 4 of 8 runs played on the PC with the phone back, in 8–24 s. The misses were
  the headset's, not a single code path: right after pairing it sent a device list that neither the PC nor the phone
  accepted, dropped the new PC link about 4 s later, or refused every profile on the new key (111). The switch now
  runs up to three passes after each pairing, and the post-repair page got a deadline the headset accepts (5c8c3d8). Back-to-back pairing cycles made it worse, so that may be the test
  itself.

## 2026-10-30

- One-tap switch (**Use here**) in the Android app, Quick Settings tile and Mac menu, routed through the peer-aware
  override path; `/api/switch` semantics and the `bose.switch` log line (a01c861, 54d424d, 5b0dcf7). Review fixes:
  real transport failures, an enforced deadline and a switch lock (772b7ec).

## 2026-10-26

- The dashboard says why the headset is unreachable; Android keeps the last-known slots (1a68a35).

## 2026-10-23

- Redesign: flat sleeve UI, instant pending states, Mac popover and a new app icon (75fd418).

## 2026-10-05

- Noise cancellation controls, the Android Quick Settings tile and faster connection switching (d6120f0); anonymized
  Android screenshots in the README (faf2ebc).

## 2026-10-04

- First public release: the dashboard, the Tailscale relay and the menu-bar controls (7ba4b65).
