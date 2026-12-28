# Controller HTTP API and switch flow

The controller's HTTP interface, the steps of a switch, its error keys and its log lines. Every front end (web
dashboard, Mac menu and popover, Omarchy popup, Android app and tile) is tested against
[`tests/switch-contract.json`](../tests/switch-contract.json), which holds the texts, reply shapes and scenarios. The
state machine behind it is specified in [state-machine.md](state-machine.md); every machine in the app is listed in
[state-machines.md](state-machines.md). Dated measurements and the incidents behind some rules are in
[CHANGELOG.md](../CHANGELOG.md).

## Ports

- Dashboard: loopback port **8847**, with Host and Origin checks.
- Mesh: the configured Tailscale IPv4 address, port **8848**, with tailnet source checks and the shared bearer
  token. HTTP is used inside Tailscale's encrypted network; there is no public server or cloud API. Do not expose
  these listeners through public port forwarding.

## Choosing a controller

Status checks do not dial disconnected PC or Mac hosts. Actions select the first eligible controller and always check
actual headset state before changing connections. The popup and the dashboard go through the same backend
protections.

## Connection state (`GET /api/state`)

The PC controller owns the connection state; front ends render it and run no switch flow of their own (code in
`statemachine.py`, the steps in `Controller.switch`). `GET /api/state?after=<seq>&wait=<s>&boot=<id>` is a
long-poll: it answers at once when `seq > after` (or without `after`), otherwise at the next change or after `wait`
seconds (at most 25). `boot` names the controller run that `after` belongs to; a restarted controller (new `boot`,
`seq` from 0) answers such a poll at once. The mesh port serves it to peers with the token.

The reply holds `seq`, `boot`, `now`, `headset` (reachable, `via`, `read_age`, battery, noise, product, and each
controller as `here` (its read is the one shown), `available`, or `offline` with a `reason`), two `slots` (a free one
is `{"state":"free"}`), the other saved `devices`, `audio` (`{sink, default}`, `null` off Linux), and `operation`
(`null` when idle).

Each device is `connected`, `disconnected`, `connecting`, `releasing` or `unknown` (with `age`, after 60 s with no
headset read and no OS evidence). The state is decided in this order:

1. A device an operation is releasing or connecting shows that state.
2. An OS "no link" for a controller's own device wins over the headset's list: this PC's BlueZ link, or a peer's
   `link:false`.
3. Otherwise the newest headset read decides. A PC BlueZ link that came up after that read counts as connected.

Inputs: overviews (every read), `local_status`, and two watchers started by the service on Linux. The BlueZ watcher
runs `gdbus monitor --system` on the headset's `Device1` (`dbus-monitor` / `busctl monitor` as fallbacks) and
re-reads `Connected` after each restart. The PipeWire watcher runs `pactl subscribe` and re-reads the sinks on each
sink, server or card event (stream events are ignored). Both restart when their child exits. Headset reads run at start, after each operation, on a BlueZ link
change, every 20 s while a client long-polled in the last 60 s (120 s otherwise), and never during an operation.

`operation`: `{id, source, target, action, phase, started_at, deadline, steps, result}`.

- `action` is `switch`, or `connect`/`disconnect` for an `/api/override`, which runs through the same one-at-a-time
  machine and shows one `connecting`/`releasing` step.
- Steps (`reading`, `choose`, `releasing`, `connecting`, `audio`) carry `state` (`pending`, `active` with `since`,
  `done`/`failed` with `seconds`) and a `label` from the contract's `steps` table.
- `result`: `{ok:true, text, seconds}` or `{ok:false, error_key, text, step, detail, seconds}`. A failed release
  reads "The Mac didn’t let go of the headphones" (`steps.release_failed`).
- A `choose` phase carries `choices: [{address, label}]`.
- A finished operation stays 8 s, or until the next tap. An unanswered `choose` ends at the 150 s deadline.

## Switch (`POST /api/switch`, Use here)

