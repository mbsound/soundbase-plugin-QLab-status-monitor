# QLab Status Monitor for SoundBase

A SoundBase plugin that shows what QLab is doing on a device monitoring card:

- **Standing by**: the playhead, which is the cue the next GO fires, in the
  first cell, e.g. `12 · House to half`. The card's title band reads **QLab**.
- **Running**: the cue playing now, with `(+n)` when more than one is running.
- **Playing**: lit while anything is running.
- **Cue list** and **Connected**, plus the workspace name in the detail view.

It talks to QLab 5 over QLab's own OSC interface, on TCP port 53000, and only
watches: it never sends GO, Stop or any other show-control command. QLab pushes
updates when the playhead moves, so the card follows QLab as it is operated.

## Setting up QLab

1. In QLab, open **Workspace Settings → Network** and make sure OSC access is
   on.
2. Give the passcode-less connection **View** access, or create a passcode
   with View access and enter it in SoundBase.
3. Note the Mac's IP address on the show network.

## Adding it in SoundBase

Add a **QLab Workspace** device and fill in:

| Field | |
|---|---|
| QLab IP address | the QLab Mac, e.g. `192.168.1.20` |
| OSC port | `53000` (leave it) |
| Passcode | the workspace's OSC passcode, if it has one |
| Workspace | the workspace name without `.qlab5`; only needed when several are open |

A wrong passcode or workspace name fails the device with a message saying so.
QLab not running yet, or the network dropping mid-show, does not fail it: the
card reads **Not connected**, a warning says why, and the plugin reconnects
every couple of seconds.

### Why there are no GO / Stop / Next / Back buttons

SoundBase's plugin contract (PropertyControl 1.1, `@soundbase/plugin-contract`
0.14.0) has no button type. A plugin's controls appear only in the device
settings, and an on/off control is drawn as an Off/On dropdown. Transport
controls drawn that way were not usable, so they were removed. They can come
back if SoundBase adds a button or action control type.

## Trying it without QLab

```bash
npm run fake-qlab
```

This runs a fake QLab on `127.0.0.1:53000` with five cues. Type `g` (GO), `s`
(stop), `n` (next) or `b` (back) and press Return to drive it. Point a QLab device at `127.0.0.1`.

## Development

```bash
npm install
```

```bash
npm run doctor
```

```bash
npm test
```

```bash
npm run smoke
```

```
soundbase-plugin.json   manifest: product, card layout, config fields, state keys
adapter.js              the monitoring adapter: card state, reconnect
driver/osc.js           OSC 1.0 encode/decode and SLIP framing
driver/qlab-client.js   QLab TCP client: workspace connect, replies, /update pushes
driver/fake-qlab.js     a fake QLab for tests and npm run fake-qlab
main.js                 shell bootstrap from the template; do not edit
```

`docs/` is the SoundBase plugin guide set from
[soundbase-plugin-template](https://github.com/soundbase-lab/soundbase-plugin-template),
and `examples/network-analyzer/` is the template's worked network example.

## Tested against QLab 5.5.3

Checked end to end on QLab 5.5.3 and SoundBase Desktop: the card follows GO,
Stop and playhead moves made in QLab within about 50 ms.
What the real QLab does that its docs do not say:

- `/workspace/{id}/connect` answers `ok:` with an empty permission list when
  passcode-less connections have no access, then `denied` to everything. The
  plugin keeps retrying and puts a warning on the device that explains it.
- `/workspace/{id}/updates 1` answers `error`. The subscription that works is
  the app-level `/updates 1`, which sends no reply.
- Replies to `/cue/playhead/...` carry the resolved cue (`/cue/1/...`) in the
  JSON `address`, so replies are matched on the OSC address instead.

Still unchecked: workspaces with several cue lists. The cue list name comes
from the latest playhead update, so it can read `—` until the playhead first
moves.

QLab is a trademark of Figure 53. This plugin is not affiliated with or endorsed
by Figure 53.
