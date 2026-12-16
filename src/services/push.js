const PushToken = require('../models/PushToken');

// Firebase Cloud Messaging. The whole module is deliberately tolerant of
// missing credentials: the live backend must keep serving bookings even
// when FIREBASE_SERVICE_ACCOUNT has not been set yet, so every failure
// here is logged and swallowed rather than thrown at the caller.
let messaging = null;
let initTried = false;

function fcmClient() {
  if (initTried) return messaging;
  initTried = true;

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) {
    console.warn('[push] FIREBASE_SERVICE_ACCOUNT not set — push notifications are disabled');
    return null;
  }

  try {
    // Render and most hosts cannot hold raw newlines in an env var, so the
    // JSON is accepted either verbatim or base64-encoded.
    const json = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    const credentials = JSON.parse(json);
    // firebase-admin v13+ ships only the modular entry points; the old
    // admin.messaging() / admin.credential namespace was removed.
    const { initializeApp, getApps, cert } = require('firebase-admin/app');
    const { getMessaging } = require('firebase-admin/messaging');
    const app = getApps().length ? getApps()[0] : initializeApp({ credential: cert(credentials) });
    messaging = getMessaging(app);
    console.log('[push] Firebase ready — project:', credentials.project_id);
  } catch (err) {
    console.error('[push] Firebase init failed, push disabled:', err.message);
    messaging = null;
  }
  return messaging;
}

// Android notification channels. The IDs must match the ones the apps
// create with expo-notifications, or Android silently drops the sound and
// falls back to the default channel.
const CHANNEL = {
  jobOffer: 'job-offers',   // partner app: loud, custom ringtone, bypasses Do Not Disturb
  orders: 'order-updates',  // customer app: normal notification sound
  offers: 'promotions',     // customer app: marketing, quiet
};

async function tokensFor({ userId, vendorId }) {
  const query = userId ? { userId } : { vendorId };
  const rows = await PushToken.find(query).select('token').lean();
  return rows.map((r) => r.token);
}

// Remove handsets FCM has told us are gone, so a reinstalled app does not
// keep a dead token forever.
async function pruneDeadTokens(responses, tokens) {
  const dead = [];
  responses.forEach((r, i) => {
    const code = r.error?.code || '';
    if (code.includes('registration-token-not-registered') || code.includes('invalid-argument')) {
      dead.push(tokens[i]);
    }
  });
  if (dead.length) {
    await PushToken.deleteMany({ token: { $in: dead } }).catch(() => {});
    console.log('[push] pruned', dead.length, 'dead token(s)');
  }
}

/**
 * Send one notification to every device belonging to a user or a vendor.
 * Never throws: callers sit inside booking/dispatch flows that must not
 * fail because a phone could not be reached.
 *
 * @param {object} opts
 * @param {string} [opts.userId]   customer to notify (one of userId/vendorId)
 * @param {string} [opts.vendorId] partner to notify
 * @param {string} opts.title
 * @param {string} opts.body
 * @param {object} [opts.data]     string-valued payload the app reads on tap
 * @param {string} [opts.channelId] one of CHANNEL.*; defaults to order updates
 * @param {boolean} [opts.loud]    true for job offers — max priority + ringtone
 */
async function sendTo({ userId, vendorId, title, body, data = {}, channelId, loud = false }) {
  try {
    const fcm = fcmClient();
    if (!fcm) return { sent: 0, skipped: 'not-configured' };

    const tokens = await tokensFor({ userId, vendorId });
    if (!tokens.length) return { sent: 0, skipped: 'no-tokens' };

    // FCM requires every data value to be a string.
    const stringData = Object.fromEntries(
      Object.entries(data).map(([k, v]) => [k, v == null ? '' : String(v)]),
    );

    const res = await fcm.sendEachForMulticast({
      tokens,
      notification: { title, body },
      data: stringData,
      android: {
        priority: 'high',
        notification: {
          channelId: channelId || CHANNEL.orders,
          // FCM wants the res/raw resource name without its extension; the
          // app's channel names the same file as 'job_offer.wav'. On Android 8+
          // the channel's sound wins anyway — this covers older handsets.
          sound: loud ? 'job_offer' : 'default',
          // A job offer is worth waking the screen for; an order update is not.
          priority: loud ? 'max' : 'default',
          defaultVibrateTimings: !loud,
          vibrateTimingsMillis: loud ? [0, 500, 300, 500, 300, 500] : undefined,
        },
      },
      apns: {
        payload: { aps: { sound: loud ? 'job_offer.caf' : 'default' } },
      },
    });

    await pruneDeadTokens(res.responses, tokens);
    return { sent: res.successCount, failed: res.failureCount };
  } catch (err) {
    console.error('[push] sendTo failed:', err.message);
    return { sent: 0, error: err.message };
  }
}

/** Fan out to many customers at once — used by admin broadcast offers. */
async function sendToUsers({ userIds, title, body, data = {}, channelId }) {
  const results = await Promise.all(
    userIds.map((userId) => sendTo({ userId, title, body, data, channelId })),
  );
  return results.reduce((n, r) => n + (r.sent || 0), 0);
}

module.exports = { sendTo, sendToUsers, CHANNEL, isConfigured: () => !!fcmClient() };
