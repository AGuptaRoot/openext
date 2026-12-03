'use strict';

const { requireAnyPermission } = require('../middleware/permission.middleware');
const { refuseWhenHidden } = require('../middleware/module.middleware');
const ShiftService = require('../services/shift.service');

/**
 * CRM 3.82.0 — Shifts (Project Delivery). Mounted at /api/plugins/openext-crm-suite/shifts.
 *   GET    /shifts                 role defaults + employees with their effective shift (admins, CRM / Project Managers)
 *   GET    /shifts/me              my own effective shift (any staff member)
 *   PUT    /shifts/roles/:role     set a role's default shift      (admins, CRM Managers)
 *   DELETE /shifts/roles/:role     remove a role's default shift
 *   PUT    /shifts/users/:userId   set one employee's own shift    (admins, CRM Managers)
 *   DELETE /shifts/users/:userId   remove it (the role default applies again)
 */
function fail(res, error, fallback) {
  const status = Number(error && error.status) || 500;
  if (status >= 500) console.error('[plugin:openext-crm-suite] shifts:', error);
  res.status(status).json({
    success: false,
    error: status >= 500 ? fallback : String((error && error.message) || fallback),
    code: (error && error.code) || undefined
  });
}

const READ = requireAnyPermission('crm.tasks.read', 'crm.time.read', 'crm.time.write');

module.exports = function registerShiftRoutes(app) {
  const route = (method, path, handler, fallback) => {
    app[method](path, refuseWhenHidden('shifts'), READ, async (req, res) => {
      try {
        res.json({ success: true, data: await handler(req) });
      } catch (error) {
        fail(res, error, fallback);
      }
    });
  };
  route('get', '/shifts/me', (req) => ShiftService.myShift(req), 'Failed to load your shift');
  route('get', '/shifts', (req) => ShiftService.overview(req), 'Failed to load shifts');
  route('put', '/shifts/roles/:role', (req) => ShiftService.saveRoleShift(req, req.params.role, req.body || {}), 'Failed to save the shift');
  route('delete', '/shifts/roles/:role', (req) => ShiftService.removeRoleShift(req, req.params.role), 'Failed to remove the shift');
  route('put', '/shifts/users/:userId', (req) => ShiftService.saveUserShift(req, req.params.userId, req.body || {}), 'Failed to save the shift');
  route('delete', '/shifts/users/:userId', (req) => ShiftService.removeUserShift(req, req.params.userId), 'Failed to remove the shift');
};
