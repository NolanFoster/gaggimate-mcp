// Binary .slog parser matching GaggiMate firmware shot_log_format.h / parseBinaryShot.js.

const HEADER_SIZE_V4 = 128;
const HEADER_SIZE_V5 = 512;
const MAGIC = 0x544f4853; // 'SHOT'

const TEMP_SCALE = 10;
const PRESSURE_SCALE = 10;
const FLOW_SCALE = 100;
const WEIGHT_SCALE = 10;
const RESISTANCE_SCALE = 100;

const FIELD_BITS = {
  T: 0,
  TT: 1,
  CT: 2,
  TP: 3,
  CP: 4,
  FL: 5,
  TF: 6,
  PF: 7,
  VF: 8,
  V: 9,
  EV: 10,
  PR: 11,
  SI: 12,
  WP: 13,
};

const FIELD_DEFS = {
  [FIELD_BITS.T]: {
    name: 't',
    type: 'uint16',
    scale: null,
    transform: (val, sampleInterval) => val * sampleInterval,
  },
  [FIELD_BITS.TT]: { name: 'tt', type: 'uint16', scale: TEMP_SCALE },
  [FIELD_BITS.CT]: { name: 'ct', type: 'uint16', scale: TEMP_SCALE },
  [FIELD_BITS.TP]: { name: 'tp', type: 'uint16', scale: PRESSURE_SCALE },
  [FIELD_BITS.CP]: { name: 'cp', type: 'uint16', scale: PRESSURE_SCALE },
  [FIELD_BITS.FL]: { name: 'fl', type: 'int16', scale: FLOW_SCALE },
  [FIELD_BITS.TF]: { name: 'tf', type: 'int16', scale: FLOW_SCALE },
  [FIELD_BITS.PF]: { name: 'pf', type: 'int16', scale: FLOW_SCALE },
  [FIELD_BITS.VF]: { name: 'vf', type: 'int16', scale: FLOW_SCALE },
  [FIELD_BITS.V]: { name: 'v', type: 'uint16', scale: WEIGHT_SCALE },
  [FIELD_BITS.EV]: { name: 'ev', type: 'uint16', scale: WEIGHT_SCALE },
  [FIELD_BITS.PR]: { name: 'pr', type: 'uint16', scale: RESISTANCE_SCALE },
  [FIELD_BITS.SI]: {
    name: 'systemInfo',
    type: 'uint16',
    scale: null,
    transform: val => ({
      raw: val,
      shotStartedVolumetric: !!(val & 0x0001),
      currentlyVolumetric: !!(val & 0x0002),
      bluetoothScaleConnected: !!(val & 0x0004),
      volumetricAvailable: !!(val & 0x0008),
      extendedRecording: !!(val & 0x0010),
      processIsBrew: !!(val & 0x0020),
      targetIsVolumetric: !!(val & 0x0040),
      phaseHasVolumetric: !!(val & 0x0080),
      activeScaleConnected: !!(val & 0x0100),
    }),
  },
  [FIELD_BITS.WP]: { name: 'wp', type: 'uint16', scale: WEIGHT_SCALE },
};

export const PHASE_EXIT_REASON_LABELS = {
  0: 'Unknown',
  1: 'Volumetric target',
  2: 'Pressure target',
  3: 'Flow target',
  4: 'Pumped target',
  5: 'Duration',
  6: 'Safety timeout',
  7: 'Aborted',
  8: 'Hold released',
  9: 'Ratio target',
};

function decodeCString(bytes) {
  const terminator = bytes.indexOf(0);
  const end = terminator === -1 ? bytes.length : terminator;
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, end));
}

function countSetBits(n) {
  let count = 0;
  let value = n >>> 0;
  while (value) {
    count += value & 1;
    value >>>= 1;
  }
  return count;
}

function parsePhaseTransitions(view, transitionCount) {
  const transitions = [];
  const baseOffset = 110;
  const maxCount = Math.min(transitionCount, 12);

  for (let i = 0; i < maxCount; i += 1) {
    const offset = baseOffset + i * 29;
    if (offset + 29 > view.byteLength) break;
    const sampleIndex = view.getUint16(offset, true);
    const phaseNumber = view.getUint8(offset + 2);
    const transitionReason = view.getUint8(offset + 3);
    const phaseNameBytes = new Uint8Array(view.buffer, view.byteOffset + offset + 4, 25);
    const phaseName = decodeCString(phaseNameBytes);
    transitions.push({
      sampleIndex,
      phaseNumber,
      phaseName,
      transitionReason,
      transitionReasonLabel: PHASE_EXIT_REASON_LABELS[transitionReason] ?? 'Unknown',
    });
  }

  return transitions;
}

