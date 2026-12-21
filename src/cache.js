import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_SYNC_INTERVAL_MS = 300_000;
const MAX_PROFILES_BY_ID = 100;
const MAX_SHOT_DETAILS_BY_ID = 50;
const MAX_SHOT_NOTES_BY_ID = 200;
const MAX_RECENT_SHOTS = 50;

export function parseCacheSyncInterval(value) {
  if (value === undefined || value === '') return DEFAULT_SYNC_INTERVAL_MS;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || (parsed !== 0 && (parsed < 10_000 || parsed > 86_400_000))) {
    throw new Error('CACHE_SYNC_INTERVAL_MS must be 0 or an integer between 10000 and 86400000');
  }
  return parsed;
}

function emptySnapshot() {
  return {
    version: 1,
    lruCounter: 0,
    latestShotId: null,
    profilesList: null,
    profilesById: {},
    recentShots: null,
    allShots: null,
    shotLogsById: {},
    shotNotesById: {},
    recordedVolumesById: {},
    firmwareInfo: null,
  };
}

function setBounded(state, record, key, data, cachedAt, maxEntries) {
  state.lruCounter = (state.lruCounter ?? 0) + 1;
  record[key] = { data, cachedAt, seq: state.lruCounter };
  const keys = Object.keys(record);
  if (keys.length > maxEntries) {
    keys.sort((a, b) => (record[a]?.seq ?? 0) - (record[b]?.seq ?? 0));
    while (keys.length > maxEntries) {
      const oldest = keys.shift();
      delete record[oldest];
    }
  }
}

function getBounded(state, record, key) {
  if (!Object.prototype.hasOwnProperty.call(record, key)) return null;
  const entry = record[key];
  state.lruCounter = (state.lruCounter ?? 0) + 1;
  entry.seq = state.lruCounter;
  return entry;
}

export function createNoopCache() {
  return {
    enabled: false,
    async load() {},
    getProfilesList: () => null,
    setProfilesList: async () => {},
    getProfile: () => null,
    setProfile: async () => {},
    deleteProfile: async () => {},
    getRecentShots: () => null,
    setRecentShots: async () => {},
    getAllShots: () => null,
    setAllShots: async () => {},
    getShotLog: () => null,
    setShotLog: async () => {},
    getShotNotes: () => null,
    setShotNotes: async () => {},
    getFirmwareInfo: () => null,
    setFirmwareInfo: async () => {},
    getLatestShotId: () => null,
    setLatestShotId: async () => {},
  };
}

