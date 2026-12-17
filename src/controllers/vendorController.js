const Vendor = require('../models/Vendor');
const Order = require('../models/Order');
const { asyncHandler } = require('../utils/asyncHandler');
const { serializeVendor } = require('./vendorAuthController');
const { RING_WINDOW_MS, ACTIVE_JOB_STATUSES, offerWaitingJobsTo } = require('../services/dispatch');
const { sendTo, CHANNEL } = require('../services/push');

// A partner's unfinished job, if any — while it exists they get no new
// requests. One job at a time, for every kind of partner: a customer should
// never be handed someone who is already out on another call.
async function currentJob(vendor) {
  if (!vendor) return null;
  return Order.findOne({ vendorId: vendor._id, status: { $in: ACTIVE_JOB_STATUSES } }).select('_id serviceLabel status');
}
const { earningsSummary, earningsRange } = require('../services/earnings');

// GET /api/vendor/me
const getMe = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findById(req.vendorId);
  if (!vendor) return res.status(404).json({ message: 'Partner not found' });
  res.json({ vendor: serializeVendor(vendor) });
});

const VENDOR_TYPES = ['battery_technician', 'mechanic', 'puncture_technician', 'towing_provider', 'multi_service'];

// PATCH /api/vendor/me { name, vendorType?, city?, email? } — completes the
// profile a self-registered partner starts with (see vendorAuthController.sendOtp).
const updateMe = asyncHandler(async (req, res) => {
  const { name, vendorType, city, email } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ message: 'Name is required' });
  if (vendorType !== undefined && !VENDOR_TYPES.includes(vendorType)) {
    return res.status(400).json({ message: 'Invalid vendor type' });
  }

  const update = { name: name.trim() };
  if (vendorType !== undefined) update.vendorType = vendorType;
  if (city !== undefined) update.city = city.trim();
  if (email !== undefined) update.email = email.trim();

  const vendor = await Vendor.findByIdAndUpdate(req.vendorId, { $set: update }, { new: true, runValidators: true });
  if (!vendor) return res.status(404).json({ message: 'Partner not found' });
  res.json({ vendor: serializeVendor(vendor) });
});

// PATCH /api/vendor/status { online }
const setStatus = asyncHandler(async (req, res) => {
  const { online } = req.body;
  const vendor = await Vendor.findByIdAndUpdate(req.vendorId, { $set: { online: !!online } }, { new: true });
  if (!vendor) return res.status(404).json({ message: 'Partner not found' });
  if (vendor.online) await offerWaitingJobsTo(vendor._id).catch((err) => console.error('[dispatch] offerWaitingJobsTo failed:', err));
  res.json({ vendor: serializeVendor(vendor) });
});

// PATCH /api/vendor/location { lat, lng }
const updateLocation = asyncHandler(async (req, res) => {
  const { lat, lng } = req.body;
  if (typeof lat !== 'number' || typeof lng !== 'number') {
    return res.status(400).json({ message: 'lat and lng must be numbers' });
  }
  await Vendor.findByIdAndUpdate(req.vendorId, {
    $set: { location: { type: 'Point', coordinates: [lng, lat] }, lastLocationAt: new Date() },
  });
  res.json({ success: true });
});

function haversineKm(a, b) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