`POST /api/switch` on the loopback port moves the headset to `target` (`pc`, `mac` or `phone`; default: this
controller's own device). Body: `{"source": …, "request_id": …, "target": …, "replace": …}`.

- `source` is required and is one of the sources in the contract file (`web`, `mac-popover`, `omarchy`,
  `android-app`, …).
- `request_id` is an optional short id (`[A-Za-z0-9_-]{1,32}`), also used as the operation `id`.
- `replace` is the address of the slot to drop, sent after a busy reply or a `choose` phase.
- Other keys are refused.

The reply comes at once: `{"accepted": true, "operation": {…}, "seq": n}`. Then follow `GET /api/state`. A tap while
an operation runs gets `{"accepted": false, "operation": <the running one>}` and logs `outcome=rejected`.
`POST /api/switch/cancel` (empty body allowed) ends a `choose` phase.

`POST /api/switch?wait=1` answers when the switch ends, in the blocking reply shapes below. The Omarchy popup, the Mac
menu, the dashboard's overview mode, desk and couch controls and the contract tests use it (the Android tile runs its
own switch in the app). A second blocking tap waits for the running one, then reads afresh.

### Steps

1. **Read** (`reading`): a fresh read. On the PC, while the BlueZ watcher reports the link up, the read is skipped
   and only the sink is checked (the target is ≤ 0.5 s). Already on the target: success with no connect command.
2. **Both slots busy** and the target holds neither: keep the phone. With the phone and exactly one other device in
   the slots, that device is released (`releasing`, a verified disconnect sent once; this PC's own slot drops its
   BlueZ link). Any other pair, or the phone as target, is a `choose` phase that never guesses. With `?wait=1`, only
   sources `desk` and `couch` release (`rules.both_busy_desk`, `expect_desk`); the others get
   `{ok:false, busy:true, error_key:"busy", error, slots:[{address,label}]}`. A `replace` counts only while both slots
   are still busy and that device still holds one.
3. **Connect** (`connecting`). To this PC with a slot free, the PC first pages the headset itself (one
   `Device1.Connect`). Otherwise, or when that does not link, it connects through the same path as `/api/override`
   (local or one peer). If the connect is not confirmed, one fresh read decides:
   - connected → success;
   - target absent and a slot free → resend once, and only with at least 30 s of the deadline left;
   - full slots → a busy reply;
   - otherwise `unverified` (on the PC after paging for up to 45 s).

   Nothing is resent while a peer's reply may still be outstanding: a relay that got no answer (`transport: true`,
   including one cut off at the time left) stops the switch. A verified connect counts even after the deadline. One
   switch or connection change runs at a time per controller.
4. **Audio** (Linux PC with `pactl`). When no controller reaches the headset, or BlueZ has no link after the slot is
   confirmed, the PC pages it (`Device1.Connect` every 3 s, up to 45 s). It then waits for the headset's A2DP sink,
   recovering step by step (select A2DP, reconnect this PC's link, restart WirePlumber only while playback is
   stopped), and makes it the default sink with a read-back (retried for up to 3 s). macOS routes audio itself.
