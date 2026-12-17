const Order = require('../models/Order');
const Battery = require('../models/Battery');
const Vehicle = require('../models/Vehicle');
const Address = require('../models/Address');
const Coupon = require('../models/Coupon');
const { asyncHandler } = require('../utils/asyncHandler');
const { computePrice, serviceLabel } = require('../utils/pricing');
const { startDispatch, offerWaitingJobsTo } = require('../services/dispatch');
const { resolveTowing } = require('../services/towing');
const { applyCancellation } = require('../services/cancellation');
const { makeInvoiceNo, makeServiceOtp } = require('../utils/orderCodes');

async function resolveBattery(services, batteryId) {
  if (!services.includes('replacement')) return null;
  if (!batteryId) throw Object.assign(new Error('batteryId is required for a replacement service'), { status: 400 });
  const battery = await Battery.findById(batteryId);
  if (!battery) throw Object.assign(new Error('Battery not found'), { status: 404 });
  if (battery.active === false) throw Object.assign(new Error('This battery is no longer available. Please choose another one.'), { status: 400 });
  return battery;
}

// POST /api/orders/quote { services, night, batteryId?, couponCode?, addressId?, drop? }
// Live price preview — does not touch the database beyond read-only lookups.
// Towing also needs addressId (pickup) and drop { lat, lng, label }.
const quoteOrder = asyncHandler(async (req, res) => {
  const { services, night, batteryId, couponCode, addressId, drop } = req.body;
  if (!Array.isArray(services) || services.length === 0) {
    return res.status(400).json({ message: 'services must be a non-empty array' });
  }

  const battery = await resolveBattery(services, batteryId);
  let towing = null;
  if (services.includes('towing')) {
    const address = addressId ? await Address.findOne({ _id: addressId, userId: req.userId }) : null;
    towing = await resolveTowing(services, address, drop);
  }
  const coupons = await Coupon.find({ active: true });
  const pricing = computePrice({ services, night, couponCode, towing: towing?.fare }, battery, coupons);
  res.json({ pricing, battery, towing });
});

// `location`/`lastLocationAt` included so the customer app's live tracking
// map can plot the partner's real, moving position (see vendorController.
// updateLocation, pinged by the partner app every ~20s while online).
const VENDOR_PUBLIC_FIELDS = 'name phone rating vendorType completedJobs location lastLocationAt';

// GET /api/orders
const listOrders = asyncHandler(async (req, res) => {
  const orders = await Order.find({ userId: req.userId })
    .populate('vendorId', VENDOR_PUBLIC_FIELDS)
    .populate('addressId', 'label line1 line2 lat lng')
    .sort({ createdAt: -1 });
  res.json({ orders });
});

// GET /api/orders/:id
const getOrder = asyncHandler(async (req, res) => {
  const order = await Order.findOne({ _id: req.params.id, userId: req.userId })
    .populate('vendorId', VENDOR_PUBLIC_FIELDS)
    .populate('addressId', 'label line1 line2 lat lng');
  if (!order) return res.status(404).json({ message: 'Order not found' });
  res.json({ order });
});

// POST /api/orders
// { services, vehicleId?, vehicleLabel?, batteryId?, addressId, date, slotId, slot, night, couponCode?, paymentMethod? }
// vehicleLabel is the free-text make/model the customer picked in the booking
// flow. It is only used when they have no saved Vehicle, so the admin panel
// still shows which vehicle the job is for instead of a blank cell.
const createOrder = asyncHandler(async (req, res) => {
  const { services, vehicleId, vehicleLabel: vehicleLabelInput, batteryId, addressId, date, slotId, slot, night, couponCode, paymentMethod, drop } = req.body;

  if (!Array.isArray(services) || services.length === 0) {
    return res.status(400).json({ message: 'services must be a non-empty array' });
  }
  if (!addressId) {
    return res.status(400).json({ message: 'addressId is required' });
  }

  const address = await Address.findOne({ _id: addressId, userId: req.userId });
  if (!address) return res.status(404).json({ message: 'Address not found' });

  let vehicle = null;
  if (vehicleId) {
    vehicle = await Vehicle.findOne({ _id: vehicleId, userId: req.userId });
    if (!vehicle) return res.status(404).json({ message: 'Vehicle not found' });
  }

  const battery = await resolveBattery(services, batteryId);
  const towing = await resolveTowing(services, address, drop);
  const coupons = await Coupon.find({ active: true });
  // The client may show its own live estimate, but the amount that gets
  // charged is always recomputed here from trusted server-side data.
  const pricing = computePrice({ services, night, couponCode, towing: towing?.fare }, battery, coupons);

  const order = await Order.create({
    userId: req.userId,
    services,
    serviceLabel: serviceLabel(services),
    vehicleId: vehicle?._id ?? null,
    vehicleLabel: vehicle
      ? `${vehicle.make} ${vehicle.model}`
      : (typeof vehicleLabelInput === 'string' ? vehicleLabelInput.trim().slice(0, 100) : ''),
    batteryId: battery?._id ?? null,
    batteryLabel: battery ? `${battery.brand} ${battery.model}` : '',
    addressId: address._id,
    addressLabel: address.label,
    drop: towing?.drop ?? null,
    tripKm: towing?.tripKm ?? null,
    date: date || '',
    slotId: slotId || '',
    slot: slot || '',
    night: !!night,
    couponCode: couponCode || '',
    paymentMethod: paymentMethod || '',
    pricing,
    amount: pricing.total,
    status: 'searching',
    invoiceNo: makeInvoiceNo(),
    serviceOtp: makeServiceOtp(),
  });

  // Fire and forget — the customer gets their booking confirmation
  // immediately; ring 1 offers go out to nearby partners in the background.
  startDispatch(order._id).catch((err) => console.error(`[dispatch] failed to start for order ${order._id}:`, err));

  res.status(201).json({ order });
});

// PATCH /api/orders/:id { date?, slot?, slotId? } — reschedule only. Status
// is never customer-editable (that let the app mark its own order
// "completed"); cancelling goes through POST /:id/cancel.
const updateOrder = asyncHandler(async (req, res) => {
  const order = await Order.findOne({ _id: req.params.id, userId: req.userId });
  if (!order) return res.status(404).json({ message: 'Order not found' });
  if (['completed', 'cancelled'].includes(order.status)) return res.status(400).json({ message: `This booking is ${order.status} and can no longer be changed.` });

  const editable = ['date', 'slot', 'slotId'];
  for (const field of editable) {
    if (req.body[field] !== undefined) order[field] = req.body[field];
  }

  await order.save();
  res.json({ order });
});

// POST /api/orders/:id/cancel { reason } — cancels and records the refund
// (full amount for prepaid bookings).
const cancelOrder = asyncHandler(async (req, res) => {
  const order = await Order.findOne({ _id: req.params.id, userId: req.userId });
  if (!order) return res.status(404).json({ message: 'Order not found' });
  const freedVendorId = order.vendorId;
  applyCancellation(order, { by: 'customer', reason: req.body?.reason });
  await order.save();
  if (freedVendorId) await offerWaitingJobsTo(freedVendorId).catch((err) => console.error('[dispatch] offerWaitingJobsTo failed:', err));
  await order.populate([{ path: 'vendorId', select: VENDOR_PUBLIC_FIELDS }, { path: 'addressId', select: 'label line1 line2 lat lng' }]);
  res.json({ order });
});

module.exports = { quoteOrder, listOrders, getOrder, createOrder, updateOrder, cancelOrder };
