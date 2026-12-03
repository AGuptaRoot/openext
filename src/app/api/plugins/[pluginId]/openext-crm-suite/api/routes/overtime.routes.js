'use strict';

const { requireAnyPermission } = require('../middleware/permission.middleware');
const { refuseWhenHidden } = require('../middleware/module.middleware');
const OvertimeService = require('../services/overtime.service');

function fail(res, error, fallback) {
  const status = Number(error && error.status) || 500;
  if (status >= 500) console.error('[plugin:openext-crm-suite] overtime:', error);
  res.status(status).json({
    success: false,
    error: status >= 500 ? fallback : String((error && error.message) || fallback),
    code: (error && error.code) || undefined
  });
}

module.exports = function registerOvertimeRoutes(app) {
  app.get(
    '/overtime/pending',
    refuseWhenHidden('tasks'),
    requireAnyPermission('crm.tasks.read', 'crm.time.read', 'crm.time.write'),
    async (req, res) => {
      try {
        const sessionId = req.query && req.query.sessionId ? String(req.query.sessionId) : null;
        const data = await OvertimeService.getPendingForUser(req, sessionId);
        res.json({ success: true, data });
      } catch (error) {
        fail(res, error, 'Failed to load pending overtime prompt');
      }
    }
  );

  // CRM 3.76.0: manager approval after the overtime ends (project leads, managers, admins; never your own).
  app.get(
    '/overtime/reviews',
    refuseWhenHidden('tasks'),
    requireAnyPermission('crm.tasks.read', 'crm.time.read', 'crm.time.write'),
    async (req, res) => {
      try {
        const status = req.query && req.query.status ? String(req.query.status) : 'Pending';
        res.json({ success: true, data: await OvertimeService.listReviews(req, { status }) });
      } catch (error) {
        fail(res, error, 'Failed to load overtime approvals');
      }
    }
  );

  app.get(
    '/overtime/:id/review',
    refuseWhenHidden('tasks'),
    requireAnyPermission('crm.tasks.read', 'crm.time.read', 'crm.time.write'),
    async (req, res) => {
      try {
        res.json({ success: true, data: await OvertimeService.getReview(req, req.params.id) });
      } catch (error) {
        fail(res, error, 'Failed to load overtime');
      }
    }
  );

  app.post(
    '/overtime/:id/review',
    refuseWhenHidden('tasks'),
    requireAnyPermission('crm.tasks.write', 'crm.time.write'),
    async (req, res) => {
      try {
        res.json({ success: true, data: await OvertimeService.reviewOvertime(req, req.params.id, req.body || {}) });
      } catch (error) {
        fail(res, error, 'Failed to review overtime');
      }
    }
  );

  app.post(
    '/overtime/:id/respond',
    refuseWhenHidden('tasks'),
    requireAnyPermission('crm.tasks.write', 'crm.time.write'),
    async (req, res) => {
      try {
        const data = await OvertimeService.respondToOvertime(req, req.params.id, req.body || {});
        res.json({ success: true, data });
      } catch (error) {
        fail(res, error, 'Failed to process overtime response');
      }
    }
  );
};