// GET /api/vendor/offers — bookings currently being broadcast to this partner
const listOffers = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findById(req.vendorId);
  const busyWith = await currentJob(vendor);
  if (busyWith) return res.json({ offers: [], busyWithOrderId: busyWith._id });
  const orders = await Order.find({
    status: 'searching',
    vendorId: null,
    'dispatch.offeredVendorIds': req.vendorId,
    'dispatch.declinedVendorIds': { $ne: req.vendorId },
  })
    .populate('userId', 'name phone')
    .populate('addressId')
    .sort({ createdAt: -1 });

  const [vLng, vLat] = vendor?.location?.coordinates || [0, 0];
  const offers = orders.map((o) => {
    const addr = o.addressId;
    const distanceKm = addr?.lat != null && addr?.lng != null ? haversineKm({ lat: vLat, lng: vLng }, { lat: addr.lat, lng: addr.lng }) : null;
    return {
      orderId: o._id,
      serviceLabel: o.serviceLabel,
      vehicleLabel: o.vehicleLabel,
      amount: o.amount,
      addressLine: addr?.line1 || o.addressLabel,
      isTowing: o.services.includes('towing'),
      dropLine: o.drop?.label || null,
      tripKm: o.tripKm ?? null,
      customerName: o.userId?.name || 'Customer',
      ring: o.dispatch.ring,
      ringRadiusKm: o.dispatch.ringRadiusKm,
      distanceKm: distanceKm != null ? Math.round(distanceKm * 10) / 10 : null,
      expiresInSeconds: o.dispatch.ringExpiresAt ? Math.max(0, Math.round((o.dispatch.ringExpiresAt.getTime() - Date.now()) / 1000)) : Math.round(RING_WINDOW_MS / 1000),
    };
  });

  res.json({ offers });
});

// POST /api/vendor/offers/:orderId/accept
const acceptOffer = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findById(req.vendorId).select('vendorType');
  if (await currentJob(vendor)) {
    return res.status(409).json({ message: 'Finish your current job first — new requests appear once it is completed.' });
  }
  // Atomic: only succeeds if nobody has claimed it yet — the natural race
  // guard against two partners accepting the same booking at once.
  const order = await Order.findOneAndUpdate(
    { _id: req.params.orderId, status: 'searching', vendorId: null, 'dispatch.offeredVendorIds': req.vendorId },
    { $set: { status: 'assigned', vendorId: req.vendorId } },
    { new: true },
  );
  if (!order) {
    return res.status(409).json({ message: 'This job is no longer available — it may have been taken or cancelled.' });
  }
  // Two quick taps on two different offers could both pass the check above
  // (each reads before the other writes); if this partner now holds more than
  // one job, hand this one back so the booking returns to the queue rather
  // than sitting with someone who cannot come.
  const held = await Order.find({ vendorId: req.vendorId, status: { $in: ACTIVE_JOB_STATUSES } }).select('_id updatedAt').sort({ updatedAt: 1, _id: 1 });
  // Both racing requests see the same list, so they agree on which job to
  // keep (the first claimed) and only the other one is handed back.
  if (held.length > 1 && String(held[0]._id) !== String(order._id)) {
    await Order.updateOne({ _id: order._id, vendorId: req.vendorId, status: 'assigned' }, { $set: { status: 'searching', vendorId: null } });
    return res.status(409).json({ message: 'Finish your current job first — new requests appear once it is completed.' });
  }
  // The customer has been watching a 'finding your nearest Battery Boy'
  // screen since they booked — this is the update they are waiting for.
  sendTo({
    userId: order.userId,
    title: 'Partner assigned',
    body: 'A Battery Boy partner accepted your booking and is on the way.',
    data: { type: 'order_assigned', orderId: String(order._id) },
    channelId: CHANNEL.orders,
  }).catch((err) => console.error('[push] assigned notice failed:', err.message));

  res.json({ order });
});

// POST /api/vendor/offers/:orderId/decline
const declineOffer = asyncHandler(async (req, res) => {
  const order = await Order.findOneAndUpdate(
    { _id: req.params.orderId, status: 'searching' },
    { $addToSet: { 'dispatch.declinedVendorIds': req.vendorId } },
    { new: true },
  );
  if (!order) return res.status(404).json({ message: 'Offer not found' });
  res.json({ success: true });
});

// GET /api/vendor/earnings — totals for today / yesterday / this week /
// this month / this year / all time (India time), in one call.
const getEarningsSummary = asyncHandler(async (req, res) => {
  res.json(await earningsSummary(req.vendorId));
});

// GET /api/vendor/earnings/range?from=YYYY-MM-DD&to=YYYY-MM-DD — custom
// period: totals, day/month breakdown for the chart and the trips.
const getEarningsRange = asyncHandler(async (req, res) => {
  res.json(await earningsRange(req.vendorId, req.query.from, req.query.to));
});

