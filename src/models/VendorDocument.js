const mongoose = require('mongoose');

// One KYC document per (vendor, type). The image bytes live here rather than
// on the Vendor so that listing partners never drags megabytes of photos
// through the dispatch and admin queries.
//
// Why Mongo and not S3: this deployment has no object-store credentials, and
// Render's filesystem is wiped on every deploy, so a file on disk would not
// survive. The partner app compresses each photo to a few hundred KB before
// upload, and the server refuses anything over MAX_IMAGE_BYTES, so a document
// stays far below Mongo's 16 MB per-document ceiling.
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

const imageSchema = new mongoose.Schema(
  {
    data: { type: Buffer, required: true },
    contentType: { type: String, enum: ['image/jpeg', 'image/png'], required: true },
    size: { type: Number, required: true },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

// The three documents Battery Boy checks before a partner may take jobs.
// 'back' is only meaningful for the two that are printed on both sides.
const DOC_TYPES = {
  aadhaar: { label: 'Aadhaar', sides: ['front', 'back'] },
  pan: { label: 'PAN', sides: ['front'] },
  driving_licence: { label: 'Driving licence', sides: ['front', 'back'] },
};

const vendorDocumentSchema = new mongoose.Schema(
  {
    vendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vendor', required: true, index: true },
    type: { type: String, enum: Object.keys(DOC_TYPES), required: true },
    // Printed on the card. Kept as typed, minus spaces — Aadhaar and PAN are
    // checked for shape only, because this app cannot verify them for real.
    number: { type: String, default: '', trim: true },
    front: { type: imageSchema, default: null },
    back: { type: imageSchema, default: null },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    rejectionReason: { type: String, default: '' },
    reviewedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// A partner has at most one row per document type; re-uploading replaces it.
vendorDocumentSchema.index({ vendorId: 1, type: 1 }, { unique: true });

const VendorDocument = mongoose.model('VendorDocument', vendorDocumentSchema);

module.exports = { VendorDocument, DOC_TYPES, MAX_IMAGE_BYTES };
