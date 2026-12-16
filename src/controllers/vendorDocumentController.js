const Vendor = require('../models/Vendor');
const { VendorDocument, DOC_TYPES, MAX_IMAGE_BYTES } = require('../models/VendorDocument');
const { asyncHandler } = require('../utils/asyncHandler');

const TYPES = Object.keys(DOC_TYPES);

// Shape checks only. Nothing here proves a number is real — it just catches
// the obvious typo before an operator wastes a review on it.
const NUMBER_RULES = {
  aadhaar: { re: /^\d{12}$/, hint: 'Aadhaar number must be 12 digits' },
  pan: { re: /^[A-Z]{5}\d{4}[A-Z]$/, hint: 'PAN must look like ABCDE1234F' },
  driving_licence: { re: /^[A-Z0-9-]{8,20}$/, hint: 'Enter the licence number as printed' },
};

function normalizeNumber(type, raw) {
  const text = String(raw || '').replace(/\s+/g, '').toUpperCase();
  return type === 'aadhaar' ? text.replace(/\D/g, '') : text;
}

// Accepts a data URL ("data:image/jpeg;base64,...") or bare base64, and
// returns the decoded image or an error string. The content type is taken
// from the bytes themselves, not from what the client claimed.
function decodeImage(input) {
  if (!input) return { image: null };
  if (typeof input !== 'string') return { error: 'Image must be base64 text' };
  const base64 = input.includes(',') ? input.slice(input.indexOf(',') + 1) : input;
  let buf;
  try {
    buf = Buffer.from(base64, 'base64');
  } catch {
    return { error: 'Image is not valid base64' };
  }
  if (!buf.length) return { error: 'Image is empty' };
  if (buf.length > MAX_IMAGE_BYTES) {
    return { error: `Image is too large (${Math.round(buf.length / 1024)}KB). Please retake the photo.` };
  }
  // Magic bytes: JPEG starts FF D8 FF, PNG starts 89 50 4E 47.
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (!isJpeg && !isPng) return { error: 'Only JPEG or PNG photos are accepted' };
  return {
    image: { data: buf, contentType: isJpeg ? 'image/jpeg' : 'image/png', size: buf.length, uploadedAt: new Date() },
  };
}

// What the client is allowed to see: everything except the bytes.
function summarize(doc, type) {
  const spec = DOC_TYPES[type];
  const sides = spec.sides;
  const have = sides.filter((side) => !!doc?.[side]);
  return {
    type,
    label: spec.label,
    sides,
    number: doc?.number || '',
    status: doc?.status || 'missing',
    rejectionReason: doc?.rejectionReason || '',
    uploaded: have,
    missing: sides.filter((side) => !doc?.[side]),
    complete: have.length === sides.length,
    updatedAt: doc?.updatedAt || null,
  };
}

// A document counts as supplied once every side it needs has an image and a
// number has been entered.
function isSupplied(summary) {
  return summary.complete && !!summary.number;
}

async function summarizeFor(vendorId) {
  const docs = await VendorDocument.find({ vendorId }).select('-front.data -back.data').lean();
  const byType = Object.fromEntries(docs.map((d) => [d.type, d]));
  return TYPES.map((type) => summarize(byType[type], type));
}

// Recomputes the Vendor.kyc summary after any upload. Approval is never set
// here — only an admin grants that.
async function refreshKycStatus(vendorId) {
  const vendor = await Vendor.findById(vendorId);
  if (!vendor) return null;
  const summaries = await summarizeFor(vendorId);
  const supplied = summaries.filter(isSupplied).length;

  // Once an admin has approved the partner, a later re-upload puts them back
  // in the queue rather than silently keeping the old approval.
  if (supplied === 0) vendor.kyc.status = 'not_started';
  else if (supplied < TYPES.length) vendor.kyc.status = 'incomplete';
  else {
    vendor.kyc.status = 'submitted';
    vendor.kyc.submittedAt = vendor.kyc.submittedAt || new Date();
  }
  if (vendor.kyc.status !== 'approved') vendor.verified = false;
  await vendor.save();
  return { vendor, summaries, supplied, required: TYPES.length };
}

// GET /api/vendor/documents — the partner's own checklist.
const listMyDocuments = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findById(req.vendorId).select('kyc verified');
  const documents = await summarizeFor(req.vendorId);
  res.json({
    documents,
    required: TYPES.length,
    supplied: documents.filter(isSupplied).length,
    kyc: vendor?.kyc || { status: 'not_started' },
    verified: !!vendor?.verified,
  });
});

