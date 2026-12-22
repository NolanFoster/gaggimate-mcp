const MODE_LABELS = {
  0: 'Standby',
  1: 'Brew',
  2: 'Steam',
  3: 'Water',
  4: 'Grind',
};

const MODE_NAME_LABELS = {
  standby: 'Standby',
  brew: 'Brew',
  steam: 'Steam',
  water: 'Water',
  grind: 'Grind',
  unknown: 'Unknown',
};

const WARNING_LABELS = {
  water: 'Low water',
  flush: 'Flush recommended',
  switch: 'Steam switch active',
  scaleConnected: 'Scale connection',
  scaleBattery: 'Low scale battery',
  temperature: 'Temperature',
  backflush: 'Backflush due',
  descaling: 'Descaling due',
};

const SEVERITY_LABELS = {
  0: 'ignore',
  1: 'warning',
  2: 'error',
};

function fmtNum(value, decimals = 1) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Number(value.toFixed(decimals));
  return String(rounded);
}

function fmtDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  return `${(ms / 1000).toFixed(1)}s`;
}

function fmtTimestamp(epochSeconds) {
  if (typeof epochSeconds !== 'number' || !Number.isFinite(epochSeconds) || epochSeconds <= 0) return '—';
  return new Date(epochSeconds * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

export function toolResult({ text, data }) {
  return {
    content: [{ type: 'text', text }],
    structuredContent: data,
  };
}

export function markOfflineResult({ text, data }, cachedAt) {
  const banner = `> **Offline (cached snapshot from ${cachedAt}):** GaggiMate is currently unreachable (likely powered off).`;
  return toolResult({
    text: `${banner}\n\n${text}`,
    data: { ...data, cached: true, cachedAt, machineReachable: false },
  });
}

export function formatMachineInfo({ firmware, scale }) {
  const lines = ['**GaggiMate Machine Info**'];

  if (firmware) {
    lines.push('', 'Firmware:');
    if (firmware.hardware) lines.push(`- Hardware: ${firmware.hardware}`);
    if (firmware.displayVersion) {
      lines.push(`- Display: ${firmware.displayVersion}${firmware.displayUpdateAvailable ? ' (update available)' : ''}`);
    }
    if (firmware.controllerVersion) {
      lines.push(`- Controller: ${firmware.controllerVersion}${firmware.controllerUpdateAvailable ? ' (update available)' : ''}`);
    }
    if (firmware.latestVersion) lines.push(`- Latest available: ${firmware.latestVersion}`);
    if (firmware.channel) lines.push(`- Update channel: ${firmware.channel}`);
    if (firmware.updating) lines.push('- **Update currently in progress**');
  } else {
    lines.push('', 'Firmware: *(unavailable)*');
  }

  if (scale) {
    lines.push('', 'Bluetooth scale:');
    if (scale.connected) {
      const battery = typeof scale.battery === 'number' ? `, battery ${scale.battery}%` : '';
      const rssi = typeof scale.rssi === 'number' ? `, ${scale.rssi} dBm` : '';
      lines.push(`- Connected: **${scale.name || 'Unnamed scale'}**${battery}${rssi}`);
    } else {
      lines.push('- Connected: no');
    }
    if (scale.savedName || scale.saved) {
      lines.push(`- Saved scale: ${scale.savedName || scale.saved}`);
    }
  } else {
    lines.push('', 'Bluetooth scale: *(unavailable)*');
  }

  return {
    text: lines.join('\n'),
    data: { firmware: firmware ?? null, scale: scale ?? null },
  };
}

export function formatModeChangeResult(result) {
  const statusData = formatMachineStatus(result.status).data;
  const {
    temperatureC,
    targetTemperatureC,
    activeProfile,
    waterLevelPercent,
    activeWarnings,
  } = statusData;

  const prevLabel = MODE_NAME_LABELS[result.previousMode] ?? result.previousMode;
  const modeLabel = MODE_NAME_LABELS[result.mode] ?? result.mode;

  let heatingState = 'unknown';
  if (result.mode === 'standby') {
    heatingState = 'off';
  } else if (temperatureC !== null && targetTemperatureC !== null && targetTemperatureC > 0) {
    if (Math.abs(temperatureC - targetTemperatureC) <= 1.5) {
      heatingState = 'at_temperature';
    } else {
      heatingState = temperatureC > targetTemperatureC ? 'cooling' : 'heating';
    }
  }

  const lines = [
    result.changed
      ? `**GaggiMate Mode Changed: ${prevLabel} → ${modeLabel}**`
      : `**GaggiMate Already in ${modeLabel} Mode**`,
  ];

  if (result.remappedByDualBoiler) {
    lines.push(`- Dual-boiler machine mapped \`${result.requestedMode}\` to **${modeLabel}** mode.`);
  }
  if (result.profileSelected && activeProfile) {
    lines.push(`- Selected profile: **${activeProfile.label}** (\`${activeProfile.id}\`)`);
  } else if (activeProfile && result.mode === 'brew') {
    lines.push(`- Active profile: **${activeProfile.label}** (\`${activeProfile.id}\`)`);
  }

  if (result.mode === 'standby') {
    const tempSuffix = temperatureC !== null ? ` (current temp: ${fmtNum(temperatureC)} °C)` : '';
    lines.push(`- Heater: **off**${tempSuffix}`);
  } else if (temperatureC !== null && targetTemperatureC !== null && targetTemperatureC > 0) {
    const stateText = {
      at_temperature: 'at temperature',
      cooling: 'cooling',
      heating: 'preheating',
    }[heatingState];
    lines.push(`- Temperature: ${fmtNum(temperatureC)} °C / ${fmtNum(targetTemperatureC)} °C target (${stateText})`);
  } else if (temperatureC !== null) {
    lines.push(`- Temperature: ${fmtNum(temperatureC)} °C`);
  }

  if (waterLevelPercent !== null) {
    lines.push(`- Water tank: ${waterLevelPercent}%`);
  }
  if (activeWarnings.length > 0) {
    lines.push(`- Active warnings: ${activeWarnings.map(w => `[${w.severity}] ${w.label}`).join('; ')}`);
  }

  return {
    text: lines.join('\n'),
    data: {
      changed: result.changed,
      requestedMode: result.requestedMode,
      mode: result.mode,
      modeLabel,
      previousMode: result.previousMode,
      remappedByDualBoiler: result.remappedByDualBoiler,
      profileSelected: result.profileSelected,
      heatingState,
      temperatureC,
      targetTemperatureC,
      activeProfile,
      waterLevelPercent,
      activeWarnings,
    },
  };
}

export function formatMachineStatus(raw) {
  const modeCode = typeof raw.m === 'number' ? raw.m : null;
  const mode = modeCode !== null ? (MODE_LABELS[modeCode] ?? `Mode ${modeCode}`) : 'Unknown';
  const systemState = raw.sys?.s ?? 'unknown';
  const systemMessage = raw.sys?.m || '';
  const errorCode = typeof raw.sys?.c === 'number' ? raw.sys.c : 0;
  const activeProfile = raw.p ? { id: raw.puid ?? null, label: raw.p } : null;

  const temperatureC = typeof raw.ct === 'number' ? Number(raw.ct.toFixed(1)) : null;
  const targetTemperatureC = typeof raw.tt === 'number' ? Number(raw.tt.toFixed(1)) : null;
  const pressureBar = typeof raw.pr === 'number' ? Number(raw.pr.toFixed(2)) : null;
  const targetPressureBar = typeof raw.pt === 'number' ? Number(raw.pt.toFixed(2)) : null;
  const flowMlPerSecond = typeof raw.fl === 'number' ? Number(raw.fl.toFixed(2)) : null;
  const weightGrams = typeof raw.cw === 'number' ? Number(raw.cw.toFixed(1)) : null;
  const waterLevelPercent = typeof raw.wl === 'number' ? raw.wl : null;
  const scaleSource = raw.scaleSource ?? null;
  const link = raw.lnk ?? null;
  const rssiDbm = typeof raw.rssi === 'number' && link === 'ble' ? raw.rssi : null;

  const activeWarnings = Array.isArray(raw.warn)
    ? raw.warn
      .filter(w => w && w.a === true && w.l !== 0)
      .map(w => ({
        key: w.k,
        label: WARNING_LABELS[w.k] ?? w.k,
        severity: SEVERITY_LABELS[w.l] ?? 'warning',
      }))
    : [];

  const activeProcess = raw.process && typeof raw.process === 'object'
    ? {
      active: Boolean(raw.process.a),
      stage: raw.process.s ?? null,
      label: raw.process.l ?? null,
      elapsedMs: typeof raw.process.e === 'number' ? raw.process.e : null,
      targetType: raw.process.tt ?? null,
      phaseTarget: typeof raw.process.pt === 'number' ? raw.process.pt : null,
      phaseProgress: typeof raw.process.pp === 'number' ? raw.process.pp : null,
    }
    : null;

  const data = {
    state: systemState,
    stateMessage: systemMessage || null,
    errorCode,
    mode,
    activeProfile,
    temperatureC,
    targetTemperatureC,
    pressureBar,
    targetPressureBar,
    flowMlPerSecond,
    weightGrams,
    waterLevelPercent,
    scale: {
      source: scaleSource,
      batteryPercent: typeof raw.sbat === 'number' ? raw.sbat : null,
    },
    controllerLink: link,
    controllerRssiDbm: rssiDbm,
    activeWarnings,
    process: activeProcess,
  };

  const lines = [
    `**GaggiMate Status: ${systemState}** (${mode})`,
  ];
  if (systemMessage) lines.push(`- State message: ${systemMessage}`);
  if (errorCode) lines.push(`- Controller error code: ${errorCode}`);
  if (activeProfile) {
    lines.push(`- Active profile: **${activeProfile.label}**${activeProfile.id ? ` (\`${activeProfile.id}\`)` : ''}`);
  }
  if (temperatureC !== null) {
    const targetSuffix = targetTemperatureC !== null && targetTemperatureC > 0 ? ` / target ${fmtNum(targetTemperatureC)} °C` : '';
    lines.push(`- Temperature: ${fmtNum(temperatureC)} °C${targetSuffix}`);
  }
  if (pressureBar !== null) {
    const targetSuffix = targetPressureBar !== null && targetPressureBar > 0 ? ` / target ${fmtNum(targetPressureBar, 2)} bar` : '';
    lines.push(`- Pressure: ${fmtNum(pressureBar, 2)} bar${targetSuffix}`);
  }
  if (flowMlPerSecond !== null) lines.push(`- Flow: ${fmtNum(flowMlPerSecond, 2)} ml/s`);
  if (weightGrams !== null) lines.push(`- Scale weight: ${fmtNum(weightGrams, 1)} g`);
  if (waterLevelPercent !== null) lines.push(`- Water tank: ${waterLevelPercent}%`);
  if (scaleSource) {
    const battery = data.scale.batteryPercent !== null ? `, battery ${data.scale.batteryPercent}%` : '';
    lines.push(`- Scale: ${scaleSource}${battery}`);
  }
  if (link) {
    lines.push(`- Controller link: ${link}${rssiDbm !== null ? ` (${rssiDbm} dBm)` : ''}`);
  }
  if (activeProcess) {
    const statusLabel = activeProcess.active ? 'In progress' : 'Idle (last process)';
    const parts = [activeProcess.label || activeProcess.stage].filter(Boolean);
    if (activeProcess.elapsedMs !== null && activeProcess.elapsedMs > 0) {
      parts.push(fmtDuration(activeProcess.elapsedMs));
    }
    if (activeProcess.phaseProgress !== null && activeProcess.phaseTarget !== null) {
      if (activeProcess.targetType === 'volumetric') {
        parts.push(`yield ${fmtNum(activeProcess.phaseProgress, 1)} / ${fmtNum(activeProcess.phaseTarget, 1)} g`);
      } else if (activeProcess.targetType === 'time') {
        parts.push(`phase ${fmtDuration(activeProcess.phaseProgress)} / ${fmtDuration(activeProcess.phaseTarget)}`);
      }
    }
    if (parts.length) lines.push(`- ${statusLabel}: ${parts.join(', ')}`);
  }
  if (activeWarnings.length > 0) {
    lines.push('- Active warnings:');
    for (const w of activeWarnings) {
      lines.push(`  - [${w.severity}] ${w.label}`);
    }
  } else {
    lines.push('- Active warnings: none');
  }

  return { text: lines.join('\n'), data };
}

export function formatProfilesList(profiles) {
  const brewProfiles = profiles.filter(p => !p.utility);
  const utilityProfiles = profiles.filter(p => p.utility);

  const lines = [`**Profiles (${profiles.length} total)**`];
  lines.push('', `Brew profiles (${brewProfiles.length}):`);
  if (brewProfiles.length === 0) {
    lines.push('- *(none)*');
  } else {
    for (const p of brewProfiles) {
      lines.push(`- **${p.label}** (\`${p.id}\`)`);
    }
  }
  if (utilityProfiles.length > 0) {
    lines.push('', `Utility profiles (${utilityProfiles.length}, protected from edit/delete):`);
    for (const p of utilityProfiles) {
      lines.push(`- **${p.label}** (\`${p.id}\`)`);
    }
  }

  return {
    text: lines.join('\n'),
    data: {
      total: profiles.length,
      brewProfiles,
      utilityProfiles,
    },
  };
}

function describePump(pump) {
  if (typeof pump === 'number') return `pump ${pump}%`;
  if (!pump || typeof pump !== 'object') return 'pump (unspecified)';
  if (pump.target === 'pressure') {
    const target = pump.pressure === -1 ? 'hold current pressure' : `${pump.pressure} bar`;
    const limit = pump.flow === 0 ? 'no flow limit' : pump.flow === -1 ? 'hold flow limit' : `max ${pump.flow} g/s`;
    return `pressure ${target} (${limit})`;
  }
  const target = pump.flow === -1 ? 'hold current flow' : `${pump.flow} g/s`;
  const limit = pump.pressure === 0 ? 'no pressure limit' : pump.pressure === -1 ? 'hold pressure limit' : `max ${pump.pressure} bar`;
  return `flow ${target} (${limit})`;
}

function describeTarget(target) {
  const op = target.operator === 'lte' ? '<=' : '>=';
  const units = {
    volumetric: 'g',
    ratio: 'x dose',
    pressure: 'bar',
    flow: 'ml/s',
    pumped: 'ml',
  };
  return `${target.type} ${op} ${target.value} ${units[target.type] ?? ''}`.trim();
}

export function formatProfile(profile, headingPrefix = '') {
  const title = `${headingPrefix}**${profile.label}**${profile.id ? ` (\`${profile.id}\`)` : ''}`;
  const meta = [`type: ${profile.type}`];
  if (typeof profile.temperature === 'number') meta.push(`${profile.temperature} °C`);
  if (typeof profile.dose === 'number') meta.push(`dose ${profile.dose} g`);
  if (profile.utility) meta.push('utility');

  const lines = [title, meta.join(' | ')];
  if (profile.description) lines.push(profile.description);

  const phases = Array.isArray(profile.phases) ? profile.phases : [];
  if (phases.length > 0) {
    lines.push('', `Phases (${phases.length}):`);
    phases.forEach((phase, idx) => {
      const valve = phase.valve === 0 ? 'valve closed' : 'valve open';
      const tempOverride = typeof phase.temperature === 'number' && phase.temperature > 0
        ? `, ${phase.temperature} °C`
        : '';
      const rampUnit = phase.transition?.target === 'volumetric'
        ? ' g'
        : phase.transition?.target === 'pumped'
          ? ' ml'
          : 's';
      const rampTarget = phase.transition?.target && phase.transition.target !== 'time'
        ? `${phase.transition.target}, `
        : '';
      let ramp = '';
      if (phase.transition && phase.transition.type !== 'instant') {
        const spanText = phase.transition.duration > 0
          ? `${phase.transition.duration}${rampUnit}`
          : (!phase.transition.target || phase.transition.target === 'time')
            ? `full phase (${phase.duration}s)`
            : `auto span from ${phase.transition.target} target`;
        ramp = `; ramp ${phase.transition.type} ${spanText} (${rampTarget}${phase.transition.adaptive ? 'adaptive' : 'from setpoint'})`;
      }
      const targets = Array.isArray(phase.targets) && phase.targets.length > 0
        ? ` — stop at ${phase.targets.map(describeTarget).join(' OR ')}`
        : ' — runs full duration';
      lines.push(
        `${idx + 1}. **${phase.name}** (${phase.phase}, ${phase.duration}s, ${valve}${tempOverride}): ${describePump(phase.pump)}${ramp}${targets}`,
      );
    });
  }

  return { text: lines.join('\n'), data: profile };
}

export function formatUpsertResult(result) {
  const actionLabel = {
    created: 'Created profile: ',
    updated: 'Updated profile: ',
    cloned: 'Cloned profile: ',
  }[result.action] ?? 'Saved profile: ';
  const { text } = formatProfile(result.profile, actionLabel);
  const extras = [];
  if (result.selected) extras.push('Set as active profile.');
  if (result.favorited) extras.push('Added to favorites.');
  return {
    text: extras.length > 0 ? `${text}\n\n${extras.join(' ')}` : text,
    data: result,
  };
}

export function formatRecentShots(result) {
  const entries = Array.isArray(result.entries) ? result.entries : [];
  if (entries.length === 0) {
    return { text: 'No recent shots found.', data: result };
  }

  const lines = [
    `**Recent Shots (${entries.length})**`,
    '',
    '| ID | Time | Profile | Duration | Yield | Avg Temp | Peak Bar | Avg Flow | Rating | Notes |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const s of entries) {
    const yieldText = s.volumeMl !== null ? `${s.volumeMl} g` : '—';
    const tempText = s.averageTemperatureC !== null ? `${s.averageTemperatureC} °C` : '—';
    const barText = s.maximumPressureBar !== null ? `${s.maximumPressureBar} bar` : '—';
    const flowText = s.averageFlowMlPerSecond !== null ? `${s.averageFlowMlPerSecond} ml/s` : '—';
    const ratingText = s.rating !== null ? `${s.rating}/5` : '—';
    const notesText = s.hasNotes ? 'yes' : '—';
    lines.push(
      `| #${s.id} | ${fmtTimestamp(s.timestamp)} | ${s.profileName || s.profileId || '—'} | ${fmtDuration(s.durationMs)} | ${yieldText} | ${tempText} | ${barText} | ${flowText} | ${ratingText} | ${notesText} |`,
    );
  }

  return { text: lines.join('\n'), data: result };
}

