// The plugin, booted under the real shell exactly as SoundBase spawns it, talking
// over real TCP to a fake QLab (driver/fake-qlab.js). Nothing here needs QLab.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SSE_EVENTS } from '@soundbase/plugin-contract';
import { PRODUCT, describeCue, addressOf, formatRemaining } from '../adapter.js';
import { startFakeQLab } from '../driver/fake-qlab.js';
import { decodePacket, encodeMessage, slipEncode, SlipDecoder } from '../driver/osc.js';

const manifest = JSON.parse(
  readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8')
);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const qlab = await startFakeQLab();
const handle = await (await import('../main.js')).default;

const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

// a minimal SSE reader: collects { event, data } records until closed
async function openEvents() {
  const controller = new AbortController();
  const res = await fetch(`${handle.url}/events`, { signal: controller.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const records = [];
  let buffer = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (frame.startsWith(':')) continue;
          const event = /^event: (.*)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          records.push({ event, data: data ? JSON.parse(data) : null });
        }
      }
    } catch {
      // aborted by the test
    }
  })();
  return { records, close: () => controller.abort() };
}

/** The latest value reported for `key` on `deviceId`, channel 1 when channel-scoped. */
const latest = (records, deviceId, key) => {
  const patches = records
    .filter((r) => r.event === SSE_EVENTS.DEVICE_STATE && r.data.deviceId === deviceId)
    .flatMap((r) => r.data.patches)
    .filter((p) => p.key === key);
  const value = patches.at(-1)?.value;
  return value?.channels ? value.channels[1] : value;
};

async function until(check, what, timeoutMs = 4_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const result = check();
    if (result) return result;
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await delay(25);
  }
}

const DEVICE_ID = `net:127.0.0.1:${qlab.port}`;
const DEVICE_PATH = `/devices/${encodeURIComponent(DEVICE_ID)}`;
const stream = await openEvents();
const now = (key) => latest(stream.records, DEVICE_ID, key);

test.after(async () => {
  stream.close();
  await handle.close();
  await qlab.close();
});

test('the manifest declares the product the adapter announces', () => {
  assert.ok(manifest.products.some((p) => p.deviceTypeId === PRODUCT));
  assert.equal(handle.manifest.id, manifest.id);
});

test('adding a QLab by address opens it and shows the cue standing by', async () => {
  const added = await request('POST', '/devices', {
    id: DEVICE_ID,
    product: PRODUCT,
    config: { host: '127.0.0.1', port: qlab.port },
  });
  assert.equal(added.status, 201);

  await until(() => now('x.qlab.connected') === true, 'connected');
  await until(() => now('x.qlab.standby') === '1 · Preshow music', 'the playhead cue');
  assert.equal(now('channelName'), 'QLab');
  assert.equal(now('x.qlab.running'), 'Nothing running');
  assert.equal(now('x.qlab.playing'), false);
  assert.equal(now('x.qlab.cueList'), 'Main Cue List');
  assert.equal(now('x.qlab.workspace'), 'Hamlet');

  const { body } = await request('GET', '/devices');
  const device = body.devices.find((d) => d.id === DEVICE_ID);
  assert.equal(device.status.status, 'ok');
  assert.equal(device.channelCount, 1);
  // display only: no controls are offered
  assert.ok(!device.properties?.length, JSON.stringify(device.properties));
});

test('the card follows QLab when someone presses GO on the QLab Mac', async () => {
  qlab.go();
  await until(() => now('x.qlab.standby') === '2 · House to half', 'the playhead to move');
  await until(() => now('x.qlab.running') === '1 · Preshow music', 'the running cue');
  assert.equal(now('x.qlab.playing'), true);
  // the big cell: Playing, and the time left under it (the fake's cues run 60 s)
  assert.equal(now('x.qlab.playingLabel'), 'Playing');
  await until(() => /^(0:5\d|1:00)$/.test(now('x.qlab.remaining')), 'time remaining');
  qlab.stop();
  await until(() => now('x.qlab.playing') === false, 'stop');
  assert.equal(now('x.qlab.playingLabel'), ' ', 'blank while nothing plays');
  assert.equal(now('x.qlab.remaining'), ' ', 'the row stays, blank');
});

test('the card follows Next and Back pressed in QLab', async () => {
  qlab.next();
  await until(() => now('x.qlab.standby') === '3 · Blackout', 'Next');
  qlab.previous();
  qlab.previous();
  await until(() => now('x.qlab.standby') === '1 · Preshow music', 'Back twice');
  qlab.next();
  await until(() => now('x.qlab.standby') === '2 · House to half', 'Next again');
});

test('show control is never sent to QLab', async () => {
  const sent = qlab.state.received.filter((a) =>
    /\/(go|stop|playhead\/next|playhead\/previous)$/.test(a)
  );
  assert.deepEqual(sent, []);
});

