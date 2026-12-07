const express = require('express');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');
const store = require('./lib/store');
const push = require('./lib/push');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const CALL_COOLDOWN_MS = 250;
const IS_VERCEL = Boolean(process.env.VERCEL);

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

function getSseOnlineReceiverIds() {
  const ids = new Set();
  for (const client of sseClients) {
    if (client.role === 'receiver') {
      ids.add(client.deviceId || client.clientId);
    }
  }
  return Array.from(ids);
}

async function getCombinedOnlineReceiverIds() {
  const ids = new Set(getSseOnlineReceiverIds());
  const presenceIds = await store.getOnlinePresenceIds();
  for (const id of presenceIds) {
    ids.add(id);
  }
  return Array.from(ids);
}

async function getActiveCall() {
  const calls = await store.getCalls();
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

if (!IS_VERCEL) {
  setInterval(() => {
    for (const client of sseClients) {
      try {
        client.res.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 25000).unref();
}

app.get('/api/config', async (req, res) => {
  try {
    const [vapidPublicKey, devices, onlineDeviceIds, activeCall] = await Promise.all([
      push.getPublicKey(),
      store.getPublicSubscriptions(),
      getCombinedOnlineReceiverIds(),
      getActiveCall(),
    ]);

    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      vapidPublicKey,
      devices,
      onlineReceiversCount: onlineDeviceIds.length,
      onlineDeviceIds,
      activeCall,
      networkUrls: IS_VERCEL ? [] : getLanUrls(PORT),
      port: PORT,
      realtimeMode: IS_VERCEL ? 'poll' : 'sse',
      storageMode: store.getStorageMode(),
      isVercel: IS_VERCEL,
    });
  } catch (err) {
    console.error('GET /api/config error:', err);
    return res.status(500).json({ error: 'ไม่สามารถโหลดการตั้งค่าเซิร์ฟเวอร์ได้' });
  }
});

app.get('/api/state', async (req, res) => {
  try {
    const role = req.query.role === 'receiver' ? 'receiver' : 'caller';
    const deviceId = String(req.query.deviceId || '').trim().slice(0, 80);

    if (role === 'receiver' && deviceId) {
      await store.touchPresence(deviceId);
    }

    const [devices, calls, onlineDeviceIds] = await Promise.all([
      store.getPublicSubscriptions(),
      store.getCalls(),
      getCombinedOnlineReceiverIds(),
    ]);

    const activeCall = calls.find((item) => item.status === 'ringing') || null;
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      devices,
      calls,
      activeCall,
      onlineReceiversCount: onlineDeviceIds.length,
      onlineDeviceIds,
      storageMode: store.getStorageMode(),
    });
  } catch (err) {
    console.error('GET /api/state error:', err);
    return res.status(500).json({ error: 'ไม่สามารถโหลดสถานะล่าสุดได้' });
  }
});

app.get('/api/events', async (req, res) => {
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

  try {
    const [devices, calls, onlineDeviceIds] = await Promise.all([
      store.getPublicSubscriptions(),
      store.getCalls(),
      getCombinedOnlineReceiverIds(),
    ]);
    const activeCall = calls.find((item) => item.status === 'ringing') || null;

    writeSse(res, 'init', {
      devices,
      calls,
      activeCall,
      onlineReceiversCount: onlineDeviceIds.length,
      onlineDeviceIds,
    });

    if (role === 'receiver') {
      broadcast('presence', {
        onlineReceiversCount: onlineDeviceIds.length,
        onlineDeviceIds,
      });
    }
  } catch (err) {
    console.error('GET /api/events init error:', err);
  }

  req.on('close', async () => {
    const wasReceiver = client.role === 'receiver';
    sseClients.delete(client);
    if (wasReceiver) {
      try {
        const nextIds = await getCombinedOnlineReceiverIds();
        broadcast('presence', {
          onlineReceiversCount: nextIds.length,
          onlineDeviceIds: nextIds,
        });
      } catch {
        // Ignore on disconnect
      }
    }
  });
});

app.post('/api/subscriptions', async (req, res) => {
  try {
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

    const saved = await store.upsertSubscription({
      deviceId,
      deviceName,
      platform,
      subscription,
    });

    const [devices, onlineDeviceIds] = await Promise.all([
      store.getPublicSubscriptions(),
      getCombinedOnlineReceiverIds(),
    ]);

    broadcast('devices_updated', {
      devices,
      onlineReceiversCount: onlineDeviceIds.length,
      onlineDeviceIds,
    });

    return res.status(201).json({
      device: saved,
      devices,
    });
  } catch (err) {
    console.error('POST /api/subscriptions error:', err);
    return res.status(500).json({ error: 'บันทึกอุปกรณ์ไม่สำเร็จ' });
  }
});