// Shared by the partner's own upload and the admin's upload-on-behalf.
// Returns { status, body } rather than touching res, so both callers can
// shape their own reply.
async function upsertDocument(vendorId, type, body) {
  if (!TYPES.includes(type)) return { status: 400, body: { message: 'Unknown document type' } };
  const spec = DOC_TYPES[type];

  const number = normalizeNumber(type, body.number);
  const rule = NUMBER_RULES[type];
  if (!number) return { status: 400, body: { message: `Enter the ${spec.label} number` } };
  if (rule && !rule.re.test(number)) return { status: 400, body: { message: rule.hint } };

  const doc = (await VendorDocument.findOne({ vendorId, type })) || new VendorDocument({ vendorId, type });

  for (const side of spec.sides) {
    if (body[side] === undefined) continue;
    const { image, error } = decodeImage(body[side]);
    if (error) return { status: 400, body: { message: `${spec.label} ${side}: ${error}` } };
    doc[side] = image;
  }

  const missing = spec.sides.filter((side) => !doc[side]);
  if (missing.length) {
    return { status: 400, body: { message: `Add a photo of the ${spec.label} ${missing.join(' and ')}` } };
  }

  doc.number = number;
  // A fresh upload always goes back into the queue, even if this document was
  // rejected or approved before.
  doc.status = 'pending';
  doc.rejectionReason = '';
  doc.reviewedAt = null;
  await doc.save();

  const refreshed = await refreshKycStatus(vendorId);
  return {
    status: 200,
    body: {
      document: summarize(doc, type),
      documents: refreshed.summaries,
      supplied: refreshed.supplied,
      required: refreshed.required,
      kyc: refreshed.vendor.kyc,
    },
  };
}

// PUT /api/vendor/documents/:type — the partner uploading their own.
// Body: { number, front?: base64, back?: base64 }
const saveMyDocument = asyncHandler(async (req, res) => {
  const { status, body } = await upsertDocument(req.vendorId, req.params.type, req.body);
  res.status(status).json(body);
});

// PUT /api/admin/onboarding/:vendorId/documents/:type — an operator entering
// a document the partner sent in by other means.
const saveVendorDocument = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findById(req.params.vendorId).select('_id');
  if (!vendor) return res.status(404).json({ message: 'Partner not found' });
  const { status, body } = await upsertDocument(req.params.vendorId, req.params.type, req.body);
  res.status(status).json(body);
});

// GET /api/vendor/documents/:type/:side — the partner reviewing their own upload.
const getMyDocumentImage = asyncHandler(async (req, res) => {
  await streamImage(res, { vendorId: req.vendorId, type: req.params.type, side: req.params.side });
});

// GET /api/admin/onboarding/:vendorId/documents/:type/:side
const getVendorDocumentImage = asyncHandler(async (req, res) => {
  await streamImage(res, { vendorId: req.params.vendorId, type: req.params.type, side: req.params.side });
});

async function streamImage(res, { vendorId, type, side }) {
  if (!TYPES.includes(type) || !DOC_TYPES[type].sides.includes(side)) {
    return res.status(404).json({ message: 'No such document side' });
  }
  const doc = await VendorDocument.findOne({ vendorId, type }).select(`${side} type`).lean();
  const image = doc?.[side];
  if (!image?.data) return res.status(404).json({ message: 'Not uploaded' });
  res.set('Content-Type', image.contentType);
  res.set('Content-Length', String(image.size));
  // Identity documents must never sit in a shared cache.
  res.set('Cache-Control', 'private, max-age=300');
  res.send(image.data.buffer ? Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength) : image.data);
}

// ---------------------------------------------------------------- admin ---