test('QLab dropping the connection shows on the card, and the plugin reconnects', async () => {
  qlab.dropConnections();
  await until(() => now('x.qlab.connected') === false, 'disconnected');
  assert.equal(now('channelName'), 'QLab');
  await until(() => now('x.qlab.connected') === true, 'reconnected', 6_000);
  await until(() => now('x.qlab.standby') === '2 · House to half', 'state after reconnect');
});

test('a wrong passcode is a warning and a retry, not a failed device', async (t) => {
  const locked = await startFakeQLab({ passcode: '1234' });
  t.after(() => locked.close());
  const id = `net:127.0.0.1:${locked.port}`;
  await request('POST', '/devices', {
    id,
    product: PRODUCT,
    config: { host: '127.0.0.1', port: locked.port, passcode: '9999' },
  });
  await delay(300);
  const { body } = await request('GET', '/devices');
  const device = body.devices.find((d) => d.id === id);
  assert.notEqual(device.status.status, 'failed', JSON.stringify(device.status));
  assert.equal(latest(stream.records, id, 'x.qlab.connected'), false);
  const said = JSON.stringify(stream.records.filter((r) => JSON.stringify(r.data ?? '').includes(id)));
  assert.match(said, /refused the passcode/);
  assert.match(said, /OSC Access/);
  await request('DELETE', `/devices/${encodeURIComponent(id)}`);
});

test('QLab not running yet is a warning and a retry, not a failed device', async () => {
  // port 1 on loopback refuses at once
  const id = 'net:127.0.0.1:1';
  const added = await request('POST', '/devices', {
    id,
    product: PRODUCT,
    config: { host: '127.0.0.1', port: 1 },
  });
  assert.equal(added.status, 201);
  await delay(300);
  const { body } = await request('GET', '/devices');
  const device = body.devices.find((x) => x.id === id);
  assert.notEqual(device.status.status, 'failed');
  assert.equal(latest(stream.records, id, 'x.qlab.connected'), false);
  assert.equal(latest(stream.records, id, 'channelName'), 'QLab');
  await request('DELETE', `/devices/${encodeURIComponent(id)}`);
});

// -- units --------------------------------------------------------------------

test('formatRemaining counts down in whole seconds', () => {
  assert.equal(formatRemaining(83.2), '1:24');
  assert.equal(formatRemaining(5), '0:05');
  assert.equal(formatRemaining(0), '0:00');
  assert.equal(formatRemaining(-3), '0:00');
  assert.equal(formatRemaining(3725), '1:02:05');
});

test('describeCue', () => {
  assert.equal(describeCue({ number: '12', name: 'Fade', listName: 'House to half' }), '12 · House to half');
  assert.equal(describeCue({ number: '', listName: 'Untitled' }), 'Untitled');
  assert.equal(describeCue({ number: '7' }), '7');
  assert.equal(describeCue(null), '—');
});

test('addressOf clamps a nonsense port to QLab\'s own and reads the id as a fallback', () => {
  assert.deepEqual(addressOf({ id: 'x', config: { host: ' 10.0.0.5 ', port: 99999 } }), {
    host: '10.0.0.5',
    port: 53000,
    passcode: '',
    workspace: '',
  });
  assert.equal(addressOf({ id: 'net:10.0.0.6' }).host, '10.0.0.6');
  assert.equal(addressOf({ id: 'net:10.0.0.6:53100' }).port, 53100);
  assert.throws(() => addressOf({ id: 'nothing', config: {} }), /IP address/);
});

test('OSC + SLIP round trip, including bytes that need escaping', () => {
  const blob = Buffer.from([0xc0, 0xdb, 1, 2]);
  const packets = [];
  const decoder = new SlipDecoder((p) => packets.push(p));
  const frame = slipEncode(encodeMessage('/reply/x', ['{"a":1}', 7, 1.5, true, blob]));
  decoder.push(frame.subarray(0, 5));
  decoder.push(frame.subarray(5));
  const [msg] = decodePacket(packets[0]);
  assert.equal(msg.address, '/reply/x');
  assert.deepEqual(msg.args.slice(0, 4), ['{"a":1}', 7, 1.5, true]);
  assert.deepEqual(msg.args[4], blob);
});

