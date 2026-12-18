// Find running copies of QLab on the network. QLab announces itself over
// Bonjour (mDNS/DNS-SD) as `_qlab._tcp`, one service per running QLab, with
// the Mac's `.local` host name and OSC port in its SRV record.
//
// This is a minimal one-shot mDNS browser: one PTR query to the multicast
// group from an ephemeral port, which responders answer with a unicast reply
// to that port (RFC 6762 §6.7). No dependency, and no need to bind 5353, which
// mDNSResponder already holds on a Mac.

import dgram from 'node:dgram';

export const SERVICE = '_qlab._tcp.local';
const MDNS_ADDRESS = '224.0.0.251';
const MDNS_PORT = 5353;
const TYPE = { A: 1, PTR: 12, TXT: 16, SRV: 33 };

function encodeName(name) {
  const parts = name.split('.').filter(Boolean);
  const out = [];
  for (const part of parts) {
    const bytes = Buffer.from(part, 'utf8');
    out.push(Buffer.from([bytes.length]), bytes);
  }
  out.push(Buffer.from([0]));
  return Buffer.concat(out);
}

/** A DNS query packet for PTR records of `service`. */
export function encodeQuery(service = SERVICE) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(1, 4); // one question
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(TYPE.PTR, 0);
  tail.writeUInt16BE(0x8001, 2); // class IN, unicast-response bit
  return Buffer.concat([header, encodeName(service), tail]);
}

function readName(buf, offset, depth = 0) {
  const labels = [];
  let pos = offset;
  let end = null;
  for (;;) {
    if (pos >= buf.length || depth > 20) throw new Error('bad DNS name');
    const len = buf[pos];
    if (len === 0) {
      pos += 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      const pointer = ((len & 0x3f) << 8) | buf[pos + 1];
      if (end === null) end = pos + 2;
      const { name } = readName(buf, pointer, depth + 1);
      if (name) labels.push(name);
      pos = -1;
      break;
    }
    labels.push(buf.toString('utf8', pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  return { name: labels.join('.'), next: end ?? pos };
}

/** Every resource record in a DNS packet, from all three sections. */
export function decodeRecords(buf) {
  const counts = [4, 6, 8, 10].map((o) => buf.readUInt16BE(o));
  let pos = 12;
  for (let i = 0; i < counts[0]; i += 1) pos = readName(buf, pos).next + 4;
  const records = [];
  const total = counts[1] + counts[2] + counts[3];
  for (let i = 0; i < total; i += 1) {
    const { name, next } = readName(buf, pos);
    const type = buf.readUInt16BE(next);
    const length = buf.readUInt16BE(next + 8);
    const data = next + 10;
    const record = { name: name.toLowerCase(), type };
    if (type === TYPE.PTR) {
      record.target = readName(buf, data).name;
    } else if (type === TYPE.SRV) {
      record.port = buf.readUInt16BE(data + 4);
      record.target = readName(buf, data + 6).name;
    } else if (type === TYPE.A) {
      record.address = [...buf.subarray(data, data + 4)].join('.');
    } else if (type === TYPE.TXT) {
      const txt = {};
      let p = data;
      while (p < data + length) {
        const n = buf[p];
        const entry = buf.toString('utf8', p + 1, p + 1 + n);
        const eq = entry.indexOf('=');
        if (eq > 0) txt[entry.slice(0, eq)] = entry.slice(eq + 1);
        p += 1 + n;
      }
      record.txt = txt;
    }
    records.push(record);
    pos = data + length;
  }
  return records;
}

/**
 * Turn the records gathered from every reply into services:
 * [{ instance, host, port, address?, uid? }].
 */
export function servicesFrom(records, service = SERVICE) {
  const byName = (type, name) =>
    records.find((r) => r.type === type && r.name === name.toLowerCase());
  const instances = new Set(
    records
      .filter((r) => r.type === TYPE.PTR && r.name === service.toLowerCase())
      .map((r) => r.target)
  );
  const found = [];
  for (const full of instances) {
    const srv = byName(TYPE.SRV, full);
    if (!srv) continue;
    const a = byName(TYPE.A, srv.target);
    const txt = byName(TYPE.TXT, full)?.txt ?? {};
    found.push({
      instance: full.slice(0, full.length - service.length - 1),
      host: srv.target,
      port: srv.port,
      ...(a && { address: a.address }),
      ...(txt.uid && { uid: txt.uid }),
    });
  }
  return found;
}

/** Ask the network for QLab, wait `timeoutMs` for answers. Never throws. */
export function browse({ timeoutMs = 800 } = {}) {
  return new Promise((resolve) => {
    const records = [];
    let done = false;
    let socket;
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      resolve([]);
      return;
    }
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // already closed
      }
      resolve(servicesFrom(records));
    };
    // always fires, whatever the socket does: discovery must come back
    const timer = setTimeout(finish, timeoutMs);
    socket.on('error', finish);
    socket.on('message', (msg) => {
      try {
        records.push(...decodeRecords(msg));
      } catch {
        // not a packet we can read; ignore it
      }
    });
    socket.bind(0, () => {
      const query = encodeQuery();
      socket.send(query, MDNS_PORT, MDNS_ADDRESS, () => {});
    });
  });
}
