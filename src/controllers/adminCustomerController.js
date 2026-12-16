const User = require('../models/User');
const Vehicle = require('../models/Vehicle');
const Order = require('../models/Order');
const PushToken = require('../models/PushToken');
const { asyncHandler } = require('../utils/asyncHandler');

// A name and a phone number alone do not tell an operator who is worth calling.
// The list is enriched with each customer's booking history so the table can be
// sorted and filtered on behaviour, not just on who signed up last.
async function statsFor(ids) {
  if (!ids.length) return { orders: {}, vehicles: {}, push: {} };

  const [orderRows, vehicleRows, pushRows] = await Promise.all([
    Order.aggregate([
      { $match: { userId: { $in: ids } } },
      {
        $group: {
          _id: '$userId',
          orders: { $sum: 1 },
          completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } },
          cancelled: { $sum: { $cond: [{ $eq: ['$status', 'cancelled'] }, 1, 0] } },
          // Only completed jobs are money actually taken.
          spend: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, '$amount', 0] } },
          lastOrderAt: { $max: '$createdAt' },
        },
      },
    ]),
    Vehicle.aggregate([{ $match: { userId: { $in: ids } } }, { $group: { _id: '$userId', vehicles: { $sum: 1 } } }]),
    PushToken.aggregate([{ $match: { userId: { $in: ids } } }, { $group: { _id: '$userId', n: { $sum: 1 } } }]),
  ]);

  return {
    orders: Object.fromEntries(orderRows.map((r) => [String(r._id), r])),
    vehicles: Object.fromEntries(vehicleRows.map((r) => [String(r._id), r.vehicles])),
    push: Object.fromEntries(pushRows.map((r) => [String(r._id), r.n > 0])),
  };
}

// GET /api/admin/customers?q=search
const listCustomers = asyncHandler(async (req, res) => {
  const filter = {};
  if (req.query.q) {
    // Escaped so a stray "(" in the search box cannot throw a regex error.
    const re = new RegExp(String(req.query.q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ name: re }, { phone: re }, { email: re }, { city: re }];
  }

  const customers = await User.find(filter).sort({ createdAt: -1 }).select('-otpCode -otpExpiresAt').lean();
  const stats = await statsFor(customers.map((c) => c._id));

  const rows = customers.map((c) => {
    const o = stats.orders[String(c._id)];
    return {
      ...c,
      orders: o?.orders || 0,
      completed: o?.completed || 0,
      cancelled: o?.cancelled || 0,
      spend: o?.spend || 0,
      lastOrderAt: o?.lastOrderAt || null,
      vehicles: stats.vehicles[String(c._id)] || 0,
      appInstalled: !!stats.push[String(c._id)],
    };
  });

  // Headline numbers for the page, over the rows actually being shown.
  const booked = rows.filter((r) => r.orders > 0);
  const summary = {
    total: rows.length,
    booked: booked.length,
    repeat: rows.filter((r) => r.orders > 1).length,
    neverBooked: rows.length - booked.length,
    revenue: rows.reduce((sum, r) => sum + r.spend, 0),
    withVehicles: rows.filter((r) => r.vehicles > 0).length,
  };

  res.json({ customers: rows, summary });
});

// GET /api/admin/customers/:id
const getCustomer = asyncHandler(async (req, res) => {
  const customer = await User.findById(req.params.id).select('-otpCode -otpExpiresAt').lean();
  if (!customer) return res.status(404).json({ message: 'Customer not found' });

  const [vehicles, orders, pushCount] = await Promise.all([
    Vehicle.find({ userId: customer._id }).lean(),
    Order.find({ userId: customer._id }).sort({ createdAt: -1 }).lean(),
    PushToken.countDocuments({ userId: customer._id }),
  ]);

  const completed = orders.filter((o) => o.status === 'completed');
  const stats = {
    orders: orders.length,
    completed: completed.length,
    cancelled: orders.filter((o) => o.status === 'cancelled').length,
    spend: completed.reduce((sum, o) => sum + (o.amount || 0), 0),
    lastOrderAt: orders[0]?.createdAt || null,
    appInstalled: pushCount > 0,
  };

  res.json({ customer, vehicles, orders, stats });
});

module.exports = { listCustomers, getCustomer };
