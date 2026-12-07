const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_CALLS = 50;
const PRESENCE_TTL_MS = 25000;
const REDIS_PREFIX = 'lawyer-bell:';

function getRedisCredentials() {
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || '';
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || '';
  if (url && token) {
    return { url: url.replace(/\/+$/, ''), token };
  }
  return null;
}

function getStorageMode() {
  if (getRedisCredentials()) return 'redis';
  if (process.env.VERCEL) return 'tmp';
  return 'file';
}

function getDataFilePath() {
  if (process.env.DATA_FILE) {
    return path.resolve(process.env.DATA_FILE);
  }
  if (process.env.VERCEL) {
    return path.join(os.tmpdir(), 'lawyer-bell-store.json');
  }
  return path.join(__dirname, '..', 'data', 'store.json');
}

function emptyState() {
  return {
    vapid: null,
    subscriptions: [],
    calls: [],
    lastCallAt: 0,
  };
}

let cachedFileState = null;
const memoryPresence = new Map();

function ensureDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function loadFileState() {
  if (cachedFileState) {
    return cachedFileState;
  }

  const filePath = getDataFilePath();
  ensureDir(filePath);

  if (!fs.existsSync(filePath)) {
    cachedFileState = emptyState();
    saveFileState(cachedFileState);
    return cachedFileState;
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    cachedFileState = {
      vapid: parsed && parsed.vapid ? parsed.vapid : null,
      subscriptions: Array.isArray(parsed && parsed.subscriptions) ? parsed.subscriptions : [],
      calls: Array.isArray(parsed && parsed.calls) ? parsed.calls.slice(0, MAX_CALLS) : [],
      lastCallAt: Number(parsed && parsed.lastCallAt) || 0,
    };
  } catch {
    cachedFileState = emptyState();
    saveFileState(cachedFileState);
  }

  return cachedFileState;
}

function saveFileState(state) {
  const filePath = getDataFilePath();
  ensureDir(filePath);
  const json = JSON.stringify(state, null, 2);
  const tmpPath = `${filePath}.${process.pid}.tmp`;

  try {
    fs.writeFileSync(tmpPath, json, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (err && (err.code === 'EPERM' || err.code === 'EXDEV' || err.code === 'EACCES')) {
      fs.writeFileSync(filePath, json, 'utf8');
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup error
      }
    } else {
      throw err;
    }
  }
}

