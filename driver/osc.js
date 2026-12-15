// OSC 1.0 messages, framed for TCP with double-END SLIP (RFC 1055), which is
// what QLab expects on port 53000 ("as required by the OSC 1.1 specification").
// Just enough of OSC for QLab: string, int32, float32, blob, true/false.

const END = 0xc0;
const ESC = 0xdb;
const ESC_END = 0xdc;
const ESC_ESC = 0xdd;

const pad4 = (n) => (4 - (n % 4)) % 4;

function oscString(str) {
  const bytes = Buffer.from(String(str), 'utf8');
  return Buffer.concat([bytes, Buffer.alloc(1 + pad4(bytes.length + 1))]);
}

/**
 * encodeMessage('/workspace/X/connect', ['secret']) -> Buffer
 * Numbers that are integers go as int32, others as float32. Wrap a number as
 * { type: 'f', value } to force a float.
 */
export function encodeMessage(address, args = []) {
  let tags = ',';
  const parts = [];
  for (const arg of args) {
    if (arg && typeof arg === 'object' && 'type' in arg) {
      if (arg.type === 'f') {
        tags += 'f';
        const b = Buffer.alloc(4);
        b.writeFloatBE(arg.value);
        parts.push(b);
        continue;
      }
      throw new TypeError(`unsupported OSC type ${arg.type}`);
    }
    if (typeof arg === 'string') {
      tags += 's';
      parts.push(oscString(arg));
    } else if (typeof arg === 'number') {
      const b = Buffer.alloc(4);
      if (Number.isInteger(arg)) {
        tags += 'i';
        b.writeInt32BE(arg);
      } else {
        tags += 'f';
        b.writeFloatBE(arg);
      }
      parts.push(b);
    } else if (typeof arg === 'boolean') {
      tags += arg ? 'T' : 'F';
    } else if (Buffer.isBuffer(arg)) {
      tags += 'b';
      const size = Buffer.alloc(4);
      size.writeInt32BE(arg.length);
      parts.push(size, arg, Buffer.alloc(pad4(arg.length)));
    } else {
      throw new TypeError(`unsupported OSC argument ${typeof arg}`);
    }
  }
  return Buffer.concat([oscString(address), oscString(tags), ...parts]);
}

function readString(buf, offset) {
  let end = offset;
  while (end < buf.length && buf[end] !== 0) end += 1;
  if (end >= buf.length) throw new Error('unterminated OSC string');
  const value = buf.toString('utf8', offset, end);
  const next = end + 1;
  return { value, next: next + pad4(next) };
}

/** Buffer -> [{ address, args }] (a bundle yields every message inside it). */
export function decodePacket(buf) {
  if (buf.length >= 8 && buf.toString('ascii', 0, 8) === '#bundle\0') {
    const out = [];
    let offset = 16; // "#bundle\0" + 8-byte timetag
    while (offset + 4 <= buf.length) {
      const size = buf.readInt32BE(offset);
      offset += 4;
      out.push(...decodePacket(buf.subarray(offset, offset + size)));
      offset += size;
    }
    return out;
  }
  const { value: address, next } = readString(buf, 0);
  if (!address.startsWith('/')) throw new Error('not an OSC message');
  if (next >= buf.length) return [{ address, args: [] }];
  const tagged = readString(buf, next);
  const tags = tagged.value;
  let offset = tagged.next;
  const args = [];
  for (const tag of tags.slice(1)) {
    switch (tag) {
      case 's':
      case 'S': {
        const s = readString(buf, offset);
        args.push(s.value);
        offset = s.next;
        break;
      }
      case 'i':
        args.push(buf.readInt32BE(offset));
        offset += 4;
        break;
      case 'f':
        args.push(buf.readFloatBE(offset));
        offset += 4;
        break;
      case 'd':
        args.push(buf.readDoubleBE(offset));
        offset += 8;
        break;
      case 'h':
        args.push(Number(buf.readBigInt64BE(offset)));
        offset += 8;
        break;
      case 'b': {
        const size = buf.readInt32BE(offset);
        offset += 4;
        args.push(Buffer.from(buf.subarray(offset, offset + size)));
        offset += size + pad4(size);
        break;
      }
      case 'T':
        args.push(true);
        break;
      case 'F':
        args.push(false);
        break;
      case 'N':
        args.push(null);
        break;
      default:
        throw new Error(`unsupported OSC type tag ${tag}`);
    }
  }
  return [{ address, args }];
}

/** One packet -> one SLIP frame, END on both sides. */
export function slipEncode(packet) {
  const out = [END];
  for (const byte of packet) {
    if (byte === END) out.push(ESC, ESC_END);
    else if (byte === ESC) out.push(ESC, ESC_ESC);
    else out.push(byte);
  }
  out.push(END);
  return Buffer.from(out);
}

/** A stateful SLIP decoder: feed it socket chunks, it calls onPacket per frame. */
export class SlipDecoder {
  constructor(onPacket) {
    this.onPacket = onPacket;
    this.bytes = [];
    this.escaped = false;
  }

  push(chunk) {
    for (const byte of chunk) {
      if (this.escaped) {
        this.escaped = false;
        if (byte === ESC_END) this.bytes.push(END);
        else if (byte === ESC_ESC) this.bytes.push(ESC);
        else this.bytes.push(byte); // protocol violation; keep the byte
      } else if (byte === ESC) {
        this.escaped = true;
      } else if (byte === END) {
        if (this.bytes.length) {
          const packet = Buffer.from(this.bytes);
          this.bytes = [];
          this.onPacket(packet);
        }
      } else {
        this.bytes.push(byte);
      }
    }
  }
}
