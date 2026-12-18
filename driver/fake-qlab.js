// A fake QLab 5, so the tests (and anyone without a Mac running QLab) have
// something to talk to. It speaks the same SLIP-framed OSC over TCP as QLab on
// port 53000, answers the handful of queries the driver makes in QLab's reply
// format, and pushes `/update/...` messages to subscribed clients.
//
//   node scripts/fake-qlab.mjs        # listens on 127.0.0.1:53000

import net from 'node:net';
import { SlipDecoder, decodePacket, encodeMessage, slipEncode } from './osc.js';

const DEFAULT_CUES = [
  { number: '1', name: 'Preshow music', type: 'Audio' },
  { number: '2', name: 'House to half', type: 'Fade' },
  { number: '3', name: 'Blackout', type: 'Light' },
  { number: '4', name: 'Opening', type: 'Audio' },
  { number: '5', name: 'Scene change', type: 'Group' },
];

export async function startFakeQLab({
  port = 0,
  host = '127.0.0.1',
  passcode = '',
  access = 'view|edit|control',
  workspaces = [{ uniqueID: 'FAKE-WS-1', displayName: 'Hamlet' }],
  cues = DEFAULT_CUES,
  cueDurationMs = 60_000,
} = {}) {
  const list = { uniqueID: 'LIST-1', number: '', name: 'Main Cue List', type: 'Cue List' };
  const state = {
    cues: cues.map((c, i) => ({ uniqueID: `CUE-${i + 1}`, ...c })),
    playhead: 0, // index into cues, or -1 for none
    running: new Map(), // uniqueID -> timer
    startedAt: new Map(), // uniqueID -> Date.now() when it started
    received: [], // every address received, for assertions
  };
  const sockets = new Set();

  const findWorkspace = (idOrName) =>
    workspaces.find((w) => w.uniqueID === idOrName || w.displayName === idOrName);

  const cueDict = (cue) => ({
    uniqueID: cue.uniqueID,
    number: cue.number,
    name: cue.name,
    listName: cue.name || `${cue.type}`,
    type: cue.type,
    colorName: 'none',
    flagged: false,
    armed: true,
  });

  const broadcast = (address, args = []) => {
    const frame = slipEncode(encodeMessage(address, args));
    for (const s of sockets) if (s.subscribed && !s.destroyed) s.write(frame);
  };
  const ws = workspaces[0].uniqueID;
  const pushPlayhead = () => {
    const cue = state.cues[state.playhead];
    broadcast(
      `/update/workspace/${ws}/cueList/${list.uniqueID}/playbackPosition`,
      cue ? [cue.uniqueID] : []
    );
  };
  const pushCue = (cue) => broadcast(`/update/workspace/${ws}/cue_id/${cue.uniqueID}`);

  const startCue = (cue) => {
    clearTimeout(state.running.get(cue.uniqueID));
    const timer = setTimeout(() => {
      state.running.delete(cue.uniqueID);
      pushCue(cue);
    }, cueDurationMs);
    timer.unref?.();
    state.running.set(cue.uniqueID, timer);
    state.startedAt.set(cue.uniqueID, Date.now());
    pushCue(cue);
  };

  const api = {
    go() {
      const cue = state.cues[state.playhead];
      if (!cue) return;
      startCue(cue);
      state.playhead = state.playhead + 1 < state.cues.length ? state.playhead + 1 : -1;
      pushPlayhead();
    },
    stop() {
      for (const [id, timer] of state.running) {
        clearTimeout(timer);
        state.running.delete(id);
        pushCue(state.cues.find((c) => c.uniqueID === id));
      }
    },
    next() {
      if (state.playhead < state.cues.length - 1) state.playhead += 1;
      pushPlayhead();
    },
    previous() {
      if (state.playhead === -1) state.playhead = state.cues.length - 1;
      else if (state.playhead > 0) state.playhead -= 1;
      pushPlayhead();
    },
  };

  function handle(socket, address, args) {
    state.received.push(address);
    const reply = (status, data, workspaceId) => {
      const body = { address, status };
      if (workspaceId) body.workspace_id = workspaceId;
      if (data !== undefined) body.data = data;
      socket.write(slipEncode(encodeMessage(`/reply${address}`, [JSON.stringify(body)])));
    };

    if (address === '/workspaces') {
      return reply(
        'ok',
        workspaces.map((w) => ({ ...w, port: 53000, udpReplyPort: 53001, version: '5.5.3' }))
      );
    }
    if (address === '/version') return reply('ok', '5.5.3');
    // as QLab 5.5.3: app-level, no reply
    if (address === '/updates') {
      socket.subscribed = Boolean(args[0]);
      return undefined;
    }

    const m = /^\/workspace\/([^/]+)(\/.*)$/.exec(address);
    if (!m) return reply('error');
    const workspace = findWorkspace(m[1]);
    if (!workspace) return reply('error');
    const id = workspace.uniqueID;
    const path = m[2];

    if (path === '/connect') {
      if (passcode && args[0] !== passcode) return reply('ok', 'badpass', id);
      socket.connectedTo = id;
      // null: a bare "ok" (older QLab); '': "ok:", connected with no access
      return reply('ok', access == null ? 'ok' : `ok:${access}`, id);
    }
    if (socket.connectedTo !== id) return reply('denied', undefined, id);

    const granted = access == null ? ['view', 'edit', 'control'] : access.split('|');
    const canControl = granted.includes('control');
    // a running cue's timing, as QLab 5.5.3 answers it
    const timing = /^\/cue_id\/([^/]+)\/valuesForKeys$/.exec(path);
    if (timing && granted.includes('view')) {
      const cue = state.cues.find((c) => c.uniqueID === timing[1]);
      if (!cue) return reply('error', undefined, id);
      const started = state.startedAt.get(cue.uniqueID);
      const values = {
        duration: cueDurationMs / 1000,
        actionElapsed: state.running.has(cue.uniqueID) && started ? (Date.now() - started) / 1000 : 0,
      };
      const keys = JSON.parse(args[0] ?? '[]');
      return reply('ok', Object.fromEntries(keys.map((k) => [k, values[k]])), id);
    }
    if (!granted.includes('view') && path !== '/updates' && path !== '/disconnect')
      return reply('denied', undefined, id);
    switch (path) {
      case '/updates':
        // QLab 5.5.3 refuses the workspace-level form
        return reply('error', undefined, id);
      case '/disconnect':
        socket.connectedTo = null;
        socket.subscribed = false;
        return undefined;
      case '/thump':
        return reply('ok', 'thump', id);
      case '/go':
        if (canControl) api.go();
        return undefined; // action messages do not reply
      case '/stop':
        if (canControl) api.stop();
        return undefined;
      case '/playhead/next':
        if (canControl) api.next();
        return undefined;
      case '/playhead/previous':
        if (canControl) api.previous();
        return undefined;
      case '/cueLists/shallow':
        return reply('ok', [{ ...cueDict(list), listName: list.name }], id);
      case '/runningCues/shallow': {
        const running = state.cues.filter((c) => state.running.has(c.uniqueID));
        return reply(
          'ok',
          running.length ? [{ ...cueDict(list), listName: list.name }, ...running.map(cueDict)] : [],
          id
        );
      }
      case '/cue/playhead/valuesForKeys': {
        const cue = state.cues[state.playhead];
        if (!cue) return reply('error', undefined, id);
        const keys = JSON.parse(args[0] ?? '[]');
        const dict = cueDict(cue);
        // QLab 5.5.3 puts the resolved cue, not "playhead", in the JSON address
        const body = {
          address: address.replace('/cue/playhead/', `/cue/${cue.number}/`),
          status: 'ok',
          workspace_id: id,
          data: Object.fromEntries(keys.map((k) => [k, dict[k]])),
        };
        socket.write(slipEncode(encodeMessage(`/reply${address}`, [JSON.stringify(body)])));
        return undefined;
      }
      default:
        return reply('error', undefined, id);
    }
  }

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const decoder = new SlipDecoder((packet) => {
      for (const { address, args } of decodePacket(packet)) handle(socket, address, args);
    });
    socket.on('data', (chunk) => decoder.push(chunk));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  return {
    port: server.address().port,
    state,
    ...api,
    /** QLab quitting or the network dropping: every client socket dies. */
    dropConnections() {
      for (const socket of sockets) socket.destroy();
    },
    async close() {
      for (const timer of state.running.values()) clearTimeout(timer);
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
