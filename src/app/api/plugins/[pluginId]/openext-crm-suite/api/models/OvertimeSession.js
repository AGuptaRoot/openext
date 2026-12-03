'use strict';

const { Schema } = require('mongoose');

const OvertimeSessionSchema = new Schema(
  {
    tenantId: { type: String, required: true, trim: true, index: true },
    userId: { type: String, required: true, trim: true, index: true },
    projectId: { type: String, required: true, trim: true, index: true },
    shiftDateKey: { type: String, required: true, trim: true },
    shiftStart: { type: String, default: '' },
    shiftEnd: { type: String, default: '' },
    shiftEndAt: { type: Date, required: true },
    status: {
      type: String,
      enum: ['Pending', 'Approved', 'Declined', 'Expired', 'Completed'],
      default: 'Pending',
      index: true
    },
    notifiedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true, index: true },
    respondedAt: { type: Date, default: null },
    taskId: { type: String, default: null },
    workDescription: { type: String, trim: true, maxlength: 2000, default: '' },
    expectedDurationMinutes: { type: Number, default: null, min: 1, max: 1440 },
    overtimeStartTime: { type: Date, default: null },
    overtimeEndTime: { type: Date, default: null },
    actualDurationMinutes: { type: Number, default: 0, min: 0 },
    regularTimeLogId: { type: String, default: null },
    overtimeTimeLogId: { type: String, default: null },
    autoStoppedAt: { type: Date, default: null },
    // CRM 3.79.0: "expected overtime is over" reminder sent (once).
    reminderSentAt: { type: Date, default: null },
    // CRM 3.76.0: manager approval AFTER the overtime ends. Only 'Approved' minutes count as overtime.
    approvalStatus: { type: String, enum: ['Pending', 'Approved', 'Rejected'], default: null, index: true },
    reviewedBy: { type: String, default: null },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, trim: true, maxlength: 1000, default: '' },
    isDeleted: { type: Boolean, default: false }
  },
  {
    collection: 'plugin_openext_crm_suite_overtime_sessions',
    timestamps: true
  }
);

OvertimeSessionSchema.index(
  { tenantId: 1, userId: 1, projectId: 1, shiftDateKey: 1 },
  { unique: true, name: 'overtime_unique_member_shift' }
);
OvertimeSessionSchema.index({ tenantId: 1, status: 1, expiresAt: 1 }, { name: 'overtime_pending_expiry' });
OvertimeSessionSchema.index({ tenantId: 1, approvalStatus: 1, projectId: 1 }, { name: 'overtime_review_queue' });

module.exports = {
  name: 'OvertimeSession',
  schema: OvertimeSessionSchema
};