// GET /api/admin/onboarding?status=submitted&q=&sort=oldest
const listOnboarding = asyncHandler(async (req, res) => {
  const status = req.query.status || 'pending';
  const filter = {};
  if (status === 'pending') {
    // $exists catches partners who registered before this field was added —
    // they have no kyc object, but they are exactly who needs reviewing.
    filter.$and = [
      { $or: [{ 'kyc.status': { $in: ['submitted', 'incomplete', 'not_started'] } }, { 'kyc.status': { $exists: false } }] },
      { verified: { $ne: true } },
    ];
  }
  else if (status === 'awaiting_review') filter['kyc.status'] = 'submitted';
  else if (status !== 'all') filter['kyc.status'] = status;
  if (req.query.vendorType) filter.vendorType = req.query.vendorType;
  if (req.query.q) {
    const re = new RegExp(String(req.query.q).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ name: re }, { phone: re }, { email: re }, { city: re }];
  }

  const sort = req.query.sort === 'newest' ? { createdAt: -1 } : { createdAt: 1 };
  const vendors = await Vendor.find(filter).select('name phone email city vendorType verified active kyc createdAt').sort(sort).limit(200).lean();

  // One query for every queued partner's documents, then grouped in memory —
  // far cheaper than a find() per row.
  const ids = vendors.map((v) => v._id);
  const docs = await VendorDocument.find({ vendorId: { $in: ids } }).select('-front.data -back.data').lean();
  const byVendor = new Map();
  docs.forEach((d) => {
    if (!byVendor.has(String(d.vendorId))) byVendor.set(String(d.vendorId), {});
    byVendor.get(String(d.vendorId))[d.type] = d;
  });

  res.json({
    required: TYPES.length,
    vendors: vendors.map((v) => {
      const mine = byVendor.get(String(v._id)) || {};
      const summaries = TYPES.map((type) => summarize(mine[type], type));
      return { ...v, documents: summaries, supplied: summaries.filter(isSupplied).length };
    }),
  });
});

// GET /api/admin/onboarding/:vendorId
const getOnboarding = asyncHandler(async (req, res) => {
  const vendor = await Vendor.findById(req.params.vendorId).select('-otpCode -otpExpiresAt').lean();
  if (!vendor) return res.status(404).json({ message: 'Partner not found' });
  const documents = await summarizeFor(req.params.vendorId);
  res.json({ vendor, documents, required: TYPES.length, supplied: documents.filter(isSupplied).length });
});

// PATCH /api/admin/onboarding/:vendorId  { action: 'approve' | 'reject', reason }
const reviewOnboarding = asyncHandler(async (req, res) => {
  const { action, reason } = req.body;
  const vendor = await Vendor.findById(req.params.vendorId);
  if (!vendor) return res.status(404).json({ message: 'Partner not found' });

  const documents = await summarizeFor(req.params.vendorId);
  const supplied = documents.filter(isSupplied).length;

  if (action === 'approve') {
    if (supplied < TYPES.length) {
      return res.status(400).json({ message: `Cannot approve — ${TYPES.length - supplied} of ${TYPES.length} documents are still missing.` });
    }
    vendor.kyc.status = 'approved';
    vendor.kyc.reviewedAt = new Date();
    vendor.kyc.rejectionReason = '';
    vendor.verified = true;
    await VendorDocument.updateMany({ vendorId: vendor._id }, { status: 'approved', rejectionReason: '', reviewedAt: new Date() });
  } else if (action === 'reject') {
    const text = String(reason || '').trim();
    if (!text) return res.status(400).json({ message: 'Give a reason — the partner sees it in their app.' });
    vendor.kyc.status = 'rejected';
    vendor.kyc.reviewedAt = new Date();
    vendor.kyc.rejectionReason = text.slice(0, 300);
    vendor.verified = false;
    await VendorDocument.updateMany({ vendorId: vendor._id }, { status: 'rejected', rejectionReason: text.slice(0, 300), reviewedAt: new Date() });
  } else {
    return res.status(400).json({ message: "action must be 'approve' or 'reject'" });
  }

  await vendor.save();

  // Tell the partner's handset either way — this is the message they are
  // waiting on, and it decides whether they can earn.
  try {
    const { sendTo, CHANNEL } = require('../services/push');
    await sendTo({
      vendorId: vendor._id,
      title: action === 'approve' ? 'You are verified' : 'Documents need another look',
      body:
        action === 'approve'
          ? 'Your documents passed review. You can go online and start taking jobs.'
          : vendor.kyc.rejectionReason,
      data: { type: 'kyc_review', status: vendor.kyc.status },
      channelId: CHANNEL.orders,
    });
  } catch (err) {
    console.error('[onboarding] review push failed:', err.message);
  }

  res.json({ vendor: vendor.toObject(), documents: await summarizeFor(vendor._id) });
});

module.exports = {
  listMyDocuments,
  saveMyDocument,
  getMyDocumentImage,
  getVendorDocumentImage,
  saveVendorDocument,
  listOnboarding,
  getOnboarding,
  reviewOnboarding,
};
