'use strict';

const mongoose = require('mongoose');
const { Schema } = mongoose;

/**
 * CRM 3.82.0 — work shifts (Project Delivery → Shifts).
 *
 * scope 'role': the default shift of a CRM role (TenantMembership.role, e.g. crm-employee).
 * scope 'user': one employee's own shift (overrides the role default).
 * Employees and roles are only referenced (userId / role): no copies of people or roles are stored.
 *
 * Times are "HH:mm" in the workspace time zone. The end may be before the start (a night shift ending the next day).
 * Weekly off days = the days that are not in workingDays (0 = Sunday … 6 = Saturday).
 */
const ShiftScheduleSchema = new Schema(
  {
    tenantId: { type: String, required: true, trim: true, index: true },
    scope: { type: String, required: true, enum: ['role', 'user'] },
    role: { type: String, trim: true, default: '' },
    userId: { type: String, trim: true, default: '' },
    shiftStart: { type: String, required: true, trim: true },
    shiftEnd: { type: String, required: true, trim: true },
    breakStart: { type: String, trim: true, default: '' },
    breakEnd: { type: String, trim: true, default: '' },
    workingDays: { type: [Number], default: [1, 2, 3, 4, 5, 6] },
    createdBy: { type: String, default: 'system' },
    updatedBy: { type: String, default: 'system' }
  },
  {
    collection: 'plugin_openext_crm_suite_shift_schedules',
    timestamps: true
  }
);

ShiftScheduleSchema.index(
  { tenantId: 1, scope: 1, role: 1, userId: 1 },
  { unique: true, name: 'shift_schedule_unique_target' }
);

module.exports = {
  name: 'ShiftSchedule',
  schema: ShiftScheduleSchema
};
