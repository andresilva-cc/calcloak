// Standard CRC-32 implementation using a lazy-initialized lookup table.
// Returns an unsigned 32-bit integer.
let table: Uint32Array | null = null;

function getTable(): Uint32Array {
  if (table !== null) {
    return table;
  }
  table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c;
  }
  return table;
}

export function crc32(input: string): number {
  const tbl = getTable();
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < input.length; i++) {
    crc = (tbl[(crc ^ input.charCodeAt(i)) & 0xFF]! ^ (crc >>> 8)) >>> 0;
  }
  return ((crc ^ 0xFFFFFFFF) >>> 0);
}
