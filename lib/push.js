const webpush = require('web-push');
const store = require('./store');

let configuredPublicKey = null;

async function initPush() {
  if (configuredPublicKey) {
    return configuredPublicKey;
  }

  const envPublic = process.env.VAPID_PUBLIC_KEY;
  const envPrivate = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT || 'mailto:lawyer-bell@local.app';

  let vapid = null;
  if (envPublic && envPrivate) {
    vapid = {
      publicKey: envPublic,
      privateKey: envPrivate,
      subject,
    };
  } else {
    vapid = await store.getVapid();
    if (!vapid || !vapid.publicKey || !vapid.privateKey) {
      const keys = webpush.generateVAPIDKeys();
      vapid = await store.setVapid({
        publicKey: keys.publicKey,
        privateKey: keys.privateKey,
        subject,
      });
    }
  }

  webpush.setVapidDetails(vapid.subject || subject, vapid.publicKey, vapid.privateKey);
  configuredPublicKey = vapid.publicKey;
  return configuredPublicKey;
}

async function getPublicKey() {
  return initPush();
}

async function sendToSubscriptions(entries, payload) {
  await initPush();

  if (!Array.isArray(entries) || entries.length === 0) {
    return { sent: 0, failed: 0, pruned: 0, total: 0 };
  }

  const body = JSON.stringify(payload);
  const options = {
    TTL: 120,
    urgency: 'high',
  };

  const results = await Promise.allSettled(
    entries.map((entry) => webpush.sendNotification(entry.subscription, body, options))
  );

  let sent = 0;
  let failed = 0;
  const expiredEndpoints = [];

  results.forEach((result, idx) => {
    if (result.status === 'fulfilled') {
      sent += 1;
      return;
    }

    failed += 1;
    const reason = result.reason || {};
    const statusCode = reason.statusCode;
    if (statusCode === 404 || statusCode === 410) {
      const endpoint = entries[idx] && entries[idx].subscription && entries[idx].subscription.endpoint;
      if (endpoint) {
        expiredEndpoints.push(endpoint);
      }
    }
  });

  const pruned = await store.removeSubscriptionsByEndpoints(expiredEndpoints);
  return {
    sent,
    failed,
    pruned,
    total: entries.length,
  };
}

async function sendPushToAll(payload) {
  const subs = await store.getSubscriptions();
  return sendToSubscriptions(subs, payload);
}

async function sendPushToOne(subscriptionId, payload) {
  const subs = await store.getSubscriptions();
  const entries = subs.filter(
    (item) => item.id === subscriptionId || item.deviceId === subscriptionId
  );
  return sendToSubscriptions(entries, payload);
}

module.exports = {
  getPublicKey,
  sendToSubscriptions,
  sendPushToAll,
  sendPushToOne,
};
