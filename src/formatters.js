const MODE_LABELS = {
  0: 'Standby',
  1: 'Brew',
  2: 'Steam',
  3: 'Water',
  4: 'Grind',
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
