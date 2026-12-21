import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { parseRecentShotIndex } from './shot-index.js';

export const MAX_RESPONSE_BYTES = 64 * 1024;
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

  async httpGet(path) {
    const url = new URL(path, this.baseUrl);
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: { accept: 'application/octet-stream' },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`GaggiMate HTTP request failed with status ${response.status}`);
    }

    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader !== null) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
        await response.body?.cancel().catch(() => {});
        throw new Error('GaggiMate response exceeded the 64 KiB safety limit');
      }
    }

    if (!response.body) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_RESPONSE_BYTES) {
        throw new Error('GaggiMate response exceeded the 64 KiB safety limit');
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
        if (totalBytes > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error('GaggiMate response exceeded the 64 KiB safety limit');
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
