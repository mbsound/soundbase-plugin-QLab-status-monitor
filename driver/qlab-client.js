// A QLab 5 OSC client over TCP.
//
// QLab listens on TCP 53000 and frames OSC with SLIP. Every query it answers
// comes back as `/reply/<address sent>` carrying one JSON string:
//
//   { "workspace_id": "...", "address": "/the/address/sent", "status": "ok" | "error" | "denied", "data": ... }
//
// After `/updates 1` it also pushes `/update/...` messages: the
// playhead moving, a cue changing, the cue lists changing, the workspace
// closing. Those are what keep the card live without hammering QLab.

import net from 'node:net';
import { EventEmitter } from 'node:events';
import { SlipDecoder, decodePacket, encodeMessage, slipEncode } from './osc.js';

export const DEFAULT_PORT = 53000;
const CONNECT_TIMEOUT_MS = 3_000;
const REPLY_TIMEOUT_MS = 2_000;

export class QLabError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export class QLabClient extends EventEmitter {
  /**
   * @param {{ host: string, port?: number, passcode?: string, workspace?: string }} options
   *   `workspace` is a workspace's name or unique ID; empty picks the only one open.
   */
  constructor({ host, port = DEFAULT_PORT, passcode = '', workspace = '' }) {
    super();
    this.host = host;
    this.port = port;
    this.passcode = passcode ?? '';
    this.workspaceWanted = (workspace ?? '').trim();
    this.socket = null;
    this.pending = new Map(); // address -> [{ resolve, reject, timer }]
    this.workspace = null; // { uniqueID, displayName, ... }
    this.permissions = null; // ['view', 'edit', 'control'] when QLab says, else null
    this.closed = false;
  }

  get connected() {
    return Boolean(this.socket && !this.socket.destroyed && this.workspace);
  }

  /** Open the socket, pick the workspace, connect to it and subscribe to updates. */
  async connect() {
    await this.openSocket();
    const workspaces = await this.request('/workspaces');
    this.workspace = pickWorkspace(workspaces, this.workspaceWanted);

    const id = this.workspace.uniqueID;
    const reply = await this.request(
      `/workspace/${id}/connect`,
      this.passcode ? [String(this.passcode)] : [],
      { raw: true }
    );
    if (reply.status === 'denied' || reply.data === 'badpass') {
      throw new QLabError(
        'badpass',
        this.passcode
          ? `QLab refused the passcode for workspace "${this.workspace.displayName}".`
          : `Workspace "${this.workspace.displayName}" needs a passcode: set one in this device's configuration.`
      );
    }
    if (reply.status !== 'ok' || !String(reply.data ?? '').startsWith('ok')) {
      throw new QLabError(
        'connect_failed',
        `QLab would not connect to workspace "${this.workspace.displayName}" (${reply.data ?? reply.status}).`
      );
    }
    // QLab 5 answers "ok:view|edit|control" with the access the connection
    // has, and "ok:" with none at all (seen on QLab 5.5.3 when the workspace
    // grants passcode-less connections nothing). A bare "ok" says nothing.
    const data = String(reply.data);
    this.permissions = data.includes(':')
      ? data.slice(data.indexOf(':') + 1).split('|').filter(Boolean)
      : null;
    if (this.permissions && !this.permissions.includes('view')) {
      throw new QLabError(
        'no_access',
        this.passcode
          ? `The passcode for workspace "${this.workspace.displayName}" has no View access.`
          : `Workspace "${this.workspace.displayName}" gives connections without a passcode no access. ` +
            "In QLab, open Workspace Settings → Network and allow View without a passcode, or set this device's passcode."
      );
    }

    // Application-level, not /workspace/{id}/updates: QLab 5.5.3 answers the
    // workspace form with `error` and pushes nothing. The app form has no reply.
    this.send('/updates', [1]);
    return { workspace: this.workspace, permissions: this.permissions };
  }

