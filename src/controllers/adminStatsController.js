const User = require('../models/User');
const Vendor = require('../models/Vendor');
const Order = require('../models/Order');
const Service = require('../models/Service');
const { asyncHandler } = require('../utils/asyncHandler');

// The business runs on Indian time. The server (Render) runs on UTC, so
// "today" must be pinned to the IST calendar day — otherwise every booking
// between midnight and 5:30 a.m. IST was counted against yesterday.
const TZ = 'Asia/Kolkata';
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// The real UTC instant at which an IST calendar day began, `daysAgo` days back.
function istStartOfDay(daysAgo = 0) {
  const shifted = new Date(Date.now() + IST_OFFSET_MS);
  shifted.setUTCHours(0, 0, 0, 0);
  shifted.setUTCDate(shifted.getUTCDate() - daysAgo);
  return new Date(shifted.getTime() - IST_OFFSET_MS);
}

// 'YYYY-MM-DD' for an IST day, so the keys line up with what Mongo's
// $dateToString produces for the same timezone.
function istDayKey(daysAgo = 0) {
  return new Date(istStartOfDay(daysAgo).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

const ACTIVE_STATUSES = ['searching', 'pending', 'assigned', 'on_way', 'arrived', 'in_progress'];

// Revenue is only counted once a job is actually finished, and dated by
// completedAt when the partner app recorded it (older rows have none, so
// updatedAt stands in).
const COMPLETED_AT = { $ifNull: ['$completedAt', '$updatedAt'] };

// GET /api/admin/stats?days=7|30|90
const getStats = asyncHandler(async (req, res) => {
  const days = [7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const today = istStartOfDay(0);
  const trendFrom = istStartOfDay(days - 1);

  const [
    totalCustomers,
    totalVendors,
    onlineVendors,
    activePartners,
    verifiedVendors,
    pendingPartnersCount,
    activeBookings,
    bookingsToday,
    newCustomersToday,
    completedToday,
    cancelledToday,
    totalServices,
    revenueAgg,
    refundAgg,
    lifetimeAgg,
    byStatus,
    revenueTrendAgg,
    bookingTrendAgg,
    pendingPartners,
    recentBookings,
    topPartners,
    byService,
  ] = await Promise.all([
    User.countDocuments(),
    Vendor.countDocuments(),
    Vendor.countDocuments({ online: true, active: true }),
    Vendor.countDocuments({ active: true }),
    Vendor.countDocuments({ verified: true }),
    Vendor.countDocuments({ verified: false }),
    Order.countDocuments({ status: { $in: ACTIVE_STATUSES } }),
    Order.countDocuments({ createdAt: { $gte: today } }),
    User.countDocuments({ createdAt: { $gte: today } }),
    Order.countDocuments({ status: 'completed', updatedAt: { $gte: today } }),
    Order.countDocuments({ status: 'cancelled', updatedAt: { $gte: today } }),
    Service.countDocuments({ active: true }),
    Order.aggregate([
      { $match: { status: 'completed', updatedAt: { $gte: today } } },
      { $group: { _id: null, total: { $sum: '$amount' } } },
    ]),
    // Money the admin still owes customers back — the closest thing this
    // business has to the reference panel's "pending payouts".
    Order.aggregate([
      { $match: { 'refund.status': 'pending' } },
      { $group: { _id: null, total: { $sum: '$refund.amount' }, count: { $sum: 1 } } },
    ]),
    Order.aggregate([
      { $match: { status: 'completed' } },
      { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
    ]),
    Order.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    Order.aggregate([
      { $match: { status: 'completed' } },
      { $addFields: { _at: COMPLETED_AT } },
      { $match: { _at: { $gte: trendFrom } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$_at', timezone: TZ } },
          revenue: { $sum: '$amount' },
          completed: { $sum: 1 },
        },
      },
    ]),
    Order.aggregate([
      { $match: { createdAt: { $gte: trendFrom } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: TZ } },
          bookings: { $sum: 1 },
          cancelled: { $sum: { $cond: [{ $eq: ['$status', 'cancelled'] }, 1, 0] } },
        },
      },
    ]),
    // The onboarding queue: partners who signed up in the app and are
    // waiting for someone to check their papers.
    Vendor.find({ verified: false })
      .select('name phone city vendorType createdAt')
      .sort({ createdAt: -1 })
      .limit(6)
      .lean(),
    Order.find()
      .select('invoiceNo serviceLabel vehicleLabel addressLabel status amount date slot createdAt')
      .populate('userId', 'name phone')
      .populate('vendorId', 'name phone')
      .sort({ createdAt: -1 })
      .limit(8)
      .lean(),
    Vendor.find({ completedJobs: { $gt: 0 } })
      .select('name city rating completedJobs online')
      .sort({ completedJobs: -1 })
      .limit(5)
      .lean(),
    Order.aggregate([
      { $match: { status: 'completed' } },
      { $group: { _id: '$serviceLabel', count: { $sum: 1 }, revenue: { $sum: '$amount' } } },
      { $sort: { count: -1 } },
      { $limit: 6 },
    ]),
  ]);

  // Fill every day in the window, so a quiet day draws a point at zero
  // instead of the chart silently closing the gap.
  const revenueByDay = Object.fromEntries(revenueTrendAgg.map((r) => [r._id, r]));
  const bookingsByDay = Object.fromEntries(bookingTrendAgg.map((r) => [r._id, r]));
  const revenueTrend = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const key = istDayKey(i);
    revenueTrend.push({
      date: key,
      revenue: revenueByDay[key]?.revenue ?? 0,
      completed: revenueByDay[key]?.completed ?? 0,
      bookings: bookingsByDay[key]?.bookings ?? 0,
      cancelled: bookingsByDay[key]?.cancelled ?? 0,
    });
  }

  const windowRevenue = revenueTrend.reduce((sum, d) => sum + d.revenue, 0);
  const windowCompleted = revenueTrend.reduce((sum, d) => sum + d.completed, 0);
  const windowBookings = revenueTrend.reduce((sum, d) => sum + d.bookings, 0);
  const windowCancelled = revenueTrend.reduce((sum, d) => sum + d.cancelled, 0);

  res.json({
    days,
    // Kept exactly as before so nothing else that reads /admin/stats breaks.
    totalCustomers,
    totalVendors,
    onlineVendors,
    verifiedVendors,
    activeBookings,
    completedToday,
    cancelledToday,
    revenueToday: revenueAgg[0]?.total ?? 0,
    totalServices,
    bookingsByStatus: byStatus.reduce((acc, r) => ({ ...acc, [r._id]: r.count }), {}),

    // New, for the detailed dashboard.
    activePartners,
    pendingPartnersCount,
    bookingsToday,
    newCustomersToday,
    pendingRefunds: refundAgg[0]?.total ?? 0,
    pendingRefundCount: refundAgg[0]?.count ?? 0,
    lifetimeRevenue: lifetimeAgg[0]?.total ?? 0,
    lifetimeCompleted: lifetimeAgg[0]?.count ?? 0,
    windowRevenue,
    windowCompleted,
    windowBookings,
    windowCancelled,
    // Average job value over the window — 0 when nothing completed, rather
    // than NaN from dividing by zero.
    windowAvgTicket: windowCompleted ? Math.round(windowRevenue / windowCompleted) : 0,
    revenueTrend,
    pendingPartners,
    recentBookings,
    topPartners,
    serviceMix: byService.map((s) => ({ label: s._id || 'Unknown', count: s.count, revenue: s.revenue })),
  });
});

module.exports = { getStats };