export function createSnapshotCache(cacheDir) {
  const dir = typeof cacheDir === 'string' ? cacheDir.trim() : '';
  if (!dir) return createNoopCache();

  const filePath = path.join(dir, 'snapshot.json');
  let state = emptySnapshot();
  let saveChain = Promise.resolve();

  function persist() {
    const serialized = JSON.stringify(state);
    saveChain = saveChain
      .then(async () => {
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        const tmpPath = path.join(dir, `snapshot.json.tmp.${process.pid}.${randomUUID()}`);
        try {
          await fs.writeFile(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
          await fs.rename(tmpPath, filePath);
        } catch (err) {
          await fs.unlink(tmpPath).catch(() => {});
          throw err;
        }
      })
      .catch(err => {
        console.warn(`[gaggimate-mcp] cache write warning: ${err.message}`);
      });
    return saveChain;
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function updateShotIndexEntry(indexEntry, id, notes) {
    if (!indexEntry?.data?.entries) return;
    const key = String(id);
    const target = indexEntry.data.entries.find(e => String(e.id) === key);
    if (!target) return;

    if (!notes || typeof notes !== 'object') {
      target.hasNotes = false;
      target.rating = null;
      if (Object.prototype.hasOwnProperty.call(state.recordedVolumesById, key)) {
        target.volumeMl = state.recordedVolumesById[key];
      } else if (state.shotLogsById[key]?.data?.volume !== undefined) {
        const logVol = state.shotLogsById[key].data.volume;
        target.volumeMl = typeof logVol === 'number' ? Number(logVol.toFixed(1)) : logVol;
      }
      indexEntry.cachedAt = nowIso();
      return;
    }

    target.hasNotes = true;
    target.rating = typeof notes.rating === 'number' && notes.rating > 0 ? notes.rating : null;

    const doseOutVal = typeof notes.doseOut === 'string' && notes.doseOut !== ''
      ? Number(notes.doseOut)
      : NaN;
    if (Number.isFinite(doseOutVal) && doseOutVal > 0) {
      if (!Object.prototype.hasOwnProperty.call(state.recordedVolumesById, key)) {
        state.recordedVolumesById[key] = target.volumeMl ?? null;
      }
      target.volumeMl = Number(doseOutVal.toFixed(1));
    } else if (Object.prototype.hasOwnProperty.call(state.recordedVolumesById, key)) {
      target.volumeMl = state.recordedVolumesById[key];
    } else if (state.shotLogsById[key]?.data?.volume !== undefined) {
      const logVol = state.shotLogsById[key].data.volume;
      target.volumeMl = typeof logVol === 'number' ? Number(logVol.toFixed(1)) : logVol;
    }

    indexEntry.cachedAt = nowIso();
  }

  return {
    enabled: true,
    filePath,

    async load() {
      try {
        const raw = await fs.readFile(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && parsed.version === 1) {
          state = {
            ...emptySnapshot(),
            ...parsed,
            profilesById: parsed.profilesById && typeof parsed.profilesById === 'object' ? parsed.profilesById : {},
            shotLogsById: parsed.shotLogsById && typeof parsed.shotLogsById === 'object' ? parsed.shotLogsById : {},
            shotNotesById: parsed.shotNotesById && typeof parsed.shotNotesById === 'object' ? parsed.shotNotesById : {},
            recordedVolumesById: parsed.recordedVolumesById && typeof parsed.recordedVolumesById === 'object'
              ? parsed.recordedVolumesById
              : {},
          };
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          console.warn(`[gaggimate-mcp] ignoring unreadable cache file: ${err.message}`);
        }
      }
    },

    getProfilesList: () => state.profilesList,
    setProfilesList(profiles) {
      state.profilesList = { data: profiles, cachedAt: nowIso() };
      return persist();
    },

    getProfile: id => getBounded(state, state.profilesById, String(id)),
    setProfile(profile, { updateList = false } = {}) {
      if (!profile || !profile.id) return Promise.resolve();
      const id = String(profile.id);
      setBounded(state, state.profilesById, id, profile, nowIso(), MAX_PROFILES_BY_ID);
      if (updateList && state.profilesList?.data) {
        const summary = { id, label: profile.label, utility: Boolean(profile.utility) };
        const existingIdx = state.profilesList.data.findIndex(p => p.id === id);
        if (existingIdx >= 0) {
          state.profilesList.data[existingIdx] = summary;
        } else {
          state.profilesList.data.push(summary);
        }
        state.profilesList.cachedAt = nowIso();
      }
      return persist();
    },

    deleteProfile(id) {
      const key = String(id);
      delete state.profilesById[key];
      if (state.profilesList?.data) {
        state.profilesList.data = state.profilesList.data.filter(p => p.id !== key);
        state.profilesList.cachedAt = nowIso();
      }
      return persist();
    },

    getRecentShots: () => state.recentShots,
    setRecentShots(result, { limit = MAX_RECENT_SHOTS } = {}) {
      const incoming = Array.isArray(result?.entries) ? result.entries : [];
      const previous = Array.isArray(state.recentShots?.data?.entries) ? state.recentShots.data.entries : [];

      if (incoming.length === 0) {
        state.recentShots = {
          data: { version: result?.version ?? 1, entries: [] },
          cachedAt: nowIso(),
        };
        state.allShots = null;
        state.latestShotId = null;
        return persist();
      }

      const incomingIds = new Set(incoming.map(e => String(e.id)));
      let reconciled;
      if (incoming.length < limit) {
        // Response contains every non-deleted shot on the machine.
        reconciled = [...incoming];
      } else {
        // Response is authoritative for entries at or newer than the oldest returned shot.
        const oldestIncomingTs = Math.min(...incoming.map(e => e.timestamp ?? 0));
        const olderKept = previous.filter(e => !incomingIds.has(String(e.id)) && (e.timestamp ?? 0) < oldestIncomingTs);
        reconciled = [...incoming, ...olderKept];
      }

      reconciled.sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0) || Number(b.id) - Number(a.id));
      const merged = reconciled.slice(0, MAX_RECENT_SHOTS);
      const mergedIds = new Set(merged.map(e => String(e.id)));
      const deletedAny = previous.some(e => !mergedIds.has(String(e.id)));
      if (deletedAny) {
        state.allShots = null;
      }

      state.recentShots = {
        data: { version: result.version, entries: merged },
        cachedAt: nowIso(),
      };
      state.latestShotId = String(merged[0].id);
      return persist();
    },

    getAllShots: () => state.allShots,
    setAllShots(result) {
      state.allShots = { data: result, cachedAt: nowIso() };
      const entries = Array.isArray(result?.entries) ? result.entries : [];
      if (entries.length === 0) {
        state.recentShots = {
          data: { version: result?.version ?? 1, entries: [] },
          cachedAt: nowIso(),
        };
        state.latestShotId = null;
      } else {
        state.latestShotId = String(entries[0].id);
      }
      return persist();
    },

    getShotLog: id => getBounded(state, state.shotLogsById, String(id)),
    setShotLog(id, parsedLog) {
      const key = String(id);
      setBounded(state, state.shotLogsById, key, parsedLog, nowIso(), MAX_SHOT_DETAILS_BY_ID);
      if (parsedLog && typeof parsedLog.volume === 'number' && Number.isFinite(parsedLog.volume)) {
        state.recordedVolumesById[key] = Number(parsedLog.volume.toFixed(1));
      }
      return persist();
    },

    getShotNotes: id => getBounded(state, state.shotNotesById, String(id)),
    setShotNotes(id, notes) {
      const key = String(id);
      setBounded(state, state.shotNotesById, key, notes, nowIso(), MAX_SHOT_NOTES_BY_ID);
      updateShotIndexEntry(state.recentShots, key, notes);
      updateShotIndexEntry(state.allShots, key, notes);
      return persist();
    },

    getLatestShotId: () => state.latestShotId ?? null,
    setLatestShotId(id) {
      if (id === undefined || id === null || id === '') return Promise.resolve();
      state.latestShotId = String(id);
      return persist();
    },

    getFirmwareInfo: () => state.firmwareInfo,
    setFirmwareInfo(info) {
      state.firmwareInfo = { data: info, cachedAt: nowIso() };
      return persist();
    },
  };
}

export function startCacheSync(withClient, cache, intervalMs = DEFAULT_SYNC_INTERVAL_MS) {
  if (!cache?.enabled || !intervalMs || intervalMs <= 0) {
    return () => {};
  }

  let syncing = false;
  let stopped = false;

  const runSync = async () => {
    if (syncing || stopped) return;
    syncing = true;
    try {
      const profiles = await withClient(client => client.listProfiles());
      await cache.setProfilesList(profiles);
      for (const p of profiles) {
        if (stopped) return;
        try {
          const full = await withClient(client => client.getProfile(p.id));
          await cache.setProfile(full);
        } catch {
          // Skip individual profile failure during background sync
        }
      }
      if (stopped) return;
      const recent = await withClient(client => client.listRecentShots(MAX_RECENT_SHOTS));
      await cache.setRecentShots(recent);
      if (stopped) return;
      const fw = await withClient(client => client.getFirmwareInfo());
      await cache.setFirmwareInfo(fw);
    } catch {
      // Machine offline or unreachable — keep existing cache untouched
    } finally {
      syncing = false;
    }
  };

  const timer = setInterval(runSync, intervalMs);
  timer.unref?.();
  runSync().catch(() => {});

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