// Seen on QLab 5.5.3: a workspace that gives passcode-less connections no
// access answers /connect with "ok:" and then `denied` to everything.
test('a workspace that grants no access says how to fix it, and keeps retrying', async (t) => {
  const closed = await startFakeQLab({ access: '' });
  t.after(() => closed.close());
  const id = `net:127.0.0.1:${closed.port}`;
  await request('POST', '/devices', {
    id,
    product: PRODUCT,
    config: { host: '127.0.0.1', port: closed.port },
  });
  await delay(300);
  const { body } = await request('GET', '/devices');
  const device = body.devices.find((x) => x.id === id);
  assert.notEqual(device.status.status, 'failed');
  assert.equal(latest(stream.records, id, 'x.qlab.connected'), false);
  const warnings = stream.records.filter(
    (r) => JSON.stringify(r.data ?? '').includes('qlab-unreachable') && JSON.stringify(r.data).includes(id)
  );
  assert.match(JSON.stringify(warnings.at(-1)?.data ?? device), /Workspace Settings/);
  await request('DELETE', `/devices/${encodeURIComponent(id)}`);
});

// -- discovery ----------------------------------------------------------------

test('a Bonjour reply for _qlab._tcp becomes a QLab service', async () => {
  const { decodeRecords, servicesFrom, encodeQuery } = await import('../driver/discovery.js');

  // a reply shaped like the one QLab 5.5.3's Mac sends, name compression included
  const parts = [];
  const offsets = {};
  let length = 12;
  const push = (buf) => {
    parts.push(buf);
    length += buf.length;
  };
  const name = (labels, pointerTo) => {
    const out = [];
    for (const l of labels) {
      const b = Buffer.from(l);
      out.push(Buffer.from([b.length]), b);
    }
    if (pointerTo === undefined) out.push(Buffer.from([0]));
    else out.push(Buffer.from([0xc0 | (pointerTo >> 8), pointerTo & 0xff]));
    return Buffer.concat(out);
  };
  const rr = (owner, type, data) => {
    const fixed = Buffer.alloc(10);
    fixed.writeUInt16BE(type, 0);
    fixed.writeUInt16BE(1, 2);
    fixed.writeUInt32BE(120, 4);
    fixed.writeUInt16BE(data.length, 8);
    push(Buffer.concat([owner, fixed]));
    push(data);
  };
  // PTR _qlab._tcp.local -> MacBook Air (110)._qlab._tcp.local
  offsets.service = length;
  const serviceName = name(['_qlab', '_tcp', 'local']);
  offsets.instance = length + serviceName.length + 10;
  rr(serviceName, 12, name(['MacBook Air (110)'], offsets.service));
  // SRV instance -> MacBook-Air-108.local:53000
  const srvData = Buffer.alloc(6);
  srvData.writeUInt16BE(53000, 4);
  const hostAt = length + 2 + 10 + 6;
  rr(Buffer.from([0xc0, offsets.instance]), 33, Buffer.concat([srvData, name(['MacBook-Air-108', 'local'])]));
  // TXT uid=..., A record for the host
  rr(Buffer.from([0xc0, offsets.instance]), 16, Buffer.from('\x0fuid=53000-9YW-H'));
  rr(Buffer.from([0xc0 | (hostAt >> 8), hostAt & 0xff]), 1, Buffer.from([192, 168, 4, 101]));
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(1, 6); // one answer
  header.writeUInt16BE(3, 10); // three additional
  const packet = Buffer.concat([header, ...parts]);

  const services = servicesFrom(decodeRecords(packet));
  assert.deepEqual(services, [
    {
      instance: 'MacBook Air (110)',
      host: 'MacBook-Air-108.local',
      port: 53000,
      address: '192.168.4.101',
      uid: '53000-9YW-H',
    },
  ]);
  // the query asks for PTR records of _qlab._tcp.local
  const q = encodeQuery();
  assert.equal(q.readUInt16BE(4), 1);
  assert.ok(q.includes(Buffer.from('_qlab')));
});

test('a garbled or empty reply finds nothing rather than throwing', async () => {
  const { decodeRecords, servicesFrom } = await import('../driver/discovery.js');
  assert.throws(() => decodeRecords(Buffer.from([0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 5])));
  assert.deepEqual(servicesFrom([]), []);
});

test('the plugin-wide passcode is used when a device has none of its own', async (t) => {
  assert.equal(addressOf({ id: 'net:h' }, { passcode: '1234' }).passcode, '1234');
  assert.equal(addressOf({ id: 'net:h', config: { passcode: '99' } }, { passcode: '1234' }).passcode, '99');

  // and end to end: a locked QLab opens with only the plugin setting
  const locked = await startFakeQLab({ passcode: '4321' });
  t.after(() => locked.close());
  await request('PUT', '/config', { values: { passcode: '4321' } });
  t.after(() => request('PUT', '/config', { values: {} }));
  const id = `net:127.0.0.1:${locked.port}`;
  await request('POST', '/devices', { id, product: PRODUCT });
  await until(() => latest(stream.records, id, 'x.qlab.connected') === true, 'connected with the plugin passcode');
  await request('DELETE', `/devices/${encodeURIComponent(id)}`);
});