  openSocket() {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(
          new QLabError(
            'unreachable',
            `No answer from QLab at ${this.host}:${this.port}.`
          )
        );
      }, CONNECT_TIMEOUT_MS);
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 5_000);
      const decoder = new SlipDecoder((packet) => this.onPacket(packet));
      socket.on('data', (chunk) => decoder.push(chunk));
      socket.once('connect', () => {
        clearTimeout(timer);
        this.socket = socket;
        resolve();
      });
      socket.on('error', (err) => {
        clearTimeout(timer);
        if (!this.socket) {
          reject(
            new QLabError(
              'unreachable',
              `Cannot reach QLab at ${this.host}:${this.port} (${err.code ?? err.message}).`
            )
          );
        }
      });
      socket.on('close', () => {
        clearTimeout(timer);
        if (this.socket !== socket) return;
        this.socket = null;
        this.failPending(new QLabError('closed', 'The connection to QLab closed.'));
        if (!this.closed) this.emit('close');
      });
    });
  }

  onPacket(packet) {
    let messages;
    try {
      messages = decodePacket(packet);
    } catch {
      return; // not OSC; QLab never sends this, so ignore rather than die
    }
    for (const { address, args } of messages) {
      if (address.startsWith('/reply/')) this.onReply(address, args);
      else if (address.startsWith('/update/')) this.emit('update', address, args);
    }
  }

  onReply(address, args) {
    let reply;
    try {
      reply = JSON.parse(args[0]);
    } catch {
      reply = { status: 'ok', data: args[0] };
    }
    // Match on the OSC reply address, which echoes what was sent. The JSON
    // `address` does not always: QLab 5.5 resolves `/cue/playhead/...` to
    // the cue it named (`/cue/1/...`) there.
    let sent = address.slice('/reply'.length);
    if (!this.pending.has(sent) && reply.address) sent = reply.address;
    const queue = this.pending.get(sent);
    const waiter = queue?.shift();
    if (!waiter) return;
    if (queue.length === 0) this.pending.delete(sent);
    clearTimeout(waiter.timer);
    waiter.resolve(reply);
  }

  failPending(err) {
    for (const queue of this.pending.values())
      for (const waiter of queue) {
        clearTimeout(waiter.timer);
        waiter.reject(err);
      }
    this.pending.clear();
  }

  /** Fire and forget. */
  send(address, args = []) {
    if (!this.socket) throw new QLabError('closed', 'QLab is not connected.');
    this.socket.write(slipEncode(encodeMessage(address, args)));
  }

  /**
   * Send and wait for QLab's reply. Resolves with `data`, or with the whole
   * reply when `raw`; rejects on `error` / `denied` unless `raw`.
   */
  request(address, args = [], { raw = false, timeoutMs = REPLY_TIMEOUT_MS } = {}) {
    return new Promise((resolve, reject) => {
      if (!this.socket) {
        reject(new QLabError('closed', 'QLab is not connected.'));
        return;
      }
      const waiter = {
        resolve: (reply) => {
          if (raw) resolve(reply);
          else if (reply.status === 'ok') resolve(reply.data);
          else
            reject(
              new QLabError(
                reply.status ?? 'error',
                `QLab answered ${reply.status} to ${address}`
              )
            );
        },
        reject,
        timer: setTimeout(() => {
          const queue = this.pending.get(address);
          const i = queue?.indexOf(waiter) ?? -1;
          if (i >= 0) queue.splice(i, 1);
          if (queue?.length === 0) this.pending.delete(address);
          reject(new QLabError('timeout', `QLab did not answer ${address}`));
        }, timeoutMs),
      };
      if (!this.pending.has(address)) this.pending.set(address, []);
      this.pending.get(address).push(waiter);
      this.socket.write(slipEncode(encodeMessage(address, args)));
    });
  }

  /** A request scoped to the connected workspace: ws('/cue/playhead/number'). */
  ws(path, args, options) {
    return this.request(`/workspace/${this.workspace.uniqueID}${path}`, args, options);
  }

  wsSend(path, args) {
    this.send(`/workspace/${this.workspace.uniqueID}${path}`, args);
  }

  close() {
    this.closed = true;
    const socket = this.socket;
    if (!socket) return;
    try {
      if (this.workspace) {
        this.send('/updates', [0]);
        this.wsSend('/disconnect');
      }
    } catch {
      // already gone
    }
    this.socket = null;
    this.failPending(new QLabError('closed', 'Closed.'));
    socket.end();
    setTimeout(() => socket.destroy(), 200).unref?.();
  }
}

const bareName = (name) => String(name ?? '').replace(/\.qlab\d*$/i, '').toLowerCase();

function pickWorkspace(workspaces, wanted) {
  if (!Array.isArray(workspaces) || workspaces.length === 0) {
    throw new QLabError('no_workspace', 'QLab is running but has no workspace open.');
  }
  if (!wanted) return workspaces[0];
  const match = workspaces.find(
    (w) => w.uniqueID === wanted || bareName(w.displayName) === bareName(wanted)
  );
  if (!match) {
    const names = workspaces.map((w) => `"${w.displayName}"`).join(', ');
    throw new QLabError(
      'no_workspace',
      `No open QLab workspace is called "${wanted}". Open: ${names}.`
    );
  }
  return match;
}
