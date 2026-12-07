const express = require('express');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');
const store = require('./lib/store');
const push = require('./lib/push');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const CALL_COOLDOWN_MS = 1500;

const app = express();
app.use(express.json({ limit: '100kb' }));

app.use(
  express.static(PUBLIC_DIR, {
    setHeaders(res, filePath) {
      const base = path.basename(filePath);
      if (base === 'sw.js' || base === 'index.html' || base === 'manifest.json') {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  })
);

function getLanUrls(port) {
  const interfaces = os.networkInterfaces();
  const urls = [];
  for (const entries of Object.values(interfaces)) {
    if (!Array.isArray(entries)) continue;
    for (const iface of entries) {
      if (iface.family === 'IPv4' && !iface.internal) {
        urls.push(`http://${iface.address}:${port}`);
      }
    }
  }
  return urls;
}

const sseClients = new Set();

function getOnlineReceiverIds() {
  const ids = new Set();
  for (const client of sseClients) {
    if (client.role === 'receiver') {
      ids.add(client.deviceId || client.clientId);
    }
  }
  return Array.from(ids);
}

function getActiveCall() {
  const calls = store.getCalls();
  return calls.find((item) => item.status === 'ringing') || null;
}

function writeSse(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function broadcast(event, data) {
  for (const client of sseClients) {
    try {
      writeSse(client.res, event, data);
    } catch {
      sseClients.delete(client);
    }
  }
}

setInterval(() => {
  for (const client of sseClients) {
    try {
      client.res.write(': ping\n\n');
    } catch {
      sseClients.delete(client);
    }
  }
}, 25000).unref();

let lastCallTimestamp = 0;

app.get('/api/config', (req, res) => {
  const onlineDeviceIds = getOnlineReceiverIds();
  res.json({
    vapidPublicKey: push.getPublicKey(),
    devices: store.getPublicSubscriptions(),
    onlineReceiversCount: onlineDeviceIds.length,
    onlineDeviceIds,
    activeCall: getActiveCall(),
    networkUrls: getLanUrls(PORT),
    port: PORT,
  });
});

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  const role = req.query.role === 'receiver' ? 'receiver' : 'caller';
  const deviceId = String(req.query.deviceId || '').trim().slice(0, 80);
  const deviceName = String(req.query.deviceName || '').trim().slice(0, 60);

  const client = {
    clientId: crypto.randomUUID(),
    res,
    role,
    deviceId,
    deviceName,
    connectedAt: new Date().toISOString(),
  };
  sseClients.add(client);

  const onlineDeviceIds = getOnlineReceiverIds();
  writeSse(res, 'init', {
    devices: store.getPublicSubscriptions(),
    calls: store.getCalls(),
    activeCall: getActiveCall(),
    onlineReceiversCount: onlineDeviceIds.length,
    onlineDeviceIds,
  });

  if (role === 'receiver') {
    broadcast('presence', {
      onlineReceiversCount: onlineDeviceIds.length,
      onlineDeviceIds,
    });
  }

  req.on('close', () => {
    const wasReceiver = client.role === 'receiver';
    sseClients.delete(client);
    if (wasReceiver) {
      const nextIds = getOnlineReceiverIds();
      broadcast('presence', {
        onlineReceiversCount: nextIds.length,
        onlineDeviceIds: nextIds,
      });
    }
  });
});

app.post('/api/subscriptions', (req, res) => {
  const { deviceId, deviceName, platform, subscription } = req.body || {};
  if (
    !subscription ||
    typeof subscription.endpoint !== 'string' ||
    !subscription.endpoint ||
    !subscription.keys ||
    typeof subscription.keys.p256dh !== 'string' ||
    typeof subscription.keys.auth !== 'string'
  ) {
    return res.status(400).json({ error: 'Invalid push subscription payload' });
  }

  const saved = store.upsertSubscription({
    deviceId,
    deviceName,
    platform,
    subscription,
  });

  const devices = store.getPublicSubscriptions();
  const onlineDeviceIds = getOnlineReceiverIds();
  broadcast('devices_updated', {
    devices,
    onlineReceiversCount: onlineDeviceIds.length,
    onlineDeviceIds,
  });

  return res.status(201).json({
    device: saved,
    devices,
  });
});

app.delete('/api/subscriptions/:id', (req, res) => {
  const removed = store.removeSubscription(req.params.id);
  const devices = store.getPublicSubscriptions();
  const onlineDeviceIds = getOnlineReceiverIds();
  if (removed) {
    broadcast('devices_updated', {
      devices,
      onlineReceiversCount: onlineDeviceIds.length,
      onlineDeviceIds,
    });
  }
  return res.json({ ok: true, removed, devices });
});

app.post('/api/call', async (req, res) => {
  const now = Date.now();
  if (now - lastCallTimestamp < CALL_COOLDOWN_MS) {
    return res.status(429).json({
      error: 'เพิ่งกดเรียกไปเมื่อสักครู่ รอ 1-2 วินาทีแล้วลองใหม่ครับ',
    });
  }
  lastCallTimestamp = now;

  const { callerName, message } = req.body || {};
  const call = store.addCall({ callerName, message });
  const calls = store.getCalls();

  broadcast('call', { call, calls });

  const bodyText = call.message
    ? `${call.callerName}: ${call.message}`
    : `${call.callerName} กดกริ่งเรียกคุณอยู่`;

  const pushResult = await push.sendPushToAll({
    type: 'call',
    callId: call.id,
    title: '🔔 เรียกทนาย!',
    body: bodyText,
    callerName: call.callerName,
    message: call.message,
    createdAt: call.createdAt,
    url: '/?mode=receiver',
  });

  if (pushResult.pruned > 0) {
    const onlineDeviceIds = getOnlineReceiverIds();
    broadcast('devices_updated', {
      devices: store.getPublicSubscriptions(),
      onlineReceiversCount: onlineDeviceIds.length,
      onlineDeviceIds,
    });
  }

  return res.status(201).json({
    call,
    onlineReceiversCount: getOnlineReceiverIds().length,
    push: pushResult,
  });
});

app.post('/api/calls/:id/ack', (req, res) => {
  const { deviceName, replyMessage } = req.body || {};
  const call = store.ackCall(req.params.id, { deviceName, replyMessage });
  if (!call) {
    return res.status(404).json({ error: 'ไม่พบรายการเรียกนี้' });
  }

  const calls = store.getCalls();
  broadcast('call_ack', { call, calls });
  return res.json({ call });
});

app.post('/api/calls/clear', (req, res) => {
  const calls = store.clearCalls();
  broadcast('calls_updated', { calls, activeCall: getActiveCall() });
  return res.json({ ok: true, calls });
});

app.post('/api/test-push', async (req, res) => {
  const { id } = req.body || {};
  const payload = {
    type: 'test',
    title: '🔔 ทดสอบกริ่งเรียกทนาย',
    body: 'แจ้งเตือนบนเครื่องนี้พร้อมใช้งานแล้ว!',
    createdAt: new Date().toISOString(),
    url: '/?mode=receiver',
  };

  const result = id
    ? await push.sendPushToOne(id, payload)
    : await push.sendPushToAll(payload);

  if (result.pruned > 0) {
    const onlineDeviceIds = getOnlineReceiverIds();
    broadcast('devices_updated', {
      devices: store.getPublicSubscriptions(),
      onlineReceiversCount: onlineDeviceIds.length,
      onlineDeviceIds,
    });
  }

  return res.json(result);
});

app.get('/api/qr', async (req, res) => {
  const text = String(req.query.text || '').trim().slice(0, 500);
  if (!text) {
    return res.status(400).json({ error: 'Missing text parameter' });
  }

  try {
    const svg = await QRCode.toString(text, {
      type: 'svg',
      margin: 2,
      color: {
        dark: '#F1F2F6',
        light: '#1F222C',
      },
    });
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(svg);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to generate QR code' });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  push.getPublicKey();
  const lanUrls = getLanUrls(PORT);
  console.log(`\n🔔 เรียกทนาย (Lawyer Bell) พร้อมใช้งานแล้ว`);
  console.log(`   ในเครื่องนี้ : http://localhost:${PORT}`);
  if (lanUrls.length > 0) {
    lanUrls.forEach((url) => {
      console.log(`   มือถือ / iPad : ${url}`);
    });
  }
  console.log('');
});