export function parseBinaryShot(input, id) {
  const view = input instanceof ArrayBuffer
    ? new DataView(input)
    : ArrayBuffer.isView(input)
      ? new DataView(input.buffer, input.byteOffset, input.byteLength)
      : (() => { throw new Error('Invalid shot log buffer'); })();

  if (view.byteLength < 16) throw new Error('Shot log file too small for header');

  const magic = view.getUint32(0, true);
  if (magic !== MAGIC) {
    throw new Error(`Invalid shot log magic: expected 0x${MAGIC.toString(16)}, got 0x${magic.toString(16)}`);
  }

  const version = view.getUint8(4);
  const deviceSampleSize = view.getUint8(5);
  const headerSize = view.getUint16(6, true);
  const expectedHeaderSize = version <= 4 ? HEADER_SIZE_V4 : HEADER_SIZE_V5;

  if (view.byteLength < expectedHeaderSize) {
    throw new Error(`Shot log too small for v${version} header: need ${expectedHeaderSize} bytes, got ${view.byteLength}`);
  }
  if (headerSize !== expectedHeaderSize) {
    throw new Error(`Shot log header size mismatch for v${version}: expected ${expectedHeaderSize}, got ${headerSize}`);
  }

  const sampleInterval = view.getUint16(8, true);
  const fieldsMask = view.getUint32(12, true);
  const sampleCountHeader = view.getUint32(16, true);
  const durationHeader = view.getUint32(20, true);
  const startEpoch = view.getUint32(24, true);
  const profileId = decodeCString(new Uint8Array(view.buffer, view.byteOffset + 28, 32));
  const profileName = decodeCString(new Uint8Array(view.buffer, view.byteOffset + 60, 48));
  const finalWeightHeader = view.getUint16(108, true);

  let phaseTransitions = [];
  let finalExitReason = 0;
  let brewDelay = 0;
  if (version >= 5) {
    const metaOffset = 110 + 12 * 29;
    const transitionCount = view.getUint8(metaOffset);
    phaseTransitions = parsePhaseTransitions(view, transitionCount);
    finalExitReason = view.getUint8(metaOffset + 1);
    brewDelay = view.getUint16(metaOffset + 2, true);
  }

  const legacyScaleV6 = version === 6 && deviceSampleSize === 26 && fieldsMask === 0x1fff;
  const elapsedTimestamp = version >= 6 && !legacyScaleV6;
  const fieldCount = countSetBits(fieldsMask);
  const expectedSampleSize = fieldCount * 2 + (elapsedTimestamp ? 2 : 0);

  if (fieldsMask === 0 || deviceSampleSize === 0) {
    throw new Error('Shot log has empty field mask or zero sample size');
  }
  if (deviceSampleSize !== expectedSampleSize) {
    throw new Error(`Shot log field mask indicates ${expectedSampleSize} bytes/sample, got ${deviceSampleSize}`);
  }

  const fieldLayout = [];
  for (let bitPos = 0; bitPos < 32; bitPos += 1) {
    if (fieldsMask & (1 << bitPos)) {
      const def = FIELD_DEFS[bitPos];
      fieldLayout.push(def
        ? { ...def, bitPos }
        : { name: `unknown_${bitPos}`, type: 'uint16', scale: null, bitPos });
    }
  }

  const dataBytes = view.byteLength - headerSize;
  const sampleSize = deviceSampleSize;
  const fullSampleBytes = Math.floor(dataBytes / sampleSize) * sampleSize;
  const trailingBytes = dataBytes - fullSampleBytes;
  const inferredSamples = fullSampleBytes / sampleSize;
  const maxSamples = sampleCountHeader
    ? Math.min(sampleCountHeader, inferredSamples)
    : inferredSamples;

  const samples = [];
  for (let i = 0; i < maxSamples; i += 1) {
    let offset = headerSize + i * sampleSize;
    const sample = {};
    for (const field of fieldLayout) {
      let rawValue;
      if (elapsedTimestamp && field.bitPos === FIELD_BITS.T) {
        rawValue = view.getUint32(offset, true);
      } else if (field.type === 'int16') {
        rawValue = view.getInt16(offset, true);
      } else {
        rawValue = view.getUint16(offset, true);
      }

      if (elapsedTimestamp && field.bitPos === FIELD_BITS.T) {
        sample[field.name] = rawValue;
        offset += 4;
      } else if (field.transform) {
        sample[field.name] = field.transform(rawValue, sampleInterval);
        offset += 2;
      } else if (field.scale) {
        sample[field.name] = rawValue / field.scale;
        offset += 2;
      } else {
        sample[field.name] = rawValue;
        offset += 2;
      }
    }

    if (version >= 5) {
      let currentPhase = 0;
      let phaseName = 'Phase 1';
      for (const transition of phaseTransitions) {
        if (i >= transition.sampleIndex) {
          currentPhase = transition.phaseNumber;
          phaseName = transition.phaseName;
        } else {
          break;
        }
      }
      sample.phaseNumber = currentPhase;
      sample.phaseDisplayNumber = currentPhase + 1;
      sample.phaseName = phaseName;
    }

    if (sample.systemInfo && !legacyScaleV6 && version < 8) {
      sample.systemInfo.activeScaleConnected = sample.systemInfo.bluetoothScaleConnected;
    }

    samples.push(sample);
  }

  const lastT = samples.length ? (samples[samples.length - 1].t ?? 0) : 0;
  const incomplete = sampleCountHeader === 0
    || trailingBytes !== 0
    || (sampleCountHeader > 0 && sampleCountHeader > inferredSamples);
  const effectiveDuration = !incomplete && durationHeader ? durationHeader : lastT;

  const headerVolume = finalWeightHeader ? finalWeightHeader / WEIGHT_SCALE : 0;
  const sampleVolume = samples.length ? (samples[samples.length - 1].v ?? 0) : 0;
  const volume = headerVolume > 0 ? headerVolume : sampleVolume > 0 ? sampleVolume : null;

  return {
    id: String(id),
    version,
    profile: profileName,
    profileId,
    timestamp: startEpoch,
    duration: effectiveDuration,
    samples,
    volume,
    incomplete,
    sampleInterval,
    fieldsMask,
    trailingBytes,
    samplesExpected: sampleCountHeader,
    phaseTransitions,
    finalExitReason,
    finalExitReasonLabel: PHASE_EXIT_REASON_LABELS[finalExitReason] ?? 'Unknown',
    brewDelay,
  };
}