app.delete('/api/subscriptions/:id', async (req, res) => {
  try {
    const removed = await store.removeSubscription(req.params.id);
    const [devices, onlineDeviceIds] = await Promise.all([
      store.getPublicSubscriptions(),
      getCombinedOnlineReceiverIds(),
    ]);

    if (removed) {
      broadcast('devices_updated', {
        devices,
        onlineReceiversCount: onlineDeviceIds.length,
        onlineDeviceIds,
      });
    }
    return res.json({ ok: true, removed, devices });
  } catch (err) {
    console.error('DELETE /api/subscriptions error:', err);
    return res.status(500).json({ error: 'ลบอุปกรณ์ไม่สำเร็จ' });
  }
});

app.post('/api/call', async (req, res) => {
  try {
    const now = Date.now();
    const [lastCallAt, subscriptions] = await Promise.all([
      store.getLastCallTime(),
      store.getSubscriptions(),
      push.getPublicKey(),
    ]);

    if (now - lastCallAt < CALL_COOLDOWN_MS) {
      return res.status(429).json({
        error: 'เพิ่งกดเรียกไปเมื่อสักครู่ รอ 1-2 วินาทีแล้วลองใหม่ครับ',
      });
    }

    const { callerName, message } = req.body || {};
    const [, call] = await Promise.all([
      store.setLastCallTime(now),
      store.addCall({ callerName, message }),
    ]);

    const bodyText = call.message
      ? `${call.callerName}: ${call.message}`
      : `${call.callerName} กดกริ่งเรียกคุณอยู่`;

    const pushPayload = {
      type: 'call',
      callId: call.id,
      title: '🔔 เรียกทนาย!',
      body: bodyText,
      callerName: call.callerName,
      message: call.message,
      createdAt: call.createdAt,
      url: '/?mode=receiver',
    };

    const sseBroadcastPromise =
      sseClients.size > 0
        ? store.getCalls().then((calls) => broadcast('call', { call, calls }))
        : Promise.resolve();

    const [pushResult, onlineDeviceIds] = await Promise.all([
      push.sendToSubscriptions(subscriptions, pushPayload),
      getCombinedOnlineReceiverIds(),
      sseBroadcastPromise,
    ]);

    if (pushResult.pruned > 0 && sseClients.size > 0) {
      const devices = await store.getPublicSubscriptions();
      broadcast('devices_updated', {
        devices,
        onlineReceiversCount: onlineDeviceIds.length,
        onlineDeviceIds,
      });
    }

    return res.status(201).json({
      call,
      onlineReceiversCount: onlineDeviceIds.length,
      push: pushResult,
    });
  } catch (err) {
    console.error('POST /api/call error:', err);
    return res.status(500).json({ error: 'ส่งสัญญาณเรียกไม่สำเร็จ' });
  }
});

app.post('/api/calls/:id/ack', async (req, res) => {
  try {
    const { deviceName, replyMessage } = req.body || {};
    const call = await store.ackCall(req.params.id, { deviceName, replyMessage });
    if (!call) {
      return res.status(404).json({ error: 'ไม่พบรายการเรียกนี้' });
    }

    const calls = await store.getCalls();
    broadcast('call_ack', { call, calls });
    return res.json({ call });
  } catch (err) {
    console.error('POST /api/calls/:id/ack error:', err);
    return res.status(500).json({ error: 'ตอบรับไม่สำเร็จ' });
  }
});

app.post('/api/calls/clear', async (req, res) => {
  try {
    const calls = await store.clearCalls();
    const activeCall = calls.find((item) => item.status === 'ringing') || null;
    broadcast('calls_updated', { calls, activeCall });
    return res.json({ ok: true, calls });
  } catch (err) {
    console.error('POST /api/calls/clear error:', err);
    return res.status(500).json({ error: 'ล้างประวัติไม่สำเร็จ' });
  }
});

app.post('/api/test-push', async (req, res) => {
  try {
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
      const [devices, onlineDeviceIds] = await Promise.all([
        store.getPublicSubscriptions(),
        getCombinedOnlineReceiverIds(),
      ]);
      broadcast('devices_updated', {
        devices,
        onlineReceiversCount: onlineDeviceIds.length,
        onlineDeviceIds,
      });
    }

    return res.json(result);
  } catch (err) {
    console.error('POST /api/test-push error:', err);
    return res.status(500).json({ error: 'ส่งทดสอบแจ้งเตือนไม่สำเร็จ' });
  }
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

if (require.main === module && !IS_VERCEL) {
  app.listen(PORT, '0.0.0.0', async () => {
    try {
      await push.getPublicKey();
    } catch (err) {
      console.error('Failed to init VAPID keys:', err);
    }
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
}

module.exports = app;