async function redisCmd(args) {
  const creds = getRedisCredentials();
  if (!creds) {
    throw new Error('Redis credentials not configured');
  }

  const res = await fetch(creds.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${creds.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Redis REST HTTP ${res.status}: ${text}`);
  }

  const payload = await res.json();
  if (payload && payload.error) {
    throw new Error(`Redis REST error: ${payload.error}`);
  }
  return payload ? payload.result : null;
}

function parseHashPairs(raw) {
  const items = [];
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      items.push([raw[i], raw[i + 1]]);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      items.push([k, v]);
    }
  }
  return items;
}

function toPublicSubscription(entry) {
  return {
    id: entry.id,
    deviceId: entry.deviceId,
    deviceName: entry.deviceName,
    platform: entry.platform,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

async function getVapid() {
  if (getStorageMode() === 'redis') {
    const raw = await redisCmd(['GET', `${REDIS_PREFIX}vapid`]);
    if (!raw) return null;
    try {
      return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return null;
    }
  }
  return loadFileState().vapid;
}

async function setVapid(vapid) {
  if (getStorageMode() === 'redis') {
    await redisCmd(['SET', `${REDIS_PREFIX}vapid`, JSON.stringify(vapid)]);
    return vapid;
  }
  const state = loadFileState();
  state.vapid = vapid;
  saveFileState(state);
  return state.vapid;
}

async function getSubscriptions() {
  if (getStorageMode() === 'redis') {
    const raw = await redisCmd(['HGETALL', `${REDIS_PREFIX}subs`]);
    const list = [];
    for (const [, val] of parseHashPairs(raw)) {
      try {
        const parsed = typeof val === 'string' ? JSON.parse(val) : val;
        if (parsed && parsed.subscription) list.push(parsed);
      } catch {
        // Skip malformed entry
      }
    }
    list.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    return list;
  }
  return loadFileState().subscriptions;
}

async function getPublicSubscriptions() {
  const subs = await getSubscriptions();
  return subs.map(toPublicSubscription);
}

async function upsertSubscription({ deviceId, deviceName, platform, subscription }) {
  const now = new Date().toISOString();
  const endpoint = subscription.endpoint;

  const cleanDeviceId = String(deviceId || '').trim().slice(0, 80) || crypto.randomUUID();
  const cleanDeviceName = String(deviceName || '').trim().slice(0, 60) || 'อุปกรณ์รับแจ้งเตือน';
  const cleanPlatform = String(platform || '').trim().slice(0, 40) || 'Web';

  if (getStorageMode() === 'redis') {
    const subs = await getSubscriptions();
    const existing = subs.find(
      (item) =>
        (item.subscription && item.subscription.endpoint === endpoint) ||
        (cleanDeviceId && item.deviceId === cleanDeviceId)
    );

    const entry = existing
      ? {
          ...existing,
          deviceId: cleanDeviceId,
          deviceName: cleanDeviceName,
          platform: cleanPlatform,
          subscription,
          updatedAt: now,
        }
      : {
          id: crypto.randomUUID(),
          deviceId: cleanDeviceId,
          deviceName: cleanDeviceName,
          platform: cleanPlatform,
          subscription,
          createdAt: now,
          updatedAt: now,
        };

    await redisCmd(['HSET', `${REDIS_PREFIX}subs`, entry.id, JSON.stringify(entry)]);
    return toPublicSubscription(entry);
  }

  const state = loadFileState();
  const existingIndex = state.subscriptions.findIndex(
    (item) =>
      (item.subscription && item.subscription.endpoint === endpoint) ||
      (cleanDeviceId && item.deviceId === cleanDeviceId)
  );

  if (existingIndex >= 0) {
    const prev = state.subscriptions[existingIndex];
    const updated = {
      ...prev,
      deviceId: cleanDeviceId,
      deviceName: cleanDeviceName,
      platform: cleanPlatform,
      subscription,
      updatedAt: now,
    };
    state.subscriptions[existingIndex] = updated;
    saveFileState(state);
    return toPublicSubscription(updated);
  }

  const created = {
    id: crypto.randomUUID(),
    deviceId: cleanDeviceId,
    deviceName: cleanDeviceName,
    platform: cleanPlatform,
    subscription,
    createdAt: now,
    updatedAt: now,
  };
  state.subscriptions.push(created);
  saveFileState(state);
  return toPublicSubscription(created);
}

async function removeSubscription(idOrDeviceId) {
  const target = String(idOrDeviceId || '').trim();
  if (!target) return false;

  if (getStorageMode() === 'redis') {
    const subs = await getSubscriptions();
    const matches = subs.filter((item) => item.id === target || item.deviceId === target);
    if (matches.length === 0) return false;
    await redisCmd(['HDEL', `${REDIS_PREFIX}subs`, ...matches.map((m) => m.id)]);
    return true;
  }

  const state = loadFileState();
  const next = state.subscriptions.filter(
    (item) => item.id !== target && item.deviceId !== target
  );
  if (next.length === state.subscriptions.length) {
    return false;
  }

  state.subscriptions = next;
  saveFileState(state);
  return true;
}

async function removeSubscriptionsByEndpoints(endpoints) {
  if (!Array.isArray(endpoints) || endpoints.length === 0) return 0;
  const endpointSet = new Set(endpoints);

  if (getStorageMode() === 'redis') {
    const subs = await getSubscriptions();
    const expiredIds = subs
      .filter((item) => item.subscription && endpointSet.has(item.subscription.endpoint))
      .map((item) => item.id);
    if (expiredIds.length === 0) return 0;
    await redisCmd(['HDEL', `${REDIS_PREFIX}subs`, ...expiredIds]);
    return expiredIds.length;
  }

  const state = loadFileState();
  const before = state.subscriptions.length;
  state.subscriptions = state.subscriptions.filter(
    (item) => !item.subscription || !endpointSet.has(item.subscription.endpoint)
  );
  const removed = before - state.subscriptions.length;
  if (removed > 0) {
    saveFileState(state);
  }
  return removed;
}

async function getCalls() {
  if (getStorageMode() === 'redis') {
    const raw = await redisCmd(['GET', `${REDIS_PREFIX}calls`]);
    if (!raw) return [];
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return Array.isArray(parsed) ? parsed.slice(0, MAX_CALLS) : [];
    } catch {
      return [];
    }
  }
  return loadFileState().calls;
}

async function addCall({ callerName, message }) {
  const call = {
    id: crypto.randomUUID(),
    callerName: String(callerName || '').trim().slice(0, 40) || 'พ่อ / แม่',
    message: String(message || '').trim().slice(0, 140),
    createdAt: new Date().toISOString(),
    status: 'ringing',
    ackBy: null,
    ackMessage: null,
    ackAt: null,
  };

  if (getStorageMode() === 'redis') {
    const calls = await getCalls();
    const next = [call, ...calls].slice(0, MAX_CALLS);
    await redisCmd(['SET', `${REDIS_PREFIX}calls`, JSON.stringify(next)]);
    return call;
  }

  const state = loadFileState();
  state.calls.unshift(call);
  if (state.calls.length > MAX_CALLS) {
    state.calls = state.calls.slice(0, MAX_CALLS);
  }
  saveFileState(state);
  return call;
}

async function ackCall(id, { deviceName, replyMessage } = {}) {
  const cleanAckBy = String(deviceName || '').trim().slice(0, 60) || 'ทนาย';
  const cleanReply = String(replyMessage || '').trim().slice(0, 120) || 'รับทราบแล้ว กำลังไปครับ!';

  if (getStorageMode() === 'redis') {
    const calls = await getCalls();
    const call = calls.find((item) => item.id === id);
    if (!call) return null;
    call.status = 'acknowledged';
    call.ackBy = cleanAckBy;
    call.ackMessage = cleanReply;
    call.ackAt = new Date().toISOString();
    await redisCmd(['SET', `${REDIS_PREFIX}calls`, JSON.stringify(calls)]);
    return call;
  }

  const state = loadFileState();
  const call = state.calls.find((item) => item.id === id);
  if (!call) return null;

  call.status = 'acknowledged';
  call.ackBy = cleanAckBy;
  call.ackMessage = cleanReply;
  call.ackAt = new Date().toISOString();
  saveFileState(state);
  return call;
}

async function clearCalls() {
  if (getStorageMode() === 'redis') {
    const calls = await getCalls();
    const next = calls.filter((item) => item.status === 'ringing');
    await redisCmd(['SET', `${REDIS_PREFIX}calls`, JSON.stringify(next)]);
    return next;
  }

  const state = loadFileState();
  state.calls = state.calls.filter((item) => item.status === 'ringing');
  saveFileState(state);
  return state.calls;
}

async function touchPresence(deviceId) {
  const cleanId = String(deviceId || '').trim().slice(0, 80);
  if (!cleanId) return;
  const now = Date.now();

  if (getStorageMode() === 'redis') {
    await redisCmd(['HSET', `${REDIS_PREFIX}presence`, cleanId, String(now)]);
    return;
  }

  memoryPresence.set(cleanId, now);
}

async function getOnlinePresenceIds() {
  const cutoff = Date.now() - PRESENCE_TTL_MS;

  if (getStorageMode() === 'redis') {
    const raw = await redisCmd(['HGETALL', `${REDIS_PREFIX}presence`]);
    const active = [];
    const stale = [];
    for (const [devId, tsRaw] of parseHashPairs(raw)) {
      const ts = Number(tsRaw) || 0;
      if (ts >= cutoff) {
        active.push(devId);
      } else {
        stale.push(devId);
      }
    }
    if (stale.length > 0) {
      redisCmd(['HDEL', `${REDIS_PREFIX}presence`, ...stale]).catch(() => {});
    }
    return active;
  }

  const active = [];
  for (const [devId, ts] of memoryPresence.entries()) {
    if (ts >= cutoff) {
      active.push(devId);
    } else {
      memoryPresence.delete(devId);
    }
  }
  return active;
}

async function getLastCallTime() {
  if (getStorageMode() === 'redis') {
    const raw = await redisCmd(['GET', `${REDIS_PREFIX}lastCallAt`]);
    return Number(raw) || 0;
  }
  return loadFileState().lastCallAt || 0;
}

async function setLastCallTime(ts) {
  const val = Number(ts) || Date.now();
  if (getStorageMode() === 'redis') {
    await redisCmd(['SET', `${REDIS_PREFIX}lastCallAt`, String(val)]);
    return;
  }
  const state = loadFileState();
  state.lastCallAt = val;
  saveFileState(state);
}

module.exports = {
  getStorageMode,
  getVapid,
  setVapid,
  getSubscriptions,
  getPublicSubscriptions,
  upsertSubscription,
  removeSubscription,
  removeSubscriptionsByEndpoints,
  getCalls,
  addCall,
  ackCall,
  clearCalls,
  touchPresence,
  getOnlinePresenceIds,
  getLastCallTime,
  setLastCallTime,
};
