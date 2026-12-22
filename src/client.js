import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { parseRecentShotIndex } from './shot-index.js';
import { parseBinaryShot } from './shot-log.js';
import { normalizeShotId, padShotId, sanitizeExistingNotes } from './shot-notes-schema.js';

export const MAX_RESPONSE_BYTES = 64 * 1024;
export const MAX_SHOT_LOG_BYTES = 256 * 1024;
export const MAX_SHOT_INDEX_BYTES = 512 * 1024;
export const SAFE_MODES = Object.freeze({ standby: 0, brew: 1, steam: 2, water: 3 });
const MODE_CODE_TO_NAME = Object.freeze({ 0: 'standby', 1: 'brew', 2: 'steam', 3: 'water', 4: 'grind' });
const STATUS_COLLECT_WINDOW_MS = 250;

function mergeStatusFrame(target, frame) {
  for (const [key, value] of Object.entries(frame)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    target[key] = value;
  }
}

export class GaggimateClient {
  constructor(baseUrl, timeoutMs = 5000) {
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
  }

  async getStatus() {
    return this.withSocket(socket => new Promise((resolve, reject) => {
      const status = {};
      let gotFrame = false;
      let settleTimer;
      const cleanup = () => {
        clearTimeout(failTimer);
        clearTimeout(settleTimer);
        socket.off('message', onMessage);
        socket.off('error', onError);
      };
      const failTimer = setTimeout(() => {
        cleanup();
        if (gotFrame) resolve(status);
        else reject(new Error('Timed out waiting for GaggiMate status'));
      }, this.timeoutMs);
      const onError = error => {
        cleanup();
        reject(error);
      };
      const onMessage = raw => {
        let message;
        try { message = JSON.parse(raw.toString()); } catch { return; }
        if (!message || typeof message !== 'object' || message.tp !== 'evt:status') return;
        mergeStatusFrame(status, message);
        gotFrame = true;
        // Firmware sends state and telemetry as partial frames; collect within a fixed window from the first frame.
        if (!settleTimer) {
          settleTimer = setTimeout(() => {
            cleanup();
            resolve(status);
          }, Math.min(STATUS_COLLECT_WINDOW_MS, this.timeoutMs));
        }
      };
      socket.on('message', onMessage);
      socket.once('error', onError);
    }));
  }