function round(value, decimals = 2) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Number(value.toFixed(decimals));
}

function avg(values) {
  const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v));
  if (valid.length === 0) return null;
  return valid.reduce((sum, v) => sum + v, 0) / valid.length;
}

function downsampleSamples(samples, phaseTransitions, maxPoints) {
  if (samples.length <= maxPoints) {
    return { curve: samples, downsampled: false };
  }

  const pinned = new Set([0, samples.length - 1]);
  for (const t of phaseTransitions) {
    if (t.sampleIndex >= 0 && t.sampleIndex < samples.length) pinned.add(t.sampleIndex);
  }

  let peakIdx = 0;
  let peakP = -Infinity;
  for (let i = 0; i < samples.length; i += 1) {
    const cp = samples[i].cp;
    if (typeof cp === 'number' && cp > peakP) {
      peakP = cp;
      peakIdx = i;
    }
  }
  pinned.add(peakIdx);

  const selected = new Set(pinned);
  const step = (samples.length - 1) / Math.max(1, maxPoints - 1);
  for (let i = 0; i < maxPoints && selected.size < maxPoints; i += 1) {
    selected.add(Math.min(samples.length - 1, Math.round(i * step)));
  }

  const orderedIndices = [...selected].sort((a, b) => a - b);
  return {
    curve: orderedIndices.map(idx => samples[idx]),
    downsampled: true,
  };
}

