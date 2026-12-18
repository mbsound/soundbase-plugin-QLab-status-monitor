// QLab, as a SoundBase monitored device.
//
// One QLab workspace is one device with one "channel". The card's title band
// reads "QLab"; its cells show the cue QLab is standing by on (the playhead:
// the cue the next GO fires), the cue running now, the cue list, and whether
// QLab is connected. It only watches QLab: it never sends GO, Stop or
// any other show-control command.
//
// Transport is QLab's OSC interface over TCP 53000 (driver/qlab-client.js).
// QLab pushes `/update/...` messages when the playhead moves or a cue
// changes; a one-second poll backs that up and doubles as a heartbeat.

import { HttpError } from '@soundbase/plugin-shell';
import { DEFAULT_PORT, QLabClient } from './driver/qlab-client.js';
import { browse } from './driver/discovery.js';

// MUST be declared in soundbase-plugin.json — a test and `npm run doctor` check.
export const PRODUCT = 'plugin:qlab/workspace';

const POLL_MS = 1_000;
// while a cue plays, poll faster so the countdown ticks every second
const PLAYING_POLL_MS = 250;
const RECONNECT_MS = 2_000;
// QLab 5 slows down repeated bad passcodes, so a refused one is retried gently
const RECONNECT_AFTER_REFUSAL_MS = 15_000;
const REFRESH_DEBOUNCE_MS = 30;
const MISSED_POLLS_BEFORE_RECONNECT = 3;

const CUE_KEYS = ['uniqueID', 'number', 'name', 'listName', 'type'];
const NOT_PLAYABLE = new Set(['Cue List', 'Cart']);
export const NONE = '—';

/**
 * Every QLab on the network, found over Bonjour (`_qlab._tcp`). The shell
 * calls this once a second while SoundBase is looking for devices, so it is
 * one short query that never throws; nothing answering is an empty list.
 *
 * The id carries the Mac's `.local` name rather than its IP address, so a
 * DHCP lease changing does not strand the device in the user's project.
 */
export async function discoverDevices() {
  const found = await browse();
  return found.map((service) => {
    const port = service.port === DEFAULT_PORT ? '' : `:${service.port}`;
    return {
      id: `net:${service.host}${port}`,
      name: `QLab on ${service.instance}`,
      product: PRODUCT,
      transport: { kind: 'network', host: service.host, port: service.port },
    };
  });
}

export function createMonitoringAdapter(device, pluginConfig) {
  return new QLabAdapter(device, pluginConfig);
}

