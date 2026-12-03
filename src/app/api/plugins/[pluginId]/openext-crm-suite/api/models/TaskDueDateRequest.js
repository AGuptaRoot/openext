'use strict';

const { Schema } = require('mongoose');

const TaskDueDateRequestSchema = new Schema(
  {
    tenantId: { type: String, required: true, trim: true, index: true },
    taskId: { type: String, required: true, trim: true, index: true },
    projectId: { type: String, required: true, trim: true, index: true },
    requestedBy: { type: String, required: true, trim: true, index: true },
    requestedByName: { type: String, trim: true, default: '' },
    oldDueDate: { type: Date, default: null },
    requestedDueDate: { type: Date, required: true },
    reason: { type: String, required: true, trim: true, maxlength: 2000 },
    status: {
      type: String,
      enum: ['Pending', 'Approved', 'Rejected'],
      default: 'Pending',
      index: true
    },
    reviewedBy: { type: String, default: null },
    reviewedByName: { type: String, trim: true, default: '' },
    reviewedAt: { type: Date, default: null },
    decisionNote: { type: String, trim: true, maxlength: 1000, default: '' },
    contextSnapshot: {
      type: Schema.Types.Mixed,
      default: null
    },
    isDeleted: { type: Boolean, default: false }
  },
  {
    collection: 'plugin_openext_crm_suite_task_due_date_requests',
    timestamps: true
  }
);

TaskDueDateRequestSchema.index(
  { tenantId: 1, taskId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'Pending', isDeleted: false },
    name: 'task_due_date_one_pending_per_task'
  }
);
TaskDueDateRequestSchema.index({ tenantId: 1, taskId: 1, createdAt: -1 }, { name: 'task_due_date_history' });

module.exports = {
  name: 'TaskDueDateRequest',
  schema: TaskDueDateRequestSchema
};
