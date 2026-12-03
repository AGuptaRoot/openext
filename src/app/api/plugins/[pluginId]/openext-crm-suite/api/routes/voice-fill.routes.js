'use strict';

/**
 * CRM 3.75.0 — AI voice form fill (services/voice-fill.service.js). Nothing is saved here.
 *
 * GET  /voice-fill/status                                         { enabled, provider, reason? }
 * POST /voice-fill/extract { form: 'lead', utterance, language?,  { updates, message, speech, missing, filled }
 *                            fields, currentValues? }
 *
 * Errors: 400 INVALID_INPUT, 409 VOICE_AI_NOT_CONFIGURED (no Groq key for this workspace), 429 VOICE_AI_RATE_LIMIT,
 * 502 VOICE_AI_FAILED.
 */

const { requirePermission } = require('../middleware/permission.middleware');
const VoiceFillService = require('../services/voice-fill.service');

function fail(res, error, fallback) {
  const status = Number(error && error.status) || 500;
  if (status >= 500 && status !== 502) console.error('[plugin:openext-crm-suite] voice fill:', error && error.message);
  res.status(status).json({
    success: false,
    error: status >= 500 && status !== 502 ? fallback : String((error && error.message) || fallback),
    code: (error && error.code) || undefined
  });
}

module.exports = function registerVoiceFillRoutes(app) {
  app.get('/voice-fill/status', requirePermission('crm.leads.write'), async (req, res) => {
    try {
      res.json({ success: true, data: await VoiceFillService.status(req) });
    } catch (error) {
      fail(res, error, 'Failed to read the voice fill status');
    }
  });

  app.post('/voice-fill/extract', requirePermission('crm.leads.write'), async (req, res) => {
    try {
      res.json({ success: true, data: await VoiceFillService.extract(req, req.body || {}) });
    } catch (error) {
      fail(res, error, 'Failed to fill the form by voice');
    }
  });
};
