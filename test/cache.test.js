import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createSnapshotCache, parseCacheSyncInterval } from '../src/cache.js';
import { registerTools } from '../src/tools.js';

test('cache is a no-op when CACHE_DIR is unset or empty', async () => {
  const cache = createSnapshotCache('');
  assert.equal(cache.enabled, false);
  await cache.load();
  await cache.setProfilesList([{ id: 'p1', label: 'P1', utility: false }]);
  assert.equal(cache.getProfilesList(), null);
});

test('parseCacheSyncInterval validates bounds cleanly', () => {
  assert.equal(parseCacheSyncInterval(undefined), 300_000);
  assert.equal(parseCacheSyncInterval('0'), 0);
  assert.equal(parseCacheSyncInterval('60000'), 60_000);
  assert.throws(() => parseCacheSyncInterval('5000'), /0 or an integer between 10000 and 86400000/);
  assert.throws(() => parseCacheSyncInterval('999999999'), /0 or an integer between 10000 and 86400000/);
});

test('snapshot cache persists atomically, ignores corrupt files, merges shots, and evicts deletes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gaggimate-cache-test-'));
  try {
    // Corrupt file should be ignored gracefully.
    await fs.writeFile(path.join(dir, 'snapshot.json'), '{not-valid-json', 'utf8');
    const cache = createSnapshotCache(dir);
    await cache.load();
    assert.equal(cache.getProfilesList(), null);

    await cache.setProfilesList([{ id: 'p1', label: 'Default', utility: false }]);
    await cache.setProfile({ id: 'p2', label: 'New', utility: false }, { updateList: true });
    await cache.setRecentShots({
      version: 2,
      entries: [
        { id: '1', timestamp: 100, volumeMl: 36, rating: null, hasNotes: false },
        { id: '2', timestamp: 200, volumeMl: 38, rating: null, hasNotes: false },
      ],
    });
    // Smaller recent fetch (limit=1) keeps older cached entry #1 and #2.
    await cache.setRecentShots({
      version: 2,
      entries: [{ id: '3', timestamp: 300, volumeMl: 40, rating: null, hasNotes: false }],
    }, { limit: 1 });
    await cache.setShotNotes('3', { id: '3', rating: 5, doseOut: '41.2' });
    await cache.setFirmwareInfo({ displayVersion: 'v1.0.0', controllerVersion: 'v1.0.0' });
    await cache.deleteProfile('p2');

    // Verify monotonic LRU eviction works accurately for numeric shot IDs.
    for (let i = 2; i <= 51; i += 1) {
      await cache.setShotLog(String(i), { id: String(i), samples: [] });
    }
    // Touch shot 2 so shot 3 becomes the least recently used entry.
    assert.ok(cache.getShotLog('2'));
    await cache.setShotLog('1', { id: '1', samples: [] });
    assert.ok(cache.getShotLog('1'), 'newly inserted numeric ID 1 must not be evicted');
    assert.ok(cache.getShotLog('2'), 'recently accessed numeric ID 2 must stay cached');
    assert.equal(cache.getShotLog('3'), null, 'least recently used numeric ID 3 should be evicted');

    // Reload from disk into a fresh cache instance.
    const reloaded = createSnapshotCache(dir);
    await reloaded.load();
    assert.deepEqual(reloaded.getProfilesList().data, [{ id: 'p1', label: 'Default', utility: false }]);
    assert.equal(reloaded.getProfile('p2'), null);
    assert.deepEqual(reloaded.getRecentShots().data.entries.map(e => e.id), ['3', '2', '1']);
    assert.equal(reloaded.getRecentShots().data.entries[0].rating, 5);
    assert.equal(reloaded.getRecentShots().data.entries[0].volumeMl, 41.2);
    assert.equal(reloaded.getFirmwareInfo().data.displayVersion, 'v1.0.0');

    // Replacement notes omitting rating and doseOut should clear rating and restore measured volume.
    await reloaded.setShotNotes('3', { id: '3', notes: 'No rating now' });
    assert.equal(reloaded.getRecentShots().data.entries[0].rating, null);
    assert.equal(reloaded.getRecentShots().data.entries[0].volumeMl, 40);

    // Successful null notes response clears hasNotes, rating, and restores recorded yield.
    await reloaded.setShotNotes('3', { id: '3', rating: 4, doseOut: '45.0' });
    assert.equal(reloaded.getRecentShots().data.entries[0].hasNotes, true);
    assert.equal(reloaded.getRecentShots().data.entries[0].rating, 4);
    assert.equal(reloaded.getRecentShots().data.entries[0].volumeMl, 45);
    await reloaded.setShotNotes('3', null);
    assert.equal(reloaded.getRecentShots().data.entries[0].hasNotes, false);
    assert.equal(reloaded.getRecentShots().data.entries[0].rating, null);
    assert.equal(reloaded.getRecentShots().data.entries[0].volumeMl, 40);

    // Nonempty refresh with limit > count removes deleted shots (e.g. shot #3 deleted).
    await reloaded.setRecentShots({
      version: 2,
      entries: [
        { id: '2', timestamp: 200, volumeMl: 38, rating: null, hasNotes: false },
        { id: '1', timestamp: 100, volumeMl: 36, rating: null, hasNotes: false },
      ],
    }, { limit: 8 });
    assert.deepEqual(reloaded.getRecentShots().data.entries.map(e => e.id), ['2', '1']);
    assert.equal(reloaded.getLatestShotId(), '2');

    // Refresh covering a window (limit=1) removes deleted shot newer than window boundary while keeping older shot #1.
    await reloaded.setRecentShots({
      version: 2,
      entries: [{ id: '2', timestamp: 200, volumeMl: 38, rating: null, hasNotes: false }],
    }, { limit: 1 });
    await reloaded.setRecentShots({
      version: 2,
      entries: [{ id: '4', timestamp: 400, volumeMl: 37, rating: null, hasNotes: false }],
    }, { limit: 2 });
    // Now cache has [4, 2, 1]; refresh with limit=2 returning [4, 1] drops deleted #2 inside the window.
    await reloaded.setRecentShots({
      version: 2,
      entries: [
        { id: '4', timestamp: 400, volumeMl: 37, rating: null, hasNotes: false },
        { id: '1', timestamp: 100, volumeMl: 36, rating: null, hasNotes: false },
      ],
    }, { limit: 2 });
    assert.deepEqual(reloaded.getRecentShots().data.entries.map(e => e.id), ['4', '1']);

    // Authoritative empty recent-shot refresh clears cached shots and latestShotId.
    await reloaded.setRecentShots({ version: 2, entries: [] });
    assert.deepEqual(reloaded.getRecentShots().data.entries, []);
    assert.equal(reloaded.getLatestShotId(), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('tools fall back to cached reads offline while status and writes still fail loudly', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gaggimate-offline-test-'));
  try {
    const cache = createSnapshotCache(dir);
    await cache.load();
    let online = true;

    const fakeClient = {
      getStatus: async () => ({ tp: 'evt:status', sys: { s: 'ready' }, m: 0, ct: 93 }),
      getFirmwareInfo: async () => ({ displayVersion: 'v2.0.0', controllerVersion: 'v2.0.0', latestVersion: 'v2.0.0' }),
      getScaleInfo: async () => ({ connected: true, name: 'Bookoo', battery: 80 }),
      listProfiles: async () => [{ id: 'adapt', label: 'Adaptive v2', utility: false }],
      getProfile: async id => ({
        id,
        label: 'Adaptive v2',
        type: 'pro',
        description: '',
        temperature: 93,
        utility: false,
        phases: [{ name: 'Brew', phase: 'brew', valve: 1, duration: 30, pump: { target: 'pressure', pressure: 8, flow: 0 } }],
      }),
      listRecentShots: async () => ({ version: 2, entries: [{ id: '1', timestamp: 100, durationMs: 30000, volumeMl: 36, rating: 4, profileId: 'adapt', profileName: 'Adaptive v2', averageTemperatureC: 93, maximumPressureBar: 8, averageFlowMlPerSecond: 2, completed: true, hasNotes: false }] }),
      getLatestShotId: async () => '99',
      getShotLog: async id => ({
        id: String(id),
        version: 8,
        profile: 'Adaptive v2',
        profileId: 'adapt',
        timestamp: 1_700_000_099,
        duration: 30_000,
        volume: 38,
        incomplete: false,
        finalExitReason: 9,
        finalExitReasonLabel: 'Ratio target',
        brewDelay: 0,
        phaseTransitions: [],
        samples: [{ t: 0, ct: 93, cp: 8, fl: 2, v: 0 }],
      }),
      getShotNotes: async () => null,
      deleteProfile: async () => ({ ok: true, deleted: 'adapt' }),
    };

    const withClient = async fn => {
      if (!online) throw new Error('Could not resolve gaggimate.local on the local network (device may be powered off)');
      return fn(fakeClient);
    };

    const handlers = new Map();
    const fakeServer = {
      registerTool(name, _meta, handler) {
        handlers.set(name, handler);
      },
    };
    registerTools(fakeServer, withClient, { cache });

    // Prime cache while online; call default analyze_shot last so it persists latestShotId '99' itself.
    await handlers.get('get_machine_info')({});
    await handlers.get('list_profiles')({});
    await handlers.get('get_profile')({ id: 'adapt' });
    await handlers.get('list_recent_shots')({ limit: 8 });
    await handlers.get('analyze_shot')({ includeCurve: false, maxCurvePoints: 40 });

    // Go offline.
    online = false;

    const analyzeOffline = await handlers.get('analyze_shot')({ includeCurve: false, maxCurvePoints: 40 });
    assert.equal(analyzeOffline.structuredContent.cached, true);
    assert.equal(analyzeOffline.structuredContent.id, '99');

    // Transient notes WS failure while shot log succeeds must preserve previously cached notes.
    await cache.setShotNotes('99', { id: '99', rating: 5, notes: 'Keep me' });
    online = true;
    fakeClient.getShotNotes = async () => { throw new Error('Transient WS error'); };
    const partialLive = await handlers.get('analyze_shot')({ id: '99', includeCurve: false, maxCurvePoints: 40 });
    assert.equal(partialLive.structuredContent.notes.notes, 'Keep me');
    assert.equal(cache.getShotNotes('99').data.notes, 'Keep me');
    online = false;

    const infoOffline = await handlers.get('get_machine_info')({});
    assert.match(infoOffline.content[0].text, /Offline \(cached snapshot/);
    assert.equal(infoOffline.structuredContent.cached, true);
    assert.equal(infoOffline.structuredContent.machineReachable, false);
    assert.equal(infoOffline.structuredContent.firmware.displayVersion, 'v2.0.0');
    assert.equal(infoOffline.structuredContent.scale, null);

    const profilesOffline = await handlers.get('list_profiles')({});
    assert.equal(profilesOffline.structuredContent.cached, true);
    assert.equal(profilesOffline.structuredContent.brewProfiles[0].id, 'adapt');

    const profileOffline = await handlers.get('get_profile')({ id: 'adapt' });
    assert.equal(profileOffline.structuredContent.cached, true);
    assert.equal(profileOffline.structuredContent.label, 'Adaptive v2');

    const shotsOffline = await handlers.get('list_recent_shots')({ limit: 5 });
    assert.equal(shotsOffline.structuredContent.cached, true);
    assert.equal(shotsOffline.structuredContent.entries.length, 1);

    // Status and writes MUST still fail loudly when offline.
    await assert.rejects(() => handlers.get('get_machine_status')({}), /powered off/);
    await assert.rejects(() => handlers.get('delete_profile')({ id: 'adapt' }), /powered off/);

    // Sanity check real McpServer registration succeeds with cache option.
    const realServer = new McpServer({ name: 'test', version: '0.1.0' });
    registerTools(realServer, withClient, { cache });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
