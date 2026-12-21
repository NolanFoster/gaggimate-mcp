import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyzeShotData, parseBinaryShot } from '../src/shot-log.js';
import { normalizeShotId, padShotId, sanitizeExistingNotes, shotNotesFieldsSchema } from '../src/shot-notes-schema.js';

function makeV8ShotLog({ sampleCount = 60, profileId = 'adapt', profileName = 'Adaptive v2', finalExitReason = 9 } = {}) {
  const headerSize = 512;
  const fieldsMask = 0x1fff; // bits 0..12
  const sampleSize = 13 * 2 + 2; // 28 bytes (4-byte elapsed t in v6+)
  const buf = Buffer.alloc(headerSize + sampleCount * sampleSize);

  buf.writeUInt32LE(0x544f4853, 0); // SHOT
  buf.writeUInt8(8, 4); // version
  buf.writeUInt8(sampleSize, 5);
  buf.writeUInt16LE(headerSize, 6);
  buf.writeUInt16LE(250, 8); // sampleInterval
  buf.writeUInt32LE(fieldsMask, 12);
  buf.writeUInt32LE(sampleCount, 16);
  buf.writeUInt32LE(sampleCount * 500, 20);
  buf.writeUInt32LE(1_700_000_000, 24);
  buf.write(profileId, 28, 32, 'utf8');
  buf.write(profileName, 60, 48, 'utf8');
  buf.writeUInt16LE(380, 108); // 38.0 g

  // Two phase transitions: sample 0 (Preinfusion), sample 10 (Extraction)
  const writeTransition = (idx, sampleIndex, phaseNumber, reason, name) => {
    const off = 110 + idx * 29;
    buf.writeUInt16LE(sampleIndex, off);
    buf.writeUInt8(phaseNumber, off + 2);
    buf.writeUInt8(reason, off + 3);
    buf.write(name, off + 4, 25, 'utf8');
  };
  writeTransition(0, 0, 0, 5, 'Preinfusion');
  writeTransition(1, 10, 1, finalExitReason, 'Extraction');
  const metaOffset = 110 + 12 * 29;
  buf.writeUInt8(2, metaOffset);
  buf.writeUInt8(finalExitReason, metaOffset + 1);
  buf.writeUInt16LE(120, metaOffset + 2);

  for (let i = 0; i < sampleCount; i += 1) {
    let off = headerSize + i * sampleSize;
    buf.writeUInt32LE(i * 500, off); off += 4; // t (ms)
    buf.writeUInt16LE(930, off); off += 2; // tt
    buf.writeUInt16LE(i < 20 ? 920 : 930, off); off += 2; // ct
    buf.writeUInt16LE(i < 10 ? 30 : 85, off); off += 2; // tp
    buf.writeUInt16LE(i < 10 ? 25 : i === 25 ? 92 : 80, off); off += 2; // cp
    buf.writeInt16LE(i < 10 ? 150 : 280, off); off += 2; // fl
    buf.writeInt16LE(250, off); off += 2; // tf
    buf.writeInt16LE(200, off); off += 2; // pf
    buf.writeInt16LE(i >= 12 ? 150 : 0, off); off += 2; // vf
    buf.writeUInt16LE(i >= 12 ? Math.min(380, (i - 11) * 8) : 0, off); off += 2; // v
    buf.writeUInt16LE(i >= 12 ? Math.min(380, (i - 11) * 8) : 0, off); off += 2; // ev
    buf.writeUInt16LE(350, off); off += 2; // pr
    buf.writeUInt16LE(0x0104, off); // si (activeScaleConnected + bluetoothScaleConnected)
  }

  return buf;
}

function makeLegacyScaleV6Log() {
  const headerSize = 512;
  const fieldsMask = 0x1fff;
  const sampleSize = 26; // 13 * 2 bytes (16-bit tick)
  const buf = Buffer.alloc(headerSize + 2 * sampleSize);
  buf.writeUInt32LE(0x544f4853, 0);
  buf.writeUInt8(6, 4);
  buf.writeUInt8(sampleSize, 5);
  buf.writeUInt16LE(headerSize, 6);
  buf.writeUInt16LE(250, 8);
  buf.writeUInt32LE(fieldsMask, 12);
  buf.writeUInt32LE(2, 16);
  buf.writeUInt32LE(500, 20);
  buf.writeUInt32LE(1_700_000_000, 24);
  buf.write('legacy', 28, 32, 'utf8');
  buf.write('Legacy', 60, 48, 'utf8');
  buf.writeUInt16LE(360, 108);
  // Sample 0 and 1
  buf.writeUInt16LE(0, headerSize);
  buf.writeUInt16LE(1, headerSize + sampleSize);
  return buf;
}

