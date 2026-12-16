const express = require('express');
const { broadcast, getBroadcastContext } = require('../controllers/adminBroadcastController');
const {
  listOnboarding,
  getOnboarding,
  reviewOnboarding,
  getVendorDocumentImage,
  saveVendorDocument,
} = require('../controllers/vendorDocumentController');
const { requireAdmin } = require('../middleware/adminAuth');

const { login, me } = require('../controllers/adminAuthController');
const { listCategories, createCategory, updateCategory, deleteCategory } = require('../controllers/categoryController');
const { listServices, getService, createService, updateService, deleteService } = require('../controllers/serviceController');
const { listVendors, createVendor, updateVendor, deleteVendor } = require('../controllers/adminVendorController');
const { listCustomers, getCustomer } = require('../controllers/adminCustomerController');
const { listBookings, getBooking, createBooking, updateBooking, nearbyVendorsForBooking, markRefundProcessed } = require('../controllers/adminOrderController');
const { getStats } = require('../controllers/adminStatsController');
const {
  listPartnerBusinesses,
  createPartnerBusiness,
  updatePartnerBusiness,
  deletePartnerBusiness,
} = require('../controllers/partnerBusinessController');
const { adminListBatteries, createBattery, updateBattery, deleteBattery } = require('../controllers/batteryController');
const { getTowingOverview, updateTowingRates } = require('../controllers/adminTowingController');
const {
  listSosIssues,
  createSosIssue,
  updateSosIssue,
  deleteSosIssue,
  listSosFixes,
  createSosFix,
  updateSosFix,
  deleteSosFix,
} = require('../controllers/sosController');
const {
  listVehicleCategories,
  createVehicleCategory,
  updateVehicleCategory,
  deleteVehicleCategory,
} = require('../controllers/vehicleCategoryController');
const {
  listVehicleBrands,
  createVehicleBrand,
  updateVehicleBrand,
  deleteVehicleBrand,
} = require('../controllers/vehicleBrandController');

const router = express.Router();

// Auth — login is the only unauthenticated admin route.
router.post('/auth/login', login);
router.get('/auth/me', requireAdmin, me);

router.use(requireAdmin);

router.get('/stats', getStats);

router.get('/categories', listCategories);
router.post('/categories', createCategory);
router.patch('/categories/:id', updateCategory);
router.delete('/categories/:id', deleteCategory);

router.get('/services', listServices);
router.get('/services/:id', getService);
router.post('/services', createService);
router.patch('/services/:id', updateService);
router.delete('/services/:id', deleteService);

router.get('/vendors', listVendors);
router.post('/vendors', createVendor);
router.patch('/vendors/:id', updateVendor);
router.delete('/vendors/:id', deleteVendor);

router.get('/customers', listCustomers);
router.get('/customers/:id', getCustomer);

router.get('/bookings', listBookings);
router.post('/bookings', createBooking);
router.get('/bookings/:id', getBooking);
router.get('/bookings/:id/nearby-vendors', nearbyVendorsForBooking);
router.patch('/bookings/:id', updateBooking);
router.patch('/bookings/:id/refund', markRefundProcessed);

router.get('/vehicle-categories', listVehicleCategories);
router.post('/vehicle-categories', createVehicleCategory);
router.patch('/vehicle-categories/:id', updateVehicleCategory);
router.delete('/vehicle-categories/:id', deleteVehicleCategory);

router.get('/vehicle-brands', listVehicleBrands);
router.post('/vehicle-brands', createVehicleBrand);
router.patch('/vehicle-brands/:id', updateVehicleBrand);
router.delete('/vehicle-brands/:id', deleteVehicleBrand);

router.get('/partner-businesses', listPartnerBusinesses);
router.post('/partner-businesses', createPartnerBusiness);
router.patch('/partner-businesses/:id', updatePartnerBusiness);
router.delete('/partner-businesses/:id', deletePartnerBusiness);

router.get('/batteries', adminListBatteries);
router.post('/batteries', createBattery);
router.patch('/batteries/:id', updateBattery);
router.delete('/batteries/:id', deleteBattery);

router.get('/towing', getTowingOverview);
router.put('/towing/rates', updateTowingRates);

router.get('/sos-issues', listSosIssues);
router.post('/sos-issues', createSosIssue);
router.patch('/sos-issues/:id', updateSosIssue);
router.delete('/sos-issues/:id', deleteSosIssue);

router.get('/sos-fixes', listSosFixes);
router.post('/sos-fixes', createSosFix);
router.patch('/sos-fixes/:id', updateSosFix);
router.delete('/sos-fixes/:id', deleteSosFix);

// Partner onboarding review — the KYC queue.
router.get('/onboarding', listOnboarding);
router.get('/onboarding/:vendorId', getOnboarding);
router.get('/onboarding/:vendorId/documents/:type/:side', getVendorDocumentImage);
// Uploading on a partner's behalf carries a base64 photo, so it needs the
// larger body parser the default one in app.js cannot give it.
router.put('/onboarding/:vendorId/documents/:type', express.json({ limit: '12mb' }), saveVendorDocument);
router.patch('/onboarding/:vendorId', reviewOnboarding);

router.get('/broadcast', getBroadcastContext);
router.post('/broadcast', broadcast);

module.exports = router;