export function formatShotAnalysis(analysis) {
  const m = analysis.metrics;
  const lines = [
    `**Shot #${analysis.id} — ${analysis.profile || analysis.profileId || 'Unknown profile'}**`,
    `${fmtTimestamp(analysis.timestamp)} | ${fmtDuration(analysis.durationMs)} | exit: ${analysis.finalExitReasonLabel}`,
    '',
    'Summary metrics:',
  ];
  if (analysis.volumeMl !== null) {
    const ratio = analysis.brewRatio !== null ? ` (1:${analysis.brewRatio})` : '';
    const recordedNote = analysis.recordedVolumeMl !== null && analysis.recordedVolumeMl !== analysis.volumeMl
      ? ` [recorded ${analysis.recordedVolumeMl} g]`
      : '';
    lines.push(`- Yield: ${analysis.volumeMl} g${ratio}${recordedNote}`);
  }
  if (analysis.timeToFirstDropMs !== null) {
    lines.push(`- First drop: ${fmtDuration(analysis.timeToFirstDropMs)}`);
  }
  if (m.avgTempC !== null) {
    lines.push(`- Temperature: avg ${m.avgTempC} °C (range ${m.minTempC}–${m.maxTempC} °C)`);
  }
  if (m.peakPressureBar !== null) {
    lines.push(`- Pressure: peak ${m.peakPressureBar} bar, avg ${m.avgPressureBar} bar`);
  }
  if (m.peakFlowMlPerSecond !== null) {
    lines.push(`- Flow: peak ${m.peakFlowMlPerSecond} ml/s, avg ${m.avgFlowMlPerSecond} ml/s`);
  }

  if (analysis.phaseSummaries.length > 0) {
    lines.push('', 'Phases:');
    for (const p of analysis.phaseSummaries) {
      const details = [fmtDuration(p.durationMs)];
      if (p.peakPressureBar !== null) details.push(`peak ${p.peakPressureBar} bar`);
      if (p.avgFlowMlPerSecond !== null) details.push(`avg ${p.avgFlowMlPerSecond} ml/s`);
      if (p.avgTempC !== null) details.push(`${p.avgTempC} °C`);
      lines.push(`- **${p.phaseName}**: ${details.join(', ')}`);
    }
  }

  if (analysis.observations.length > 0) {
    lines.push('', 'Observations:');
    for (const obs of analysis.observations) {
      lines.push(`- ${obs}`);
    }
  }

  if (analysis.notes) {
    lines.push('', 'Tasting notes:');
    const n = analysis.notes;
    if (n.beanType) lines.push(`- Bean: ${n.beanType}`);
    if (n.grindSetting) lines.push(`- Grind: ${n.grindSetting}`);
    if (n.doseIn || n.doseOut || n.ratio) {
      lines.push(`- Recipe: ${n.doseIn || '?'} g in → ${n.doseOut || '?'} g out${n.ratio ? ` (1:${n.ratio})` : ''}`);
    }
    if (n.rating) lines.push(`- Rating: ${n.rating}/5`);
    if (n.balanceTaste) lines.push(`- Balance: ${n.balanceTaste}`);
    if (n.notes) lines.push(`- Notes: ${n.notes}`);
  }

  if (Array.isArray(analysis.curve) && analysis.curve.length > 0) {
    lines.push(
      '',
      `Curve (${analysis.curve.length} of ${analysis.sampleCount} samples${analysis.downsampled ? ', downsampled' : ''}):`,
      '| t (s) | Phase | Temp (°C) | Bar | Flow (ml/s) | Weight (g) |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const pt of analysis.curve) {
      lines.push(
        `| ${(pt.tMs / 1000).toFixed(1)} | ${pt.phase ?? '—'} | ${pt.tempC ?? '—'} | ${pt.pressureBar ?? '—'} | ${pt.flowMlPerSecond ?? '—'} | ${pt.weightG ?? '—'} |`,
      );
    }
  }

  return { text: lines.join('\n'), data: analysis };
}