export function analyzeShotData(parsed, { notes = null, includeCurve = false, maxCurvePoints = 40 } = {}) {
  const samples = Array.isArray(parsed.samples) ? parsed.samples : [];
  const temps = samples.map(s => s.ct).filter(v => typeof v === 'number' && Number.isFinite(v));
  const pressures = samples.map(s => s.cp).filter(v => typeof v === 'number' && Number.isFinite(v));
  const flows = samples.map(s => s.fl).filter(v => typeof v === 'number' && Number.isFinite(v));

  const avgTempC = round(avg(temps), 1);
  const minTempC = temps.length ? round(Math.min(...temps), 1) : null;
  const maxTempC = temps.length ? round(Math.max(...temps), 1) : null;
  const tempRangeC = minTempC !== null && maxTempC !== null ? round(maxTempC - minTempC, 1) : null;
  const peakPressureBar = pressures.length ? round(Math.max(...pressures), 2) : null;
  const avgPressureBar = round(avg(pressures), 2);
  const peakFlowMlPerSecond = flows.length ? round(Math.max(...flows), 2) : null;
  const avgFlowMlPerSecond = round(avg(flows), 2);

  const firstDropSample = samples.find(s => (typeof s.v === 'number' && s.v > 0.1) || (typeof s.vf === 'number' && s.vf > 0.1));
  const timeToFirstDropMs = firstDropSample?.t ?? null;

  const doseInNum = notes?.doseIn ? Number(notes.doseIn) : NaN;
  const doseOutNum = notes?.doseOut ? Number(notes.doseOut) : NaN;
  const recordedVolumeMl = round(parsed.volume, 1);
  const effectiveYield = Number.isFinite(doseOutNum) && doseOutNum > 0
    ? doseOutNum
    : parsed.volume;
  const brewRatio = Number.isFinite(doseInNum) && doseInNum > 0 && typeof effectiveYield === 'number' && effectiveYield > 0
    ? round(effectiveYield / doseInNum, 2)
    : (notes?.ratio ? Number(notes.ratio) : null);

  const phaseSummaries = [];
  if (parsed.phaseTransitions.length > 0 && samples.length > 0) {
    const transitions = parsed.phaseTransitions;
    for (let i = 0; i < transitions.length; i += 1) {
      const startIdx = transitions[i].sampleIndex;
      const endIdx = i + 1 < transitions.length ? transitions[i + 1].sampleIndex : samples.length;
      const slice = samples.slice(startIdx, Math.max(startIdx, endIdx));
      if (slice.length === 0) continue;
      const startMs = slice[0].t ?? 0;
      const lastSliceMs = slice[slice.length - 1].t ?? startMs;
      const isLastPhase = i + 1 >= transitions.length;
      const endMs = isLastPhase
        ? Math.max(lastSliceMs, parsed.duration || 0)
        : (samples[endIdx]?.t ?? lastSliceMs);
      const slicePressures = slice.map(s => s.cp).filter(v => typeof v === 'number');
      phaseSummaries.push({
        phaseNumber: transitions[i].phaseNumber,
        phaseName: transitions[i].phaseName || `Phase ${transitions[i].phaseNumber + 1}`,
        startMs,
        endMs,
        durationMs: Math.max(0, endMs - startMs),
        peakPressureBar: slicePressures.length ? round(Math.max(...slicePressures), 2) : null,
        avgFlowMlPerSecond: round(avg(slice.map(s => s.fl)), 2),
        avgTempC: round(avg(slice.map(s => s.ct)), 1),
        transitionReasonLabel: transitions[i].transitionReasonLabel,
      });
    }
  }

  const observations = [];
  if (parsed.incomplete) observations.push('Shot log is incomplete or truncated.');
  if (parsed.finalExitReason === 7) observations.push('Shot ended early (Aborted).');
  if (parsed.finalExitReason === 6) observations.push('Shot hit the firmware safety timeout.');
  if (tempRangeC !== null && tempRangeC > 2) {
    observations.push(`Temperature varied by ${tempRangeC} °C (${minTempC}–${maxTempC} °C).`);
  }
  if (peakFlowMlPerSecond !== null && peakFlowMlPerSecond > 4.5 && parsed.duration > 10_000) {
    observations.push(`Peak flow reached ${peakFlowMlPerSecond} ml/s, which may indicate a coarse grind or channeling.`);
  }
  if (parsed.duration > 0 && parsed.duration < 18_000 && parsed.finalExitReason !== 7) {
    observations.push(`Short extraction (${(parsed.duration / 1000).toFixed(1)}s) — consider grinding finer if it tastes sour or thin.`);
  } else if (parsed.duration > 45_000 && parsed.finalExitReason !== 7) {
    observations.push(`Long extraction (${(parsed.duration / 1000).toFixed(1)}s) — consider grinding coarser if it tastes bitter or astringent.`);
  }

  const result = {
    id: parsed.id,
    version: parsed.version,
    profile: parsed.profile,
    profileId: parsed.profileId,
    timestamp: parsed.timestamp,
    durationMs: parsed.duration,
    volumeMl: round(effectiveYield, 1),
    recordedVolumeMl,
    brewRatio,
    timeToFirstDropMs,
    incomplete: parsed.incomplete,
    finalExitReasonLabel: parsed.finalExitReasonLabel,
    brewDelayMs: parsed.brewDelay,
    sampleCount: samples.length,
    metrics: {
      avgTempC,
      minTempC,
      maxTempC,
      tempRangeC,
      peakPressureBar,
      avgPressureBar,
      peakFlowMlPerSecond,
      avgFlowMlPerSecond,
    },
    phaseSummaries,
    observations,
    notes: notes ?? null,
  };

  if (includeCurve) {
    const { curve, downsampled } = downsampleSamples(samples, parsed.phaseTransitions, maxCurvePoints);
    result.downsampled = downsampled;
    result.curve = curve.map(s => ({
      tMs: s.t ?? 0,
      phase: s.phaseName ?? null,
      tempC: round(s.ct, 1),
      pressureBar: round(s.cp, 2),
      flowMlPerSecond: round(s.fl, 2),
      weightG: round(s.v, 1),
    }));
  }

  return result;
}