  async setMode(mode, { profileId } = {}) {
    if (!Object.hasOwn(SAFE_MODES, mode)) {
      throw new Error(`Unsupported mode "${mode}". Allowed modes: ${Object.keys(SAFE_MODES).join(', ')}`);
    }
    if (profileId && mode !== 'brew') {
      throw new Error('profileId can only be specified when switching to brew mode');
    }

    const requestedCode = SAFE_MODES[mode];
    const assertSafeModeTransition = status => {
      const systemState = status.sys?.s ?? 'unknown';
      if (systemState !== 'ready') {
        const detail = status.sys?.m ? ` (${status.sys.m})` : '';
        throw new Error(`Cannot change mode while machine state is "${systemState}"${detail}`);
      }
      const isSteamProcess = status.m === SAFE_MODES.steam && !status.process?.s && !status.gact;
      if (Boolean(status.gact) || (Boolean(status.process?.a) && !isSteamProcess)) {
        const label = status.gact ? 'Grinding' : (status.process?.l || 'active process');
        throw new Error(`Cannot change mode while a process is active (${label})`);
      }
      if (requestedCode !== SAFE_MODES.standby && Array.isArray(status.warn)) {
        const errorWarnings = status.warn.filter(w => w && w.a === true && w.l === 2);
        if (errorWarnings.length > 0) {
          const keys = errorWarnings.map(w => w.k).join(', ');
          throw new Error(`Cannot wake machine out of standby while error-level warnings are active: ${keys}`);
        }
      }
    };

    const initial = await this.getStatus();
    assertSafeModeTransition(initial);

    let profileSelected = false;
    if (profileId) {
      const profile = await this.getProfile(profileId);
      if (profile.utility === true) {
        throw new Error(`Refusing to select utility profile "${profileId}" for preheating`);
      }
      await this.selectProfile(profileId);
      profileSelected = true;
    }

    const current = profileSelected ? await this.getStatus() : initial;
    const isDualBoiler = Boolean(current.db);
    const expectedCode = isDualBoiler && (requestedCode === SAFE_MODES.steam || requestedCode === SAFE_MODES.water)
      ? SAFE_MODES.brew
      : requestedCode;
    const remappedByDualBoiler = expectedCode !== requestedCode;
    const previousCode = typeof current.m === 'number' ? current.m : null;
    const previousMode = previousCode !== null ? (MODE_CODE_TO_NAME[previousCode] ?? 'unknown') : 'unknown';
    const effectiveMode = MODE_CODE_TO_NAME[expectedCode];

    let changed = false;
    let finalStatus;
    if (previousCode === expectedCode) {
      finalStatus = current;
    } else {
      if (profileSelected) assertSafeModeTransition(current);
      finalStatus = await this.withSocket(socket => new Promise((resolve, reject) => {
        const latestStatus = { ...current };
        delete latestStatus.ct;
        delete latestStatus.tt;
        let modeConfirmed = false;
        let gotPostChangeTelemetry = false;
        let settleTimer = null;
        const cleanup = () => {
          clearTimeout(failTimer);
          clearTimeout(settleTimer);
          socket.off('message', onMessage);
          socket.off('error', onError);
        };
        const resolveConfirmed = () => {
          cleanup();
          if (!modeConfirmed || latestStatus.m !== expectedCode) {
            const observed = typeof latestStatus.m === 'number'
              ? (MODE_CODE_TO_NAME[latestStatus.m] ?? `mode ${latestStatus.m}`)
              : 'unknown';
            reject(new Error(`GaggiMate changed to ${observed} mode while confirming ${mode} mode`));
            return;
          }
          if (!gotPostChangeTelemetry) {
            delete latestStatus.ct;
            delete latestStatus.tt;
          }
          resolve(latestStatus);
        };
        const failTimer = setTimeout(() => {
          if (modeConfirmed && latestStatus.m === expectedCode) resolveConfirmed();
          else {
            cleanup();
            reject(new Error(`Timed out waiting for GaggiMate to switch to ${mode} mode`));
          }
        }, this.timeoutMs);
        const onError = error => {
          cleanup();
          reject(error);
        };
        const onMessage = raw => {
          let message;
          try { message = JSON.parse(raw.toString()); } catch { return; }
          if (!message || typeof message !== 'object' || message.tp !== 'evt:status') return;
          const hasTelemetry = typeof message.ct === 'number' && typeof message.tt === 'number';
          mergeStatusFrame(latestStatus, message);
          if (modeConfirmed && typeof message.m === 'number' && message.m !== expectedCode) {
            modeConfirmed = false;
            gotPostChangeTelemetry = false;
            clearTimeout(settleTimer);
            settleTimer = null;
            delete latestStatus.ct;
            delete latestStatus.tt;
            return;
          }
          if (!modeConfirmed) {
            if (message.m !== expectedCode) {
              delete latestStatus.ct;
              delete latestStatus.tt;
              return;
            }
            modeConfirmed = true;
            if (hasTelemetry) {
              gotPostChangeTelemetry = true;
              resolveConfirmed();
              return;
            }
            delete latestStatus.ct;
            delete latestStatus.tt;
            settleTimer = setTimeout(resolveConfirmed, Math.min(STATUS_COLLECT_WINDOW_MS * 2, this.timeoutMs));
          } else if (hasTelemetry) {
            gotPostChangeTelemetry = true;
            resolveConfirmed();
          }
        };
        socket.on('message', onMessage);
        socket.once('error', onError);
        socket.send(JSON.stringify({ tp: 'req:change-mode', mode: requestedCode }));
      }));
      changed = true;
    }

    return {
      requestedMode: mode,
      mode: effectiveMode,
      previousMode,
      changed,
      remappedByDualBoiler,
      profileSelected,
      status: finalStatus,
    };
  }

  async listProfiles() {
    const response = await this.request('req:profiles:list', { minimal: true });
    if (!Array.isArray(response.profiles)) throw new Error('GaggiMate returned an invalid profiles list');
    return response.profiles;
  }

  async getProfile(id) {
    const response = await this.request('req:profiles:load', { id });
    if (response.error) throw new Error(`GaggiMate profile lookup failed: ${response.error}`);
    if (!response.profile || typeof response.profile !== 'object') throw new Error('GaggiMate returned no profile');
    return response.profile;
  }

  async saveProfile(profile) {
    if (profile.utility === true) {
      throw new Error('Refusing to create or modify utility profile');
    }
    if (profile.id) {
      const profiles = await this.listProfiles();
      const existing = profiles.find(entry => entry.id === profile.id);
      if (existing?.utility === true) {
        throw new Error(`Refusing to modify utility profile "${profile.id}"`);
      }
    }
    const response = await this.request('req:profiles:save', { profile });
    if (!response.profile || typeof response.profile !== 'object') {
      throw new Error('GaggiMate returned no saved profile');
    }
    return response.profile;
  }