export function formatShotNotesSaved(result) {
  const n = result.notes;
  const parts = [];
  if (n.rating !== undefined) parts.push(`rating ${n.rating}/5`);
  if (n.balanceTaste) parts.push(n.balanceTaste);
  if (n.beanType) parts.push(n.beanType);
  if (n.doseIn || n.doseOut) {
    parts.push(`${n.doseIn || '?'}g→${n.doseOut || '?'}g${n.ratio ? ` (1:${n.ratio})` : ''}`);
  }
  if (n.grindSetting) parts.push(`grind ${n.grindSetting}`);
  const summary = parts.length > 0 ? ` (${parts.join(', ')})` : '';
  const text = `Saved tasting notes for shot #${result.id}${summary}.${n.notes ? `\n> ${n.notes}` : ''}`;
  return { text, data: result };
}

export function formatShotSearch(result) {
  const entries = Array.isArray(result.entries) ? result.entries : [];
  if (entries.length === 0) {
    return { text: 'No shots matched the search criteria.', data: result };
  }

  const avgOf = selector => {
    const vals = entries.map(selector).filter(v => typeof v === 'number' && Number.isFinite(v));
    if (vals.length === 0) return null;
    return Number((vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(2));
  };

  const aggregates = result.aggregates ?? {
    avgDurationMs: avgOf(e => e.durationMs),
    avgVolumeMl: avgOf(e => e.volumeMl),
    avgPeakPressureBar: avgOf(e => e.maximumPressureBar),
    avgTemperatureC: avgOf(e => e.averageTemperatureC),
  };

  const data = { ...result, aggregates };
  const summaryParts = [];
  if (aggregates.avgDurationMs !== null) summaryParts.push(`avg ${fmtDuration(aggregates.avgDurationMs)}`);
  if (aggregates.avgVolumeMl !== null) summaryParts.push(`${Number(aggregates.avgVolumeMl.toFixed(1))} g yield`);
  if (aggregates.avgPeakPressureBar !== null) summaryParts.push(`${Number(aggregates.avgPeakPressureBar.toFixed(1))} bar peak`);
  if (aggregates.avgTemperatureC !== null) summaryParts.push(`${Number(aggregates.avgTemperatureC.toFixed(1))} °C`);

  const lines = [
    `**Shot Search (${entries.length} shown of ${result.totalMatched} matched)**`,
  ];
  if (summaryParts.length > 0) lines.push(`Averages: ${summaryParts.join(' | ')}`);
  lines.push(
    '',
    '| ID | Time | Profile | Duration | Yield | Avg Temp | Peak Bar | Avg Flow | Rating |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  );
  for (const s of entries) {
    lines.push(
      `| #${s.id} | ${fmtTimestamp(s.timestamp)} | ${s.profileName || s.profileId || '—'} | ${fmtDuration(s.durationMs)} | ${s.volumeMl !== null ? `${s.volumeMl} g` : '—'} | ${s.averageTemperatureC !== null ? `${s.averageTemperatureC} °C` : '—'} | ${s.maximumPressureBar !== null ? `${s.maximumPressureBar} bar` : '—'} | ${s.averageFlowMlPerSecond !== null ? `${s.averageFlowMlPerSecond} ml/s` : '—'} | ${s.rating !== null ? `${s.rating}/5` : '—'} |`,
    );
  }

  return { text: lines.join('\n'), data };
}
