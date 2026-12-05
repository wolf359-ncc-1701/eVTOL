import fs from 'node:fs';
import { crc32, deflateRawSync } from 'node:zlib';

// A small, fixed download manifest keeps user files and credentials out of the archive.
const names = [
  'worker.mjs',
  'src/providers/capabilities.mjs',
  'src/providers/codex-runner.mjs',
  'src/providers/codex-text.mjs',
  'src/providers/provider-response.mjs',
  'src/providers/provider-turn.mjs',
  'src/providers/public-answer.mjs',
  'src/runtime/agent-runtime.mjs',
  'src/runtime/legacy-tools.mjs',
  'src/runtime/native-session.mjs',
  'src/runtime/room-reader.mjs',
  'src/runtime/room-session.mjs',
  'src/runtime/worker.mjs',
  '远程执行器.md',
];
const root = new URL('../../', import.meta.url);
export function workerKit() {
  const parts = [],
    directory = [];
  let offset = 0;
  for (const name of names) {
    const content = fs.readFileSync(new URL(name, root)),
      encoded = Buffer.from(name);
    const packed = deflateRawSync(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(crc32(content), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(encoded.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    local.copy(record, 6, 4, 30);
    record.writeUInt32LE(offset, 42);
    parts.push(local, encoded, packed);
    directory.push(record, encoded);
    offset += local.length + encoded.length + packed.length;
  }
  const central = Buffer.concat(directory),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, central, end]);
}
