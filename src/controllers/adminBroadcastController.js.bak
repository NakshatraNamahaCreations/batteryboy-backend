const User = require('../models/User');
const PushToken = require('../models/PushToken');
const Notification = require('../models/Notification');
const { sendToUsers, CHANNEL, isConfigured } = require('../services/push');
const { asyncHandler } = require('../utils/asyncHandler');

// POST /api/admin/broadcast { title, message }
// Sends an offer/announcement to every customer who has a registered
// handset, and files the same text in their in-app notification list so it
// is still there when they open the app later.
const broadcast = asyncHandler(async (req, res) => {
  const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
  const message = typeof req.body.message === 'string' ? req.body.message.trim() : '';
  if (!title) return res.status(400).json({ message: 'title is required' });

  // Only customers — a PushToken row carries either a userId or a vendorId,
  // never both, so filtering on userId keeps partner handsets out of a
  // customer promotion.
  const rows = await PushToken.find({ userId: { $ne: null } }).select('userId').lean();
  const userIds = [...new Set(rows.map((r) => String(r.userId)))];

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

  res.json({
    ok: true,
    pushConfigured: isConfigured(),
    devicesTargeted: rows.length,
    customersReached: userIds.length,
    pushesSent: sent,
    inAppFiledFor: allUserIds.length,
  });
});

module.exports = { broadcast };
