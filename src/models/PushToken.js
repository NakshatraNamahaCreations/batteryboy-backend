const mongoose = require('mongoose');

// One row per device, not per account: a customer may be signed in on a
// phone and a tablet, and both should ring. `token` is the unique key, so
// re-registering the same device moves it to the current owner instead of
// leaving a stale row that would push a job offer to whoever had the
// handset before.
const pushTokenSchema = new mongoose.Schema(
  {
    token: { type: String, required: true, unique: true, trim: true },
    // Exactly one of these is set, depending on which app registered.
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', default: null, index: true },
    platform: { type: String, enum: ['android', 'ios'], default: 'android' },
    // Bumped on every register call so we can prune handsets that have not
    // checked in for months without waiting for FCM to report them stale.
    lastSeenAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
);

module.exports = mongoose.model('PushToken', pushTokenSchema);
