const HEADER_BYTES = 32;
const ENTRY_BYTES = 128;
const MAGIC = 0x58444953; // SIDX
const FLAG_COMPLETED = 0x01;
const FLAG_DELETED = 0x02;
const FLAG_HAS_NOTES = 0x04;

function readCString(bytes) {
  const terminator = bytes.indexOf(0);
  const end = terminator === -1 ? bytes.length : terminator;
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, end));
}

export function parseRecentShotIndex(input) {
  const buffer = input instanceof ArrayBuffer
    ? input
    : input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
  const view = new DataView(buffer);
  if (view.byteLength < HEADER_BYTES) throw new Error('Shot index header is truncated');
  const magic = view.getUint32(0, true);
  if (magic !== MAGIC) throw new Error(`Invalid shot index magic 0x${magic.toString(16)}`);
  const version = view.getUint16(4, true);
  const entrySize = view.getUint16(6, true);
  const count = view.getUint32(8, true);
  if (entrySize !== ENTRY_BYTES) throw new Error(`Unsupported shot index entry size ${entrySize}`);
  const expected = HEADER_BYTES + count * ENTRY_BYTES;
  if (view.byteLength !== expected) throw new Error(`Shot index size mismatch: got ${view.byteLength}, expected ${expected}`);

  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const offset = HEADER_BYTES + i * ENTRY_BYTES;
    const flags = view.getUint8(offset + 15);
    if (flags & FLAG_DELETED) continue;
    const volumeRaw = view.getUint16(offset + 12, true);
    const ratingRaw = view.getUint8(offset + 14);
    const avgTempRaw = view.getUint16(offset + 96, true);
    const maxPressureRaw = view.getUint16(offset + 98, true);
    const avgFlowRaw = view.getUint16(offset + 100, true);
    entries.push({
      id: String(view.getUint32(offset, true)),
      timestamp: view.getUint32(offset + 4, true),
      durationMs: view.getUint32(offset + 8, true),
      volumeMl: volumeRaw > 0 ? volumeRaw / 10 : null,
      rating: ratingRaw > 0 ? ratingRaw : null,
      profileId: readCString(new Uint8Array(buffer, offset + 16, 32)),
      profileName: readCString(new Uint8Array(buffer, offset + 48, 48)),
      averageTemperatureC: avgTempRaw > 0 ? avgTempRaw / 10 : null,
      maximumPressureBar: maxPressureRaw > 0 ? maxPressureRaw / 10 : null,
      averageFlowMlPerSecond: avgFlowRaw > 0 ? avgFlowRaw / 100 : null,
      completed: Boolean(flags & FLAG_COMPLETED),
      hasNotes: Boolean(flags & FLAG_HAS_NOTES),
    });
  }
  entries.sort((a, b) => b.timestamp - a.timestamp);
  return { version, entries };
}
