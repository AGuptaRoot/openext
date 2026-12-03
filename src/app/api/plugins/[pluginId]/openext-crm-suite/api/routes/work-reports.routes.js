'use strict';

const workReportController = require('../controllers/work-report.controller.js');
const { requirePermission } = require('../middleware/permission.middleware');

/**
 * Employee work reports (Tasks → Reports), for CRM managers and project managers;
 * the service checks the role and the project scope.
 * Mounted at /api/plugins/openext-crm-suite/work-reports
 */
module.exports = function registerWorkReportRoutes(app) {
  app.get('/work-reports/employees', requirePermission('crm.time.read'), workReportController.listEmployees);
  // CRM 3.82.0: the team now against their shifts (managers only; checked in the service).
  app.get('/work-reports/team-today', requirePermission('crm.time.read'), workReportController.teamToday);
  app.get(
    '/work-reports/employees/:userId/export',
    requirePermission('crm.time.read'),
    workReportController.exportEmployeeReport
  );
  app.get('/work-reports/employees/:userId', requirePermission('crm.time.read'), workReportController.getEmployeeReport);
};
