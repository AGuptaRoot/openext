'use strict';

/**
 * CRM 3.82.0 — shift work report: what happened from the start to the end of each shift, from timer entries only
 * (no attendance records). Pure functions; times are wall-clock minutes in the WORKSPACE time zone.
 *
 * Each day is a zone around its shift (half of the free time before and after), so a night shift (22:00–06:00)
 * stays one day and no minute is counted on two days. A day with no shift (weekly off) is the calendar day, minus
 * the zones of the working days next to it.
 *
 *   insideMinutes      timer minutes inside the shift, the break left out
 *   breakWorkedMinutes timer minutes during the break
 *   outsideMinutes     timer minutes in the day's zone but outside the shift (early start, late stay, overtime)
 *   gapMinutes         shift minutes so far (break left out) with no timer running
 *   lateMinutes        first timer later than start + grace
 *   earlyMinutes       last timer stopped before end − grace (only once the shift is over)
 *   manualMinutes      manual entries (no times): worked, never late / early
 */

const DAY_MIN = 1440;

function wallMinutes(at, timeZone) {
  return require('../services/shift-alerts.service')._internal.wallMinutes(new Date(at), timeZone);
}

const label = (wall) => {
  const v = ((Math.round(wall) % DAY_MIN) + DAY_MIN) % DAY_MIN;
  return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
};

function overlap(intervals, from, to) {
  if (!(to > from)) return 0;
  let total = 0;
  for (const [a, b] of intervals) total += Math.max(0, Math.min(b, to) - Math.max(a, from));
  return total;
}