/** 83.2 -> "1:24", 3725 -> "1:02:05": whole seconds, rounded up like a countdown. */
export function formatRemaining(seconds) {
  const total = Math.max(0, Math.ceil(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** "12 · House to half", "House to half", "12", or "—". */
export function describeCue(cue) {
  if (!cue) return NONE;
  const name = String(cue.listName || cue.name || cue.type || '').trim();
  const number = String(cue.number ?? '').trim();
  if (number && name) return `${number} · ${name}`;
  return number || name || NONE;
}

/**
 * `device.config` holds the manifest's deviceConfigFields, from the SoundBase
 * project — never from this machine. The id fallback (`net:<host>[:port]`)
 * covers a device whose config has no host.
 */
export function addressOf(device, pluginConfig = {}) {
  const config = device.config ?? {};
  let host = typeof config.host === 'string' ? config.host.trim() : '';
  let port = Number(config.port);
  if (!host) {
    const match = /^net:([^:/]+)(?::(\d+))?/.exec(device.id ?? '');
    if (match) {
      host = match[1];
      if (!config.port) port = Number(match[2]);
    }
  }
  if (!host) {
    throw new HttpError(
      400,
      'no_address',
      `Device ${device.id} has no address: set the QLab computer's IP address in its configuration.`
    );
  }
  // clamp, do not reject: a nonsense port becomes QLab's own
  if (!Number.isInteger(port) || port < 1 || port > 65535) port = DEFAULT_PORT;
  return {
    host,
    port,
    // a device's own passcode, else the plugin-wide one (a discovered QLab
    // arrives with no configuration of its own)
    passcode: String(config.passcode ?? '').trim() || String(pluginConfig.passcode ?? '').trim(),
    workspace: typeof config.workspace === 'string' ? config.workspace.trim() : '',
  };
}

class QLabAdapter {
  constructor(device, pluginConfig) {
    this.device = device;
    this.address = addressOf(device, pluginConfig);
    this.client = null;
    this.closed = false;
    this.reconnectTimer = null;
    this.pollTimer = null;
    this.refreshTimer = null;
    this.refreshing = null;
    this.missedPolls = 0;
    this.lastError = null;
    this.qlabVersion = null;
    this.useValuesForKeys = true;
    this.cueLists = new Map(); // uniqueID -> name
    this.currentListId = null;
    this.view = {
      connected: false,
      workspace: NONE,
      standby: NONE,
      running: NONE,
      cueList: NONE,
      playing: false,
      remaining: null,
    };
    // assigned by the shell before open()
    this.onState = null;
    this.onWarnings = null;
    this.onFatal = null;
  }

  async open() {
    this.report();
    try {
      await this.connect();
    } catch (err) {
      // Never fail the device: QLab not running yet, a workspace not open
      // yet, or a passcode that is fixed in QLab all come right on their own.
      // Keep trying, and say why in a warning.
      this.lastError = err;
      this.scheduleReconnect();
    }
    this.reportWarnings();
    return {
      channelCount: 1,
      identity: { model: 'QLab', firmware: this.qlabVersion ?? 'unknown' },
    };
  }

  async close() {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.refreshTimer);
    clearTimeout(this.pollTimer);
    this.client?.removeAllListeners();
    this.client?.close();
    this.client = null;
  }

  // -- connection ----------------------------------------------------------

  async connect() {
    const client = new QLabClient(this.address);
    let connected;
    try {
      connected = await client.connect();
    } catch (err) {
      client.close();
      throw err;
    }
    if (this.closed) {
      client.close();
      return;
    }
    this.client = client;
    this.qlabVersion = connected.workspace.version ?? null;
    this.lastError = null;
    this.missedPolls = 0;
    this.view.workspace = String(connected.workspace.displayName ?? NONE);
    this.view.connected = true;

    client.on('update', (address, args) => this.onUpdate(address, args));
    client.on('close', () => this.onDisconnect(new Error('QLab closed the connection.')));

    await this.loadCueLists().catch(() => {});
    await this.refresh().catch(() => {});
    this.report();
    this.schedulePoll();
    this.reportWarnings();
  }

  onDisconnect(err) {
    if (this.closed || !this.client) return;
    clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.client.removeAllListeners();
    this.client.close();
    this.client = null;
    this.lastError = err;
    this.view = { ...this.view, connected: false, running: NONE, playing: false, remaining: null };
    this.report();
    this.reportWarnings();
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    const refused = ['badpass', 'no_access'].includes(this.lastError?.code);
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.closed || this.client) return;
      try {
        await this.connect();
      } catch (err) {
        this.lastError = err;
        this.reportWarnings();
        this.scheduleReconnect();
      }
    }, refused ? RECONNECT_AFTER_REFUSAL_MS : RECONNECT_MS);
    this.reconnectTimer.unref?.();
  }

  schedulePoll() {
    clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(async () => {
      await this.poll();
      if (this.client && !this.closed) this.schedulePoll();
    }, this.view.playing ? PLAYING_POLL_MS : POLL_MS);
    this.pollTimer.unref?.();
  }

  async poll() {
    try {
      await this.refresh();
      this.missedPolls = 0;
    } catch {
      this.missedPolls += 1;
      if (this.missedPolls >= MISSED_POLLS_BEFORE_RECONNECT)
        this.onDisconnect(new Error('QLab stopped answering.'));
    }
  }

  // -- QLab state ----------------------------------------------------------

  onUpdate(address) {
    // /update/workspace/{ws}/cueList/{list}/playbackPosition {cue_id?}
    const position = /\/cueList\/([^/]+)\/playbackPosition$/.exec(address);
    if (position) {
      this.currentListId = position[1];
    } else if (address.endsWith('/disconnect')) {
      this.onDisconnect(new Error('The QLab workspace was closed.'));
      return;
    } else if (/^\/update\/workspace\/[^/]+$/.test(address)) {
      // the cue lists changed: reload their names
      this.loadCueLists().catch(() => {});
    }
    this.scheduleRefresh();
  }

  scheduleRefresh() {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.refresh().catch(() => {});
    }, REFRESH_DEBOUNCE_MS);
    this.refreshTimer.unref?.();
  }

  async loadCueLists() {
    const lists = await this.client.ws('/cueLists/shallow');
    this.cueLists = new Map(
      (Array.isArray(lists) ? lists : []).map((l) => [l.uniqueID, l.listName || l.name || ''])
    );
  }

  /** One read at a time; a refresh asked for during one rides on it. */
  refresh() {
    this.refreshing ??= this.readState().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  async readState() {
    const client = this.client;
    if (!client) return;
    const [standby, running] = await Promise.all([
      this.readPlayhead(client),
      client.ws('/runningCues/shallow'),
    ]);
    if (client !== this.client) return;

    const playing = (Array.isArray(running) ? running : []).filter(
      (c) => !NOT_PLAYABLE.has(c.type)
    );
    // show the last one listed, and how many more are running beside it
    let runningText = describeCue(playing.at(-1));
    if (playing.length > 1) runningText += ` (+${playing.length - 1})`;

    const remaining = await this.readRemaining(client, playing.at(-1));
    if (client !== this.client) return;

    let listName = this.currentListId ? this.cueLists.get(this.currentListId) : undefined;
    if (!listName && this.cueLists.size === 1) listName = [...this.cueLists.values()][0];

    this.view = {
      ...this.view,
      connected: true,
      standby: describeCue(standby),
      running: runningText,
      cueList: listName || NONE,
      playing: playing.length > 0,
      remaining,
    };
    this.report();
  }

  /**
   * Seconds left in a running cue's action, or null when it has no length
   * (a cue with no duration, or one QLab will not time). QLab 5.5.3 answers
   * `duration` and `actionElapsed` through valuesForKeys.
   */
  async readRemaining(client, cue) {
    if (!cue?.uniqueID) return null;
    const reply = await client
      .ws(`/cue_id/${cue.uniqueID}/valuesForKeys`, [JSON.stringify(['duration', 'actionElapsed'])], {
        raw: true,
      })
      .catch(() => null);
    const duration = Number(reply?.data?.duration);
    const elapsed = Number(reply?.data?.actionElapsed);
    if (reply?.status !== 'ok' || !(duration > 0) || !Number.isFinite(elapsed)) return null;
    return Math.max(0, duration - elapsed);
  }

  /** The playhead cue, or null when nothing is standing by. */
  async readPlayhead(client) {
    if (this.useValuesForKeys) {
      const reply = await client.ws('/cue/playhead/valuesForKeys', [JSON.stringify(CUE_KEYS)], {
        raw: true,
      });
      if (reply.status === 'ok' && reply.data && typeof reply.data === 'object') return reply.data;
      if (reply.status === 'denied') return null;
      // QLab answers `error` when there is no playhead. If it can still give
      // the playhead's number, valuesForKeys itself is what it refused.
      const number = await client.ws('/cue/playhead/number', [], { raw: true });
      if (number.status !== 'ok') return null;
      this.useValuesForKeys = false;
    }
    const replies = await Promise.all(
      ['number', 'name', 'listName', 'type'].map((key) =>
        client.ws(`/cue/playhead/${key}`, [], { raw: true })
      )
    );
    if (replies[0].status !== 'ok') return null;
    const [number, name, listName, type] = replies.map((r) => r.data);
    return { number, name, listName, type };
  }

  // -- reporting -----------------------------------------------------------

  report() {
    const v = this.view;
    const one = (value) => ({ channels: { 1: value } });
    // the card's title band: a fixed name; the cue is in the first row
    this.onState?.('channelName', one('QLab'));
    // an empty row says what it is for, rather than showing a bare dash
    const or = (value, empty) => (value === NONE ? empty : value);
    this.onState?.('x.qlab.standby', one(or(v.standby, 'Nothing on standby')));
    this.onState?.('x.qlab.running', one(or(v.running, 'Nothing running')));
    this.onState?.('x.qlab.cueList', one(or(v.cueList, 'No cue list')));
    this.onState?.('x.qlab.playing', one(v.playing));
    // the big cell says Playing; the time left goes on the footer row under it
    // (SoundBase draws a cell label on one line, so it cannot hold both)
    const left = v.remaining == null ? null : formatRemaining(v.remaining);
    this.onState?.('x.qlab.playingLabel', one(v.playing ? 'Playing' : ' '));
    // the row stays on the card; idle it is blank, so GO does not shift the layout
    this.onState?.('x.qlab.remaining', one(v.playing && left ? left : ' '));
    this.onState?.('x.qlab.connected', one(v.connected));
    this.onState?.('x.qlab.workspace', one(v.workspace));
  }

  warningText(host, port) {
    const err = this.lastError;
    switch (err?.code) {
      case 'badpass':
        return (
          `${err.message} QLab gives every new workspace its own passcode: find it in ` +
          "QLab's Workspace Settings → Network → OSC Access, and enter it in this plugin's " +
          'settings or the device\'s. Retrying every 15 seconds.'
        );
      case 'no_access':
        return `${err.message} Retrying every 15 seconds.`;
      case 'no_workspace':
        return `${err.message} Retrying every few seconds.`;
      default:
        return (
          `${err?.message ?? `Not connected to QLab at ${host}:${port}.`} ` +
          'Check that QLab is running with a workspace open and OSC access turned on. Retrying every few seconds.'
        );
    }
  }

  reportWarnings() {
    const warnings = [];
    const { host, port } = this.address;
    if (!this.client) {
      warnings.push({
        id: 'qlab-unreachable',
        severity: 'warning',
        message: this.warningText(host, port),
      });
    }
    this.onWarnings?.(warnings);
  }
}
