import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { parseRecentShotIndex } from './shot-index.js';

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
      const failTimer = setTimeout(() => {
        if (gotFrame) resolve(status);
        else reject(new Error('Timed out waiting for GaggiMate status'));
      }, this.timeoutMs);
      const onMessage = raw => {
        let message;
        try { message = JSON.parse(raw.toString()); } catch { return; }
        if (message.tp !== 'evt:status') return;
        Object.assign(status, message);
        gotFrame = true;
        clearTimeout(failTimer);
        clearTimeout(settleTimer);
        // Firmware sends state and telemetry as partial frames; merge briefly to collect both.
        settleTimer = setTimeout(() => resolve(status), 250);
      };
      socket.on('message', onMessage);
      socket.once('error', error => { clearTimeout(failTimer); clearTimeout(settleTimer); reject(error); });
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

  async listRecentShots(limit = 8) {
    const response = await this.httpGet(`/api/history/recent.bin?limit=${encodeURIComponent(limit)}`);
    return parseRecentShotIndex(response);
  }

  async request(type, payload = {}) {
    const rid = randomUUID();
    const expectedType = `res:${type.slice(4)}`;
    return this.withSocket(socket => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${expectedType}`)), this.timeoutMs);
      const onMessage = raw => {
        let message;
        try { message = JSON.parse(raw.toString()); } catch { return; }
        if (message.tp !== expectedType || message.rid !== rid) return;
        clearTimeout(timer);
        if (message.error) reject(new Error(`GaggiMate request failed: ${message.error}`));
        else resolve(message);
      };
      socket.on('message', onMessage);
      socket.once('error', error => { clearTimeout(timer); reject(error); });
      socket.send(JSON.stringify({ tp: type, rid, ...payload }));
    }));
  }

  async withSocket(operation) {
    const url = new URL('/ws', this.baseUrl);
    url.protocol = 'ws:';
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url, {
        handshakeTimeout: this.timeoutMs,
        maxPayload: 64 * 1024,
        perMessageDeflate: false,
      });
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        socket.removeAllListeners('message');
        socket.close();
        callback(value);
      };
      const timeout = setTimeout(() => finish(reject, new Error('Timed out connecting to GaggiMate WebSocket')), this.timeoutMs);
      socket.once('open', async () => {
        try {
          const result = await operation(socket);
          finish(resolve, result);
        } catch (error) {
          finish(reject, error);
        }
      });
      socket.once('error', error => finish(reject, new Error(`GaggiMate WebSocket error: ${error.message}`)));
      socket.once('close', code => {
        if (!settled) finish(reject, new Error(`GaggiMate WebSocket closed before replying (code ${code})`));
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
    if (!response.ok) throw new Error(`GaggiMate HTTP request failed with status ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > 64 * 1024) throw new Error('GaggiMate response exceeded the 64 KiB safety limit');
    return bytes;
  }
}
