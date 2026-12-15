// The plugin, booted under the real shell exactly as SoundBase spawns it, talking
// over real TCP to a fake QLab (driver/fake-qlab.js). Nothing here needs QLab.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SSE_EVENTS } from '@soundbase/plugin-contract';
import { PRODUCT, describeCue, addressOf } from '../adapter.js';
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
  qlab.stop();
  await until(() => now('x.qlab.playing') === false, 'stop');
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

test('a wrong passcode fails the device with a reason a person can act on', async (t) => {
  const locked = await startFakeQLab({ passcode: '1234' });
  t.after(() => locked.close());
  const id = `net:127.0.0.1:${locked.port}`;
  await request('POST', '/devices', {
    id,
    product: PRODUCT,
    config: { host: '127.0.0.1', port: locked.port, passcode: '9999' },
  });
  const failed = await (async () => {
    const end = Date.now() + 4_000;
    for (;;) {
      const { body } = await request('GET', '/devices');
      const d = body.devices.find((x) => x.id === id);
      if (d?.status?.status === 'failed') return d;
      if (Date.now() > end) assert.fail(`device never failed: ${JSON.stringify(d?.status)}`);
      await delay(50);
    }
  })();
  assert.match(JSON.stringify(failed.status), /passcode/i);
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
