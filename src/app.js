const express = require('express');
const cors = require('cors');
const { notFound, errorHandler } = require('./middleware/errorHandler');

const authRoutes = require('./routes/authRoutes');
const userRoutes = require('./routes/userRoutes');
const vehicleRoutes = require('./routes/vehicleRoutes');
const addressRoutes = require('./routes/addressRoutes');
const batteryRoutes = require('./routes/batteryRoutes');
const orderRoutes = require('./routes/orderRoutes');
const warrantyRoutes = require('./routes/warrantyRoutes');
const couponRoutes = require('./routes/couponRoutes');
const notificationRoutes = require('./routes/notificationRoutes');
const categoryRoutes = require('./routes/categoryRoutes');
const serviceRoutes = require('./routes/serviceRoutes');
const vehicleCategoryRoutes = require('./routes/vehicleCategoryRoutes');
const vehicleBrandRoutes = require('./routes/vehicleBrandRoutes');
const adminRoutes = require('./routes/adminRoutes');
const vendorRoutes = require('./routes/vendorRoutes');
const partnerBusinessRoutes = require('./routes/partnerBusinessRoutes');
const sosRoutes = require('./routes/sosRoutes');
const pushRoutes = require('./routes/pushRoutes');

const app = express();

app.use(cors({ origin: process.env.CORS_ORIGIN === '*' ? true : process.env.CORS_ORIGIN?.split(',') }));
// The KYC document routes carry a base64 photo and mount their own parser
// with a larger ceiling (see routes/vendorRoutes.js). This default parser
// must not touch them, or it rejects the body with 413 before they run —
// and raising the limit for every endpoint in the app is a needless target.
const jsonParser = express.json();
app.use((req, res, next) => {
  if (/^\/api\/vendor\/documents\//.test(req.path)) return next();
  if (/^\/api\/admin\/onboarding\/[^/]+\/documents\//.test(req.path)) return next();
  return jsonParser(req, res, next);
});

app.get('/health', (req, res) => res.json({ ok: true }));

app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/vehicles', vehicleRoutes);
app.use('/api/addresses', addressRoutes);
app.use('/api/batteries', batteryRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/warranties', warrantyRoutes);
app.use('/api/coupons', couponRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/services', serviceRoutes);
app.use('/api/vehicle-categories', vehicleCategoryRoutes);
app.use('/api/vehicle-brands', vehicleBrandRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/vendor', vendorRoutes);
app.use('/api/partner-businesses', partnerBusinessRoutes);
app.use('/api/sos', sosRoutes);
app.use('/api/push', pushRoutes);

app.use(notFound);
app.use(errorHandler);

module.exports = app;
