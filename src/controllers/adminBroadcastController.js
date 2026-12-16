const User = require('../models/User');
const PushToken = require('../models/PushToken');
const Notification = require('../models/Notification');
const Broadcast = require('../models/Broadcast');
const { sendToUsers, CHANNEL, isConfigured } = require('../services/push');
const { asyncHandler } = require('../utils/asyncHandler');

const MAX_TITLE = 65;
const MAX_MESSAGE = 180;

// How many handsets a broadcast would actually land on. Counting customer
// tokens only: a PushToken row carries either a userId or a vendorId, never
// both, so partner handsets stay out of a customer promotion.
async function audience() {
  const [rows, totalCustomers] = await Promise.all([
    PushToken.find({ userId: { $ne: null } }).select('userId platform').lean(),
    User.countDocuments(),
  ]);
  const userIds = [...new Set(rows.map((r) => String(r.userId)))];
  return {
    devices: rows.length,
    customers: userIds.length,
    android: rows.filter((r) => r.platform === 'android').length,
    ios: rows.filter((r) => r.platform === 'ios').length,
    totalCustomers,
    userIds,
  };
}

// GET /api/admin/broadcast
// What the compose screen needs before anything is sent: who it would reach,
// and what has already gone out.
const getBroadcastContext = asyncHandler(async (req, res) => {
  const { userIds, ...reach } = await audience();
  const history = await Broadcast.find().sort({ createdAt: -1 }).limit(20).lean();
  res.json({ reach, pushConfigured: isConfigured(), history, limits: { title: MAX_TITLE, message: MAX_MESSAGE } });
});

// POST /api/admin/broadcast { title, message }
// Sends an offer/announcement to every customer who has a registered
// handset, and files the same text in their in-app notification list so it
// is still there when they open the app later.
const broadcast = asyncHandler(async (req, res) => {
  const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
  const message = typeof req.body.message === 'string' ? req.body.message.trim() : '';
  if (!title) return res.status(400).json({ message: 'title is required' });
  if (title.length > MAX_TITLE) return res.status(400).json({ message: `Title must be ${MAX_TITLE} characters or fewer` });
  if (message.length > MAX_MESSAGE) return res.status(400).json({ message: `Message must be ${MAX_MESSAGE} characters or fewer` });

  const { userIds, devices } = await audience();

  // File the in-app copy for every registered customer, not just the ones
  // with a live token, so the notifications screen matches what was sent.
  const allUserIds = await User.find().select('_id').lean();
  await Notification.insertMany(
    allUserIds.map((u) => ({ userId: u._id, title, message, group: 'Today' })),
  ).catch((err) => console.error('[broadcast] in-app copy failed:', err.message));

  const sent = await sendToUsers({
    userIds,
    title,
    body: message,
    data: { type: 'promotion' },
    channelId: CHANNEL.offers,
  });

  const result = {
    ok: true,
    pushConfigured: isConfigured(),
    devicesTargeted: devices,
    customersReached: userIds.length,
    pushesSent: sent,
    inAppFiledFor: allUserIds.length,
  };

  // Recorded after the fact: a failed write here must not make a send that
  // already happened look like it did not.
  const record = await Broadcast.create({
    title,
    message,
    // Guarded: a token whose subject is not an ObjectId must not make the
    // history write throw after the push has already gone out.
    sentBy: /^[a-f\d]{24}$/i.test(String(req.adminId || '')) ? req.adminId : null,
    devicesTargeted: result.devicesTargeted,
    customersReached: result.customersReached,
    pushesSent: result.pushesSent,
    inAppFiledFor: result.inAppFiledFor,
    pushConfigured: result.pushConfigured,
  }).catch((err) => {
    console.error('[broadcast] history write failed:', err.message);
    return null;
  });

  res.json({ ...result, broadcast: record });
});

module.exports = { broadcast, getBroadcastContext };
