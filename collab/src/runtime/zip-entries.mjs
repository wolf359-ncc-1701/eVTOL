import { crc32, deflateRawSync } from 'node:zlib';
export function zip(entries, method) {
  const local = [],
    central = [];
  let offset = 0;
  for (const [name, src] of Object.entries(entries)) {
    const n = Buffer.from(name),
      b = Buffer.from(src),
      packed = method === 8 ? deflateRawSync(b) : b;
    const l = Buffer.alloc(30),
      c = Buffer.alloc(46);
    l.writeUInt32LE(0x04034b50);
    l.writeUInt16LE(20, 4);
    l.writeUInt16LE(0x800, 6);
    l.writeUInt16LE(method, 8);
    l.writeUInt16LE(33, 12);
    l.writeUInt32LE(crc32(b), 14);
    l.writeUInt32LE(packed.length, 18);
    l.writeUInt32LE(b.length, 22);
    l.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50);
    c.writeUInt16LE(20, 4);
    l.copy(c, 6, 4, 30);
    c.writeUInt32LE(offset, 42);
    local.push(l, n, packed);
    central.push(c, n);
    offset += l.length + n.length + packed.length;
  }
  const d = Buffer.concat(central),
    e = Buffer.alloc(22),
    count = Object.keys(entries).length;
  e.writeUInt32LE(0x06054b50);
  e.writeUInt16LE(count, 8);
  e.writeUInt16LE(count, 10);
  e.writeUInt32LE(d.length, 12);
  e.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, d, e]);
}
