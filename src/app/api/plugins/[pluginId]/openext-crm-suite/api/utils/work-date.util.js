'use strict';

/**
 * CRM 3.80.0 — the work date of a timer entry in the WORKSPACE time zone (Settings → timezone, default Asia/Kolkata).
 *
 * Stored as UTC midnight of that calendar day: the same form as a manual entry (`new Date('YYYY-MM-DD')`), so date
 * filters keep matching. Before, server-local midnight was used: on a UTC server a timer started between 00:00 and
 * 05:30 India time got the previous day.
 */

const DEFAULT_TIME_ZONE = 'Asia/Kolkata';

function calendarParts(at, timeZone) {
  const format = (tz) =>
    new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  let parts;
  try {
    parts = format(timeZone || DEFAULT_TIME_ZONE);
  } catch {
    parts = format(DEFAULT_TIME_ZONE); // a bad stored time zone never blocks a timer
  }
  const get = (type) => Number((parts.find((p) => p.type === type) || {}).value || 0);
  return { year: get('year'), month: get('month'), day: get('day') };
}

/** The calendar day of `at` in `timeZone`, as UTC midnight. */
function workDateIn(timeZone, at = new Date()) {
  const { year, month, day } = calendarParts(new Date(at), timeZone);
  return new Date(Date.UTC(year, month - 1, day));
}

/** Same, reading the workspace time zone from Settings. */
async function tenantWorkDate(req, at = new Date()) {
  let timeZone = DEFAULT_TIME_ZONE;
  try {
    const settings = await require('../services/setting.service').getAll(req);
    timeZone = String((settings && (settings.timezone || settings.time_zone)) || DEFAULT_TIME_ZONE);
  } catch {
    /* default time zone */
  }
  return workDateIn(timeZone, at);
}

module.exports = { tenantWorkDate, workDateIn, DEFAULT_TIME_ZONE };
