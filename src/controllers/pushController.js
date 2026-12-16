const PushToken = require('../models/PushToken');
const { asyncHandler } = require('../utils/asyncHandler');

// Shared by both apps. Registering is an upsert keyed on the token itself:
// if this handset was previously signed in as someone else, the row moves
// to the caller instead of leaving the old owner subscribed to a phone
// they no longer hold.
function registerFor(ownerField) {
  return asyncHandler(async (req, res) => {
    const { token, platform } = req.body;
    if (typeof token !== 'string' || !token.trim()) {
      return res.status(400).json({ message: 'token is required' });
    }
    const ownerId = ownerField === 'userId' ? req.userId : req.vendorId;
    await PushToken.findOneAndUpdate(
      { token: token.trim() },
      {
        $set: {
          [ownerField]: ownerId,
          // Clear the other side so a shared handset cannot stay registered
          // as both a customer and a partner at once.
          [ownerField === 'userId' ? 'vendorId' : 'userId']: null,
          platform: platform === 'ios' ? 'ios' : 'android',
          lastSeenAt: new Date(),
        },
      },
      { upsert: true, new: true },
    );
    res.json({ ok: true });
  });
}

// Called on logout so the handset stops ringing for an account that is no
// longer signed in on it.
const unregister = asyncHandler(async (req, res) => {
  const { token } = req.body;
  if (typeof token === 'string' && token.trim()) {
    await PushToken.deleteOne({ token: token.trim() });
  }
  res.json({ ok: true });
});

module.exports = {
  registerUserToken: registerFor('userId'),
  registerVendorToken: registerFor('vendorId'),
  unregister,
};