  async upsertProfile({ id, cloneFromId, profile, changes, select = false, favorite = false }, validateProfile) {
    let payload;
    let action;

    if (profile) {
      payload = profile;
      action = profile.id ? 'updated' : 'created';
    } else if (id) {
      const existing = await this.getProfile(id);
      if (existing.utility === true) {
        throw new Error(`Refusing to modify utility profile "${id}"`);
      }
      const { favorite: _f, selected: _s, ...base } = existing;
      if (base.dose === 0) delete base.dose;
      payload = { ...base, ...changes, id };
      action = 'updated';
    } else if (cloneFromId) {
      const existing = await this.getProfile(cloneFromId);
      if (existing.utility === true) {
        throw new Error(`Refusing to clone utility profile "${cloneFromId}"`);
      }
      const { id: _id, favorite: _f, selected: _s, ...base } = existing;
      if (base.dose === 0) delete base.dose;
      const suffix = ' (Copy)';
      const defaultCloneLabel = `${String(existing.label).trim().slice(0, 64 - suffix.length).trimEnd()}${suffix}`;
      payload = {
        ...base,
        ...changes,
        label: changes?.label ?? defaultCloneLabel,
      };
      action = 'cloned';
    } else {
      throw new Error('Provide one of profile, id, or cloneFromId');
    }

    const validated = validateProfile ? validateProfile(payload) : payload;
    const saved = await this.saveProfile(validated);

    if (select) await this.selectProfile(saved.id);
    if (favorite) await this.favoriteProfile(saved.id);

    return {
      profile: saved,
      action,
      selected: Boolean(select),
      favorited: Boolean(favorite),
    };
  }

  async selectProfile(id) {
    await this.request('req:profiles:select', { id });
    return { ok: true, id };
  }

  async favoriteProfile(id) {
    await this.request('req:profiles:favorite', { id });
    return { ok: true, id };
  }

  async unfavoriteProfile(id) {
    await this.request('req:profiles:unfavorite', { id });
    return { ok: true, id };
  }

  async reorderProfiles(order) {
    await this.request('req:profiles:reorder', { order });
    return { ok: true, order };
  }

  async deleteProfile(id) {
    const profile = await this.getProfile(id);
    if (profile.utility === true) {
      throw new Error(`Refusing to delete utility profile "${id}"`);
    }
    await this.request('req:profiles:delete', { id });
    return { ok: true, deleted: id };
  }

  async listRecentShots(limit = 8) {
    const response = await this.httpGet(`/api/history/recent.bin?limit=${encodeURIComponent(limit)}`);
    const parsed = parseRecentShotIndex(response);
    return {
      version: parsed.version,
      entries: parsed.entries.slice(0, limit),
    };
  }

  async listAllShots() {
    const response = await this.httpGet('/api/history/index.bin', MAX_SHOT_INDEX_BYTES);
    return parseRecentShotIndex(response);
  }

  async getLatestShotId() {
    const recent = await this.listRecentShots(1);
    if (!recent.entries || recent.entries.length === 0) {
      throw new Error('No shots recorded on GaggiMate yet');
    }
    return recent.entries[0].id;
  }

  async getShotLog(id) {
    const normalized = normalizeShotId(id);
    const padded = padShotId(id);
    const response = await this.httpGet(`/api/history/${padded}.slog`, MAX_SHOT_LOG_BYTES);
    return parseBinaryShot(response, normalized);
  }

  async getShotNotes(id) {
    const normalized = normalizeShotId(id);
    const response = await this.request('req:history:notes:get', { id: normalized });
    return response.notes && typeof response.notes === 'object' ? response.notes : null;
  }

  async saveShotNotes(id, updates, { merge = true } = {}) {
    const normalized = normalizeShotId(id);
    const existing = merge ? sanitizeExistingNotes(await this.getShotNotes(normalized)) : {};
    const filteredUpdates = {};
    for (const [key, value] of Object.entries(updates)) {
      if (value !== undefined) filteredUpdates[key] = value;
    }

    const finalNotes = { id: normalized, ...existing, ...filteredUpdates };
    const doseIn = finalNotes.doseIn ? Number(finalNotes.doseIn) : NaN;
    const doseOut = finalNotes.doseOut ? Number(finalNotes.doseOut) : NaN;
    const doseChanged = filteredUpdates.doseIn !== undefined || filteredUpdates.doseOut !== undefined;
    if (filteredUpdates.ratio === undefined) {
      if (Number.isFinite(doseIn) && doseIn > 0 && Number.isFinite(doseOut) && doseOut > 0) {
        finalNotes.ratio = (doseOut / doseIn).toFixed(2);
      } else if (doseChanged) {
        delete finalNotes.ratio;
      }
    }

    await this.request('req:history:notes:save', { id: normalized, notes: finalNotes });
    return { ok: true, id: normalized, notes: finalNotes };
  }