// GET /api/vendor/jobs?active=true
const listJobs = asyncHandler(async (req, res) => {
  const filter = { vendorId: req.vendorId };
  if (req.query.active === 'true') {
    filter.status = { $in: ['assigned', 'on_way', 'arrived', 'in_progress'] };
  }
  const jobs = await Order.find(filter).populate('userId', 'name phone').populate('addressId').sort({ createdAt: -1 });
  res.json({ jobs });
});

// PATCH /api/vendor/jobs/:orderId/status { status: 'on_way' | 'arrived' | 'completed' }
// Arrival -> in_progress must go through verifyArrivalOtp instead, so the
// OTP check can't be skipped.
const ALLOWED_VENDOR_STATUSES = ['on_way', 'arrived', 'completed'];
const updateJobStatus = asyncHandler(async (req, res) => {
  const { status } = req.body;
  if (!ALLOWED_VENDOR_STATUSES.includes(status)) {
    return res.status(400).json({ message: `status must be one of ${ALLOWED_VENDOR_STATUSES.join(', ')}` });
  }
  // completedAt dates the earning (updatedAt moves on any later edit).
  const update = status === 'completed' ? { status, completedAt: new Date() } : { status };
  const order = await Order.findOneAndUpdate(
    { _id: req.params.orderId, vendorId: req.vendorId, status: { $nin: ['cancelled', 'completed'] } },
    { $set: update },
    { new: true },
  );
  if (!order) {
    const existing = await Order.findOne({ _id: req.params.orderId, vendorId: req.vendorId }).select('status');
    if (existing?.status === 'cancelled') return res.status(409).json({ message: 'The customer cancelled this job.' });
    if (existing?.status === 'completed') return res.status(409).json({ message: 'This job is already completed.' });
    return res.status(404).json({ message: 'Job not found' });
  }

  if (status === 'completed') {
    await Vendor.findByIdAndUpdate(req.vendorId, { $inc: { completedJobs: 1 } });
    await offerWaitingJobsTo(req.vendorId).catch((err) => console.error('[dispatch] offerWaitingJobsTo failed:', err));
  }

  // Keep the customer informed at each step so they are not refreshing the
  // tracking screen to find out whether anyone is actually coming.
  const CUSTOMER_NOTICE = {
    on_way: ['Partner on the way', 'Your Battery Boy partner has started towards you.'],
    arrived: ['Partner has arrived', 'Your partner is at the location — share your OTP to begin.'],
    in_progress: ['Work started', 'Your partner has started work on your vehicle.'],
    completed: ['Job completed', 'Your Battery Boy service is complete. Thanks for riding with us!'],
  };
  const notice = CUSTOMER_NOTICE[status];
  if (notice) {
    sendTo({
      userId: order.userId,
      title: notice[0],
      body: notice[1],
      data: { type: 'order_status', status, orderId: String(order._id) },
      channelId: CHANNEL.orders,
    }).catch((err) => console.error('[push] status notice failed:', err.message));
  }

  res.json({ order });
});

// POST /api/vendor/jobs/:orderId/verify-otp { otp }
const verifyArrivalOtp = asyncHandler(async (req, res) => {
  const { otp } = req.body;
  const order = await Order.findOne({ _id: req.params.orderId, vendorId: req.vendorId });
  if (!order) return res.status(404).json({ message: 'Job not found' });
  if (order.status === 'cancelled') return res.status(409).json({ message: 'The customer cancelled this job.' });

  if (!otp || String(otp).trim() !== order.serviceOtp) {
    return res.status(401).json({ message: 'Incorrect code. Ask the customer to read it out again.' });
  }

  order.status = 'in_progress';
  await order.save();
  res.json({ order });
});

module.exports = {
  getMe,
  updateMe,
  setStatus,
  updateLocation,
  listOffers,
  acceptOffer,
  declineOffer,
  listJobs,
  updateJobStatus,
  verifyArrivalOtp,
  getEarningsSummary,
  getEarningsRange,
};
