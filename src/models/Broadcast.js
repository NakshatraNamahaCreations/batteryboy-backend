const mongoose = require('mongoose');

// A broadcast cannot be recalled once it leaves the server, so every send is
// recorded: what went out, when, who pressed the button, and how far it got.
const broadcastSchema = new mongoose.Schema(
  {
    title: { type: String, required: true, trim: true },
    message: { type: String, default: '', trim: true },
    sentBy: { type: mongoose.Schema.Types.ObjectId, ref: 'AdminUser', default: null },
    devicesTargeted: { type: Number, default: 0 },
    customersReached: { type: Number, default: 0 },
    pushesSent: { type: Number, default: 0 },
    inAppFiledFor: { type: Number, default: 0 },
    pushConfigured: { type: Boolean, default: false },
  },
  { timestamps: true },
);

broadcastSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Broadcast', broadcastSchema);