  async request(type, payload = {}) {
    const rid = randomUUID();
    const expectedType = `res:${type.slice(4)}`;
    return this.withSocket(socket => new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('message', onMessage);
        socket.off('error', onError);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for ${expectedType}`));
      }, this.timeoutMs);
      const onError = error => {
        cleanup();
        reject(error);
      };
      const onMessage = raw => {
        let message;
        try { message = JSON.parse(raw.toString()); } catch { return; }
        if (!message || typeof message !== 'object' || message.tp !== expectedType || message.rid !== rid) return;
        cleanup();
        if (message.error) reject(new Error(`GaggiMate request failed: ${message.error}`));
        else resolve(message);
      };
      socket.on('message', onMessage);
      socket.once('error', onError);
      socket.send(JSON.stringify({ tp: type, rid, ...payload }));
    }));
  }

  async withSocket(operation) {
    const url = new URL('/ws', this.baseUrl);
    url.protocol = 'ws:';
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, {
        handshakeTimeout: this.timeoutMs,
        maxPayload: MAX_RESPONSE_BYTES,
        perMessageDeflate: false,
      });
      let settled = false;
      let connected = false;
      let timeout;
      const finish = (callback, value, terminate = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        socket.removeAllListeners('message');
        if (terminate || socket.readyState === WebSocket.CONNECTING) {
          socket.terminate();
        } else if (socket.readyState === WebSocket.OPEN) {
          socket.close();
        }
        callback(value);
      };
      timeout = setTimeout(() => {
        const message = connected
          ? 'Timed out waiting for GaggiMate WebSocket response'
          : 'Timed out connecting to GaggiMate WebSocket';
        finish(reject, new Error(message), true);
      }, this.timeoutMs);
      socket.once('open', async () => {
        connected = true;
        clearTimeout(timeout);
        timeout = setTimeout(
          () => finish(reject, new Error('Timed out waiting for GaggiMate WebSocket response'), true),
          this.timeoutMs + 250,
        );
        try {
          const result = await operation(socket);
          finish(resolve, result);
        } catch (error) {
          finish(reject, error, true);
        }
      });
      socket.once('error', error => finish(reject, new Error(`GaggiMate WebSocket error: ${error.message}`), true));
      socket.once('close', code => {
        if (!settled) finish(reject, new Error(`GaggiMate WebSocket closed before replying (code ${code})`), true);
      });
    });
  }

  async getFirmwareInfo() {
    return this.withSocket(socket => new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('message', onMessage);
        socket.off('error', onError);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Timed out waiting for res:ota-settings'));
      }, this.timeoutMs);
      const onError = error => {
        cleanup();
        reject(error);
      };
      const onMessage = raw => {
        let message;
        try { message = JSON.parse(raw.toString()); } catch { return; }
        // Firmware omits rid on res:ota-settings and interleaves evt:status frames.
        if (!message || typeof message !== 'object' || message.tp !== 'res:ota-settings') return;
        cleanup();
        resolve({
          displayVersion: message.displayVersion ?? null,
          controllerVersion: message.controllerVersion ?? null,
          latestVersion: message.latestVersion ?? null,
          hardware: message.hardware ?? null,
          channel: message.channel ?? null,
          displayUpdateAvailable: Boolean(message.displayUpdateAvailable),
          controllerUpdateAvailable: Boolean(message.controllerUpdateAvailable),
          updating: Boolean(message.updating),
        });
      };
      socket.on('message', onMessage);
      socket.once('error', onError);
      socket.send(JSON.stringify({ tp: 'req:ota-settings', update: false }));
    }));
  }

  async getScaleInfo() {
    const bytes = await this.httpGet('/api/scales/info', MAX_RESPONSE_BYTES, 'application/json');
    let parsed;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(bytes));
    } catch {
      throw new Error('GaggiMate returned invalid JSON for scale info');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('GaggiMate returned an invalid scale info payload');
    }
    return parsed;
  }

  async httpGet(path, maxBytes = MAX_RESPONSE_BYTES, accept = 'application/octet-stream') {
    const url = new URL(path, this.baseUrl);
    const limitLabel = `${Math.round(maxBytes / 1024)} KiB`;
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: { accept },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`GaggiMate HTTP request failed with status ${response.status}`);
    }

    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`GaggiMate response exceeded the ${limitLabel} safety limit`);
      }
    }

    if (!response.body) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > maxBytes) {
        throw new Error(`GaggiMate response exceeded the ${limitLabel} safety limit`);
      }
      return bytes;
    }

    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`GaggiMate response exceeded the ${limitLabel} safety limit`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const result = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  }
}