5. **Forgotten pairing (Linux PC).** If this PC's page brings the link up but the headset still refuses everything,
   including its control channel, and BlueZ logged an AVDTP refusal (111 or 13) during the attempt, the headset has
   dropped this PC's link key. Full slots look different: the headset refuses the link itself.
   - The PC first asks each peer that still reaches the headset to put it into pairing mode (`/api/action` with
     `action: "pairing"`, BMAP 4.8 START). In the same tap it then drops its stale key, pairs (just works), switches,
     and reconnects any device that pairing mode dropped.
   - Without such a peer, the reply is `forgotten` ("The headphones forgot this PC · hold their Bluetooth button until
     “Ready to connect”") within seconds, and the PC keeps scanning for up to 120 s. Once the headset answers in
     pairing mode, the PC re-pairs and runs the switch itself (`bose.switch source=repair`).
   - The PC, Mac and Android controllers all accept `pairing`, for known controller addresses only.
   - Right after pairing, the headset may send a device list that no controller accepts, drop the new PC link about
     4 s later, or refuse every profile on the new key (111). After each pairing the switch therefore runs up to
     three passes, 1.5 s apart, and pages from the PC first when the link is gone. A run that still fails ends as
     `unreachable` or `unverified`; a normal tap a few seconds later connects. Avoid back-to-back pairing cycles when
     testing.

   **Stuck adapter (Linux PC).** An absent headset is answered within about 5 s (`br-connection-page-timeout`). When
   BlueZ gives no answer to `Connect` for 15 s, this PC's Bluetooth is stuck. The switch then power-cycles the
   adapter once and pages again, unless a device is connected, a scan is running, or a user unit matching the
   config's `reset_hold_units` (a list of `systemctl --user` patterns) is active: a reset can leave another app's BLE
   scan hanging. Then, or when the reset does not help, the reply is `adapter_stuck` at once. Each case logs one
   `bose.adapter stuck` line with the reason.
6. **Deadline and replies.** One 150 s deadline (`timeout`); reads and the relay timeout are bounded by the time
   left, and the web and Omarchy clients wait 160 s. Success:
   `{ok:true, verified:true, message:"Playing on Bose 700", state:<overview>}`. Failure:
   `{ok:false, error_key, error:<contract text>, detail:<raw reason>}` with keys `unreachable`, `timeout`,
   `unverified`, `keep_one`, `no_audio`, `audio_not_moved`, `forgotten`, `adapter_stuck`.

## Connect and disconnect (`POST /api/override`)

`POST /api/override` also accepts optional `source` and `request_id` (absent = `unknown`). Its connect and disconnect
failures carry `error_key` and the contract `error` text (raw reason in `detail`); full slots give the busy reply
with `slots`. Request ids are cut to `[A-Za-z0-9_-]{1,32}` before relaying.

## Log lines

**Timing line.** Each operation (switch or connect/disconnect override) logs one line with only the steps that ran:

```
bose.timing id=k3f9a2 reading=0.50s releasing=0.90s connecting=2.50s audio=0.00s total=3.90s
```

**Switch line.** Every controller that receives a `/api/switch`, a connect/disconnect `/api/override`, or a relayed
connect/disconnect `/api/action` logs exactly one `bose.switch` line for it, with role labels only. The executing
peer's line carries the origin's `id` and `via=local`; noise changes log none. Python and Android follow the same
rule:

```
bose.switch source=web id=k3f9a2 target=PC replace=- outcome=ok via=peer:phone total=1.84s
```

`outcome` is `ok`, `busy` or `error:<key>` (`error:invalid` for a refused body); `via` is `local` or `peer:<id>`. The
relayed `/api/action` carries `source` and `request_id`, so the peer's `bose.switch` and `bose.timing` lines show the
same `id=`. Older peers ignore the extra fields; a peer drops an invalid `source` or `request_id` on `/api/action`
instead of refusing it.

## Android controller

The app and the tile share `Core.switchHere` (rules and texts in the contract file, logic in
`android/Switcher.java`). It reads the same phone+PC+Mac overview as the other changes and hands the connect to
`Core.override`'s controller choice, so it works when the phone holds no slot:

- already connected is a success with no command;
- a connect that is not confirmed is resent once after a fresh overview;
- 150 s is the deadline;
- one `bose.switch …` line per request goes to logcat tag `BoseSwitch` (roles only, no addresses).

The in-app web page reaches it as `/api/switch` through the same `Android.request` bridge as every other call, with
the controller's reply shape.

The app's foreground service is the relay that the PC and Mac call (status, switches, and `pairing` for a forgotten
PC). It listens on the Tailscale tunnel (`tun*`). Carriers give mobile data addresses from the same 100.64/10 range,
so `rmnet*` addresses never count (`android/Tailnet.java`). The phone talks to the headset on RFCOMM channel 8, like
the PC and Mac; the NC700's control UUID resolves to a different Bose service (channel 14) that never answers. Set
`channel` in the private config to override it.
