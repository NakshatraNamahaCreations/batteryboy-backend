const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { registerUserToken, unregister } = require('../controllers/pushController');

const router = express.Router();

// Customer app. The partner app registers through /api/vendor/push/register
// instead, because it carries a vendor token, not a user one.
router.post('/register', requireAuth, registerUserToken);
router.post('/unregister', requireAuth, unregister);

module.exports = router;
