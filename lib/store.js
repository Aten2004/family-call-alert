const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_DATA_FILE = path.join(__dirname, '..', 'data', 'store.json');
const MAX_CALLS = 50;

function getDataFilePath() {
  return process.env.DATA_FILE
    ? path.resolve(process.env.DATA_FILE)
    : DEFAULT_DATA_FILE;
}

function emptyState() {
  return {
    vapid: null,
    subscriptions: [],
    calls: [],
  };
}

let cachedState = null;

function ensureDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function loadState() {
  if (cachedState) {
    return cachedState;
  }

  const filePath = getDataFilePath();
  ensureDir(filePath);

  if (!fs.existsSync(filePath)) {
    cachedState = emptyState();
    saveState(cachedState);
    return cachedState;
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    cachedState = {
      vapid: parsed && parsed.vapid ? parsed.vapid : null,
      subscriptions: Array.isArray(parsed && parsed.subscriptions) ? parsed.subscriptions : [],
      calls: Array.isArray(parsed && parsed.calls) ? parsed.calls.slice(0, MAX_CALLS) : [],
    };
  } catch {
    cachedState = emptyState();
    saveState(cachedState);
  }

  return cachedState;
}

function saveState(state) {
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
        // Ignore cleanup failure for temp file
      }
    } else {
      throw err;
    }
  }
}

function getVapid() {
  return loadState().vapid;
}

function setVapid(vapid) {
  const state = loadState();
  state.vapid = vapid;
  saveState(state);
  return state.vapid;
}

function getSubscriptions() {
  return loadState().subscriptions;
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

function getPublicSubscriptions() {
  return loadState().subscriptions.map(toPublicSubscription);
}

function upsertSubscription({ deviceId, deviceName, platform, subscription }) {
  const state = loadState();
  const now = new Date().toISOString();
  const endpoint = subscription.endpoint;

  const cleanDeviceId = String(deviceId || '').trim().slice(0, 80) || crypto.randomUUID();
  const cleanDeviceName = String(deviceName || '').trim().slice(0, 60) || 'อุปกรณ์รับแจ้งเตือน';
  const cleanPlatform = String(platform || '').trim().slice(0, 40) || 'Web';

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
    saveState(state);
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
  saveState(state);
  return toPublicSubscription(created);
}

function removeSubscription(idOrDeviceId) {
  const state = loadState();
  const target = String(idOrDeviceId || '').trim();
  if (!target) return false;

  const next = state.subscriptions.filter(
    (item) => item.id !== target && item.deviceId !== target
  );
  if (next.length === state.subscriptions.length) {
    return false;
  }

  state.subscriptions = next;
  saveState(state);
  return true;
}

function removeSubscriptionsByEndpoints(endpoints) {
  if (!Array.isArray(endpoints) || endpoints.length === 0) return 0;
  const endpointSet = new Set(endpoints);
  const state = loadState();
  const before = state.subscriptions.length;
  state.subscriptions = state.subscriptions.filter(
    (item) => !item.subscription || !endpointSet.has(item.subscription.endpoint)
  );
  const removed = before - state.subscriptions.length;
  if (removed > 0) {
    saveState(state);
  }
  return removed;
}

function getCalls() {
  return loadState().calls;
}

function addCall({ callerName, message }) {
  const state = loadState();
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
  state.calls.unshift(call);
  if (state.calls.length > MAX_CALLS) {
    state.calls = state.calls.slice(0, MAX_CALLS);
  }
  saveState(state);
  return call;
}

function ackCall(id, { deviceName, replyMessage } = {}) {
  const state = loadState();
  const call = state.calls.find((item) => item.id === id);
  if (!call) return null;

  call.status = 'acknowledged';
  call.ackBy = String(deviceName || '').trim().slice(0, 60) || 'ทนาย';
  call.ackMessage = String(replyMessage || '').trim().slice(0, 120) || 'รับทราบแล้ว กำลังไปครับ!';
  call.ackAt = new Date().toISOString();
  saveState(state);
  return call;
}

function clearCalls() {
  const state = loadState();
  state.calls = state.calls.filter((item) => item.status === 'ringing');
  saveState(state);
  return state.calls;
}

module.exports = {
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
};