test('parseBinaryShot parses v8 logs, sliced Uint8Arrays, and legacyScaleV6 logs', () => {
  const v8Buf = makeV8ShotLog({ sampleCount: 60 });
  const padded = Buffer.concat([Buffer.from('pad!'), v8Buf, Buffer.from('end')]);
  const sliced = new Uint8Array(padded.buffer, padded.byteOffset + 4, v8Buf.length);

  const parsed = parseBinaryShot(sliced, '497');
  assert.equal(parsed.id, '497');
  assert.equal(parsed.version, 8);
  assert.equal(parsed.profile, 'Adaptive v2');
  assert.equal(parsed.volume, 38);
  assert.equal(parsed.incomplete, false);
  assert.equal(parsed.finalExitReasonLabel, 'Ratio target');
  assert.equal(parsed.phaseTransitions.length, 2);
  assert.equal(parsed.samples.length, 60);
  assert.equal(parsed.samples[0].phaseName, 'Preinfusion');
  assert.equal(parsed.samples[10].phaseName, 'Extraction');
  assert.equal(parsed.samples[0].systemInfo.activeScaleConnected, true);

  const legacy = parseBinaryShot(makeLegacyScaleV6Log(), '10');
  assert.equal(legacy.version, 6);
  assert.equal(legacy.samples[1].t, 250);
});

test('parseBinaryShot rejects corrupt magic, header size mismatch, and zero sample size', () => {
  assert.throws(() => parseBinaryShot(Buffer.alloc(8), '1'), /too small/);
  assert.throws(() => parseBinaryShot(Buffer.alloc(512), '1'), /magic/);

  const badMask = makeV8ShotLog({ sampleCount: 1 });
  badMask.writeUInt32LE(0, 12);
  badMask.writeUInt8(0, 5);
  assert.throws(() => parseBinaryShot(badMask, '1'), /empty field mask/);

  const badHeader = makeV8ShotLog({ sampleCount: 1 });
  badHeader.writeUInt16LE(128, 6);
  assert.throws(() => parseBinaryShot(badHeader, '1'), /header size mismatch/);
});

test('analyzeShotData computes metrics, observations, and preserves phase boundaries when downsampling', () => {
  const parsed = parseBinaryShot(makeV8ShotLog({ sampleCount: 60 }), '497');
  const analysis = analyzeShotData(parsed, {
    notes: { doseIn: '18.0', doseOut: '38.0', rating: 5, balanceTaste: 'balanced' },
    includeCurve: true,
    maxCurvePoints: 15,
  });

  assert.equal(analysis.brewRatio, 2.11);
  assert.equal(analysis.volumeMl, 38);
  assert.equal(analysis.recordedVolumeMl, 38);

  const overridden = analyzeShotData(parsed, {
    notes: { doseIn: '18.0', doseOut: '45.0' },
  });
  assert.equal(overridden.volumeMl, 45);
  assert.equal(overridden.recordedVolumeMl, 38);
  assert.equal(overridden.brewRatio, 2.5);
  assert.equal(analysis.timeToFirstDropMs, 6000);
  assert.equal(analysis.metrics.peakPressureBar, 9.2);
  assert.equal(analysis.phaseSummaries.length, 2);
  assert.equal(analysis.phaseSummaries[0].startMs, 0);
  assert.equal(analysis.phaseSummaries[0].endMs, 5000);
  assert.equal(analysis.phaseSummaries[0].durationMs, 5000);
  assert.equal(analysis.phaseSummaries[1].startMs, 5000);
  assert.equal(analysis.phaseSummaries[1].endMs, 30000);
  assert.equal(analysis.phaseSummaries[1].durationMs, 25000);
  assert.equal(analysis.downsampled, true);
  assert.equal(analysis.curve.length, 15);
  assert.ok(analysis.curve.some(pt => pt.tMs === 0));
  assert.ok(analysis.curve.some(pt => pt.tMs === 5000)); // phase transition sampleIndex=10
  assert.ok(analysis.curve.some(pt => pt.pressureBar === 9.2)); // peak pressure preserved
  assert.ok(analysis.curve.some(pt => pt.tMs === 29500)); // final sample
});

test('shot-notes helpers normalize IDs, sanitize firmware notes, and enforce schema bounds', () => {
  assert.equal(normalizeShotId('000497'), '497');
  assert.equal(padShotId('497'), '000497');
  assert.deepEqual(sanitizeExistingNotes({ id: '497', rating: 4, extra: 'drop', doseIn: null }), { rating: 4 });
  assert.throws(() => shotNotesFieldsSchema.parse({ notes: 'x'.repeat(201) }));
  assert.throws(() => shotNotesFieldsSchema.parse({ doseIn: 'abc' }));
});