/** Sorted, merged [from, to] intervals (two timers at once are counted once). */
function merge(intervals) {
  const sorted = intervals.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

const dayStartOf = (dateKey) => Date.UTC(Number(dateKey.slice(0, 4)), Number(dateKey.slice(5, 7)) - 1, Number(dateKey.slice(8, 10))) / 60000;

/** The shift window of a calendar day, or null (no shift / weekly off). */
function windowOf(shift, dayStart) {
  if (!shift) return null;
  const weekday = new Date(dayStart * 60000).getUTCDay();
  if (!shift.workingDays.includes(weekday)) return null;
  const [h, m] = shift.shiftStart.split(':').map(Number);
  const s = dayStart + h * 60 + m;
  const e = s + shift.spanMinutes;
  const brk = shift.breakOffset ? [s + shift.breakOffset.from, s + shift.breakOffset.to] : null;
  const pad = (DAY_MIN - shift.spanMinutes) / 2;
  return { s, e, brk, zone: [s - pad, e + pad] };
}

function zoneOf(shift, dayStart) {
  const w = windowOf(shift, dayStart);
  if (w) return w.zone;
  let from = dayStart;
  let to = dayStart + DAY_MIN;
  const prev = windowOf(shift, dayStart - DAY_MIN);
  const next = windowOf(shift, dayStart + DAY_MIN);
  if (prev) from = Math.max(from, prev.zone[1]);
  if (next) to = Math.min(to, next.zone[0]);
  return [from, Math.max(from, to)];
}

/**
 * @param {object} p
 * @param {object|null} p.shift      effective shift (shift.service describe())
 * @param {object[]} p.logs          time logs { checkInTime, checkOutTime, status, hours, workDate, entryType }
 * @param {string[]} p.days          'YYYY-MM-DD' list
 * @param {string} p.timeZone        workspace time zone
 * @param {number} p.graceMinutes
 * @param {Date} [p.now]
 */
function computeShiftDays({ shift, logs, days, timeZone, graceMinutes = 10, now = new Date() }) {
  const nowWall = wallMinutes(now, timeZone);
  const intervals = [];
  const manualByDay = new Map();
  for (const log of logs || []) {
    if (log.checkInTime) {
      const a = wallMinutes(log.checkInTime, timeZone);
      const end = log.checkOutTime ? log.checkOutTime : log.status === 'Running' ? now : null;
      if (end === null || Number.isNaN(a)) continue;
      const b = wallMinutes(end, timeZone);
      if (b > a) intervals.push([a, b, log.status === 'Running']);
    } else {
      const d = new Date(log.workDate);
      if (Number.isNaN(d.getTime())) continue;
      const key = d.toISOString().slice(0, 10);
      manualByDay.set(key, (manualByDay.get(key) || 0) + Math.round((Number(log.hours) || 0) * 60));
    }
  }
  const merged = merge(intervals.map(([a, b]) => [a, b]));
  const grace = Math.max(0, Number(graceMinutes) || 0);

  const rows = days.map((date) => {
    const dayStart = dayStartOf(date);
    const w = windowOf(shift, dayStart);
    const zone = zoneOf(shift, dayStart);
    const manualMinutes = manualByDay.get(date) || 0;
    const inZone = intervals.filter(([a, b]) => b > zone[0] && a < zone[1]);
    const workedZone = overlap(merged, zone[0], zone[1]);
    const first = inZone.length ? Math.max(zone[0], Math.min(...inZone.map((i) => i[0]))) : null;
    const lastRaw = inZone.length ? Math.max(...inZone.map((i) => i[1])) : null;
    const running = inZone.some((i) => i[2]);
    const last = lastRaw === null ? null : Math.min(zone[1], lastRaw);
    const base = {
      date,
      weekday: new Date(dayStart * 60000).getUTCDay(),
      workingDay: Boolean(w),
      firstStart: first === null ? '' : label(first),
      lastStop: running || last === null ? '' : label(last),
      running,
      manualMinutes,
      workedMinutes: workedZone + manualMinutes
    };
    if (!w) {
      return {
        ...base,
        status: shift ? 'Weekly off' : 'No shift',
        plannedMinutes: 0,
        insideMinutes: 0,
        breakWorkedMinutes: 0,
        outsideMinutes: workedZone,
        gapMinutes: 0,
        lateMinutes: 0,
        earlyMinutes: 0,
        segments: []
      };
    }
    const breakMinutes = w.brk ? w.brk[1] - w.brk[0] : 0;
    const plannedMinutes = w.e - w.s - breakMinutes;
    const inWindow = overlap(merged, w.s, w.e);
    const breakWorkedMinutes = w.brk ? overlap(merged, w.brk[0], w.brk[1]) : 0;
    const insideMinutes = inWindow - breakWorkedMinutes;
    const elapsedTo = Math.min(Math.max(nowWall, w.s), w.e);
    const elapsedBreak = w.brk ? Math.max(0, Math.min(elapsedTo, w.brk[1]) - w.brk[0]) : 0;
    const elapsedPlanned = Math.max(0, elapsedTo - w.s - Math.max(0, elapsedBreak));
    const gapMinutes = Math.max(0, elapsedPlanned - insideMinutes);
    const lateMinutes = first !== null && first < w.e && first - w.s > grace ? first - w.s : 0;
    const shiftOver = nowWall >= w.e;
    const earlyMinutes =
      shiftOver && !running && last !== null && last > w.s && w.e - last > grace ? w.e - last : 0;
    let status;
    if (nowWall < w.s) status = 'Upcoming';
    else if (!workedZone && !manualMinutes) status = shiftOver ? 'No work logged' : 'Not started';
    else if (!shiftOver) status = 'In progress';
    else status = 'Worked';
    // Timeline: timer pieces relative to the shift start (minutes), within the day's zone.
    const segments = merged
      .filter(([a, b]) => b > zone[0] && a < zone[1])
      .map(([a, b]) => ({ from: Math.max(a, zone[0]) - w.s, to: Math.min(b, zone[1]) - w.s }));
    return {
      ...base,
      status,
      plannedMinutes,
      insideMinutes,
      breakWorkedMinutes,
      outsideMinutes: Math.max(0, workedZone - inWindow),
      gapMinutes,
      lateMinutes,
      earlyMinutes,
      segments
    };
  });

  const sum = (k) => rows.reduce((n, r) => n + (Number(r[k]) || 0), 0);
  return {
    days: rows,
    totals: {
      workingDays: rows.filter((r) => r.workingDay).length,
      weeklyOffDays: rows.filter((r) => r.status === 'Weekly off').length,
      workedDays: rows.filter((r) => r.workedMinutes > 0).length,
      noWorkDays: rows.filter((r) => r.status === 'No work logged').length,
      lateDays: rows.filter((r) => r.lateMinutes > 0).length,
      earlyDays: rows.filter((r) => r.earlyMinutes > 0).length,
      plannedMinutes: sum('plannedMinutes'),
      insideMinutes: sum('insideMinutes'),
      breakWorkedMinutes: sum('breakWorkedMinutes'),
      outsideMinutes: sum('outsideMinutes'),
      gapMinutes: sum('gapMinutes'),
      lateMinutes: sum('lateMinutes'),
      earlyMinutes: sum('earlyMinutes'),
      manualMinutes: sum('manualMinutes'),
      workedMinutes: sum('workedMinutes')
    }
  };
}

/** Now-status of a person: 'Working' | 'On break' | 'On shift, no timer' | 'Off shift' | 'No shift'. */
function statusNow({ shift, running, timeZone, now = new Date() }) {
  if (running) return 'Working';
  if (!shift) return 'No shift';
  const nowWall = wallMinutes(now, timeZone);
  const today = Math.floor(nowWall / DAY_MIN) * DAY_MIN;
  for (const dayStart of [today - DAY_MIN, today]) {
    const w = windowOf(shift, dayStart);
    if (!w || nowWall < w.s || nowWall >= w.e) continue;
    if (w.brk && nowWall >= w.brk[0] && nowWall < w.brk[1]) return 'On break';
    return 'On shift, no timer';
  }
  return 'Off shift';
}

/** The day ('YYYY-MM-DD') whose shift zone contains `now` (a night shift after midnight is still yesterday). */
function shiftDayOf(shift, timeZone, now = new Date()) {
  const nowWall = wallMinutes(now, timeZone);
  const today = Math.floor(nowWall / DAY_MIN) * DAY_MIN;
  for (const dayStart of [today - DAY_MIN, today, today + DAY_MIN]) {
    const z = zoneOf(shift, dayStart);
    if (nowWall >= z[0] && nowWall < z[1]) return new Date(dayStart * 60000).toISOString().slice(0, 10);
  }
  return new Date(today * 60000).toISOString().slice(0, 10);
}

module.exports = { computeShiftDays, statusNow, shiftDayOf, _internal: { merge, overlap, windowOf, zoneOf, label } };
