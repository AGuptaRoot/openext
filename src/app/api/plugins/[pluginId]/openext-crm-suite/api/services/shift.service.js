'use strict';

/**
 * CRM 3.82.0 — work shifts (Project Delivery → Shifts). Generic CRM core (no extension logic).
 *
 * One effective shift per person, used across all projects:
 *   1. the employee's own shift (scope 'user')
 *   2. else the default shift of their CRM role (scope 'role', TenantMembership.role)
 *   3. else the old per-project shift on a project's Members tab (CRM 3.63.0; the oldest member row) — kept so
 *      existing teams keep working, read only
 *   4. else no shift.
 *
 * A shift: start / end "HH:mm" (the end may be the next day), an optional break, working days (0 = Sunday … 6).
 * Daily working hours = (end − start) − break. Used by the shift alerts, the overtime question, due date requests
 * and the shift work report. Editing: workspace admins and CRM Managers; Project Managers can view everyone; every
 * staff member can see their own shift.
 */

const { resolveTenantId, resolveUserId, isClientUser } = require('../utils/tenant.util');
const { isAdmin } = require('../utils/sales-access.util');

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ID_RE = /^[a-f0-9]{24}$/i;
const DEFAULT_DAYS = Object.freeze([1, 2, 3, 4, 5, 6]);
const DAY_NAMES = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
const EDIT_ROLES = Object.freeze(['crm-manager', 'tenant-admin', 'admin']);
const EXCLUDED_ROLES = Object.freeze(['client']);
const EMPLOYEE_LIMIT = 2000;
const MIN_SPAN = 30; // a shift is at least 30 minutes

const settle = async (q) => (q && typeof q.lean === 'function' ? q.lean() : q);

function appError(message, status = 400, code = undefined) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

function model(req, name) {
  return req && req.cms && req.cms.models && typeof req.cms.models.get === 'function' ? req.cms.models.get(name) : null;
}

const toMin = (hhmm) => {
  const m = TIME_RE.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const fromMin = (min) => {
  const v = ((Math.round(min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(v / 60)).padStart(2, '0')}:${String(v % 60).padStart(2, '0')}`;
};
/** Minutes from `from` forward to `to` on a 24h clock (0 when equal). */
const forward = (from, to) => (((to - from) % 1440) + 1440) % 1440;

function tenantRoleOf(req) {
  return String((req && (req.tenantRole || (req.user && (req.user.crmRole || req.user.tenantRole)))) || '')
    .trim()
    .toLowerCase();
}

/* ------------------------------------------------------------------------------------------------ maths */

function normalizeDays(days) {
  if (days === undefined || days === null) return [...DEFAULT_DAYS];
  if (!Array.isArray(days)) return null;
  return [...new Set(days.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b);
}

/**
 * Input → { value } or { error }. value: { shiftStart, shiftEnd, breakStart, breakEnd, workingDays }.
 */
function normalizeInput(input = {}) {
  const shiftStart = String(input.shiftStart || '').trim();
  const shiftEnd = String(input.shiftEnd || '').trim();
  const breakStart = String(input.breakStart || '').trim();
  const breakEnd = String(input.breakEnd || '').trim();
  if (!TIME_RE.test(shiftStart)) return { error: 'Shift start must be a time like 10:00' };
  if (!TIME_RE.test(shiftEnd)) return { error: 'Shift end must be a time like 19:00' };
  const span = forward(toMin(shiftStart), toMin(shiftEnd));
  if (span < MIN_SPAN) return { error: 'The shift must be at least 30 minutes long (start and end cannot be the same)' };
  if (Boolean(breakStart) !== Boolean(breakEnd)) return { error: 'Give both the break start and the break end, or neither' };
  if (breakStart) {
    if (!TIME_RE.test(breakStart) || !TIME_RE.test(breakEnd)) return { error: 'Break times must be like 13:00' };
    const bs = forward(toMin(shiftStart), toMin(breakStart));
    const be = forward(toMin(shiftStart), toMin(breakEnd));
    if (!(bs > 0 && be > bs && be < span)) return { error: 'The break must be inside the shift and end after it starts' };
  }
  const workingDays = normalizeDays(input.workingDays);
  if (!workingDays) return { error: 'Working days must be a list of week days (0 = Sunday … 6 = Saturday)' };
  if (!workingDays.length) return { error: 'Pick at least one working day' };
  return { value: { shiftStart, shiftEnd, breakStart, breakEnd, workingDays } };
}

/** A stored / effective shift with everything a screen or a report needs. */
function describe(shift, source = 'user') {
  if (!shift) return null;
  const start = toMin(shift.shiftStart);
  const end = toMin(shift.shiftEnd);
  if (start === null || end === null) return null;
  const spanMinutes = forward(start, end);
  let breakOffset = null;
  let breakMinutes = 0;
  if (toMin(shift.breakStart) !== null && toMin(shift.breakEnd) !== null) {
    const bs = forward(start, toMin(shift.breakStart));
    const be = forward(start, toMin(shift.breakEnd));
    if (bs > 0 && be > bs && be < spanMinutes) {
      breakOffset = { from: bs, to: be };
      breakMinutes = be - bs;
    }
  }
  const workingDays = normalizeDays(shift.workingDays) || [...DEFAULT_DAYS];
  const dailyMinutes = spanMinutes - breakMinutes;
  return {
    source,
    shiftStart: shift.shiftStart,
    shiftEnd: shift.shiftEnd,
    breakStart: breakOffset ? shift.breakStart : '',
    breakEnd: breakOffset ? shift.breakEnd : '',
    workingDays,
    weeklyOffDays: [0, 1, 2, 3, 4, 5, 6].filter((d) => !workingDays.includes(d)),
    overnight: start + spanMinutes > 1440,
    spanMinutes,
    breakMinutes,
    breakOffset,
    dailyMinutes,
    dailyHours: Math.round((dailyMinutes / 60) * 100) / 100,
    label: `${shift.shiftStart}–${shift.shiftEnd}${start + spanMinutes > 1440 ? ' (next day)' : ''}`,
    daysLabel: workingDays.map((d) => DAY_NAMES[d]).join(', ')
  };
}

/** An old per-project member shift (start + hours + days) as a shift. */
function fromProjectMember(member) {
  const start = toMin(member && member.shiftStart);
  const hours = Number(member && member.shiftHours);
  if (start === null || !(hours > 0)) return null;
  return describe(
    {
      shiftStart: member.shiftStart,
      shiftEnd: fromMin(start + Math.round(hours * 60)),
      workingDays: Array.isArray(member.shiftDays) && member.shiftDays.length ? member.shiftDays : [...DEFAULT_DAYS]
    },
    'project'
  );
}

/** The format the shift engine (shift-alerts.service shiftsAround) works with: start, hours, days. */
function engineShift(effective) {
  if (!effective) return null;
  return {
    shiftStart: effective.shiftStart,
    shiftHours: effective.spanMinutes / 60,
    shiftDays: effective.workingDays,
    shiftEndLabel: effective.label
  };
}

/* ------------------------------------------------------------------------------------------------ access */

function canEdit(req) {
  if (!req || !req.user || isClientUser(req)) return false;
  return isAdmin(req) || EDIT_ROLES.includes(tenantRoleOf(req));
}

function canViewAll(req) {
  if (!req || !req.user || isClientUser(req)) return false;
  return canEdit(req) || tenantRoleOf(req) === 'project-manager';
}

function assertCanEdit(req) {
  if (!canEdit(req)) throw appError('Only workspace admins and CRM Managers can change shifts.', 403, 'SHIFT_EDIT_FORBIDDEN');
}

/* ------------------------------------------------------------------------------------------------ resolve */

/**
 * The effective shift of each person → Map(userId → describe() | null).
 * Loads only the given people (never the whole workspace).
 */
async function resolveForUsers(req, userIds) {
  const tenantId = resolveTenantId(req);
  const ids = [...new Set((userIds || []).map(String).filter(Boolean))];
  const out = new Map(ids.map((id) => [id, null]));
  if (!ids.length) return out;
  const Shift = model(req, 'ShiftSchedule');
  const Membership = model(req, 'TenantMembership');
  const Member = model(req, 'ProjectMember');

  const own = Shift ? ((await settle(Shift.find({ tenantId, scope: 'user', userId: { $in: ids } }))) || []) : [];
  const ownBy = new Map(own.map((s) => [String(s.userId), s]));
  const needRole = ids.filter((id) => !ownBy.has(id));
  const memberships = Membership && needRole.length
    ? ((await settle(Membership.find({ tenantId, userId: { $in: needRole }, status: { $ne: 'inactive' } }))) || [])
    : [];
  const roleOf = new Map(memberships.map((m) => [String(m.userId), String(m.role || '').toLowerCase()]));
  const roleShifts = Shift && memberships.length
    ? ((await settle(Shift.find({ tenantId, scope: 'role', role: { $in: [...new Set(roleOf.values())] } }))) || [])
    : [];
  const roleShiftBy = new Map(roleShifts.map((s) => [String(s.role), s]));
  const needProject = needRole.filter((id) => !roleShiftBy.has(roleOf.get(id)));
  let projectRows = [];
  if (Member && needProject.length) {
    let q = Member.find({ tenantId, userId: { $in: needProject }, isDeleted: { $ne: true }, shiftHours: { $gt: 0 } });
    if (q && typeof q.sort === 'function') q = q.sort({ createdAt: 1 });
    projectRows = (await settle(q)) || [];
  }
  const projectBy = new Map();
  for (const row of projectRows) {
    const id = String(row.userId);
    if (!projectBy.has(id) && fromProjectMember(row)) projectBy.set(id, row); // the oldest member row wins
  }

  for (const id of ids) {
    if (ownBy.has(id)) out.set(id, describe(ownBy.get(id), 'user'));
    else if (roleShiftBy.has(roleOf.get(id))) out.set(id, { ...describe(roleShiftBy.get(roleOf.get(id)), 'role'), role: roleOf.get(id) });
    else if (projectBy.has(id)) out.set(id, fromProjectMember(projectBy.get(id)));
  }
  return out;
}

async function effectiveShift(req, userId) {
  return (await resolveForUsers(req, [userId])).get(String(userId)) || null;
}

/* ------------------------------------------------------------------------------------------------ screens */

function roleList() {
  const { listTenantRoles } = require('../utils/tenant-role.util');
  return listTenantRoles()
    .filter((r) => !EXCLUDED_ROLES.includes(String(r.key)))
    .map((r) => ({ key: String(r.key), label: String(r.label || r.key) }));
}

/** Shifts page: role defaults + every active staff member with their effective shift. */
async function overview(req) {
  if (!canViewAll(req)) throw appError('Shifts are available to admins, CRM Managers and Project Managers.', 403, 'SHIFT_VIEW_FORBIDDEN');
  const tenantId = resolveTenantId(req);
  const Shift = model(req, 'ShiftSchedule');
  const Membership = model(req, 'TenantMembership');
  const roles = roleList();
  const roleShifts = Shift ? ((await settle(Shift.find({ tenantId, scope: 'role' }))) || []) : [];
  const roleShiftBy = new Map(roleShifts.map((s) => [String(s.role), s]));

  let mq = Membership ? Membership.find({ tenantId, status: { $ne: 'inactive' }, role: { $nin: [...EXCLUDED_ROLES] } }) : null;
  if (mq && typeof mq.limit === 'function') mq = mq.limit(EMPLOYEE_LIMIT);
  const memberships = ((await settle(mq)) || []).filter((m) => String(m.userId || ''));
  const userIds = memberships.map((m) => String(m.userId));
  const effective = await resolveForUsers(req, userIds);
  const own = Shift && userIds.length ? ((await settle(Shift.find({ tenantId, scope: 'user', userId: { $in: userIds } }))) || []) : [];
  const ownBy = new Map(own.map((s) => [String(s.userId), s]));
  const names = await require('../utils/user.util').resolveUsernames(req, userIds).catch(() => ({}));
  const roleLabel = new Map(roles.map((r) => [r.key, r.label]));

  return {
    canEdit: canEdit(req),
    roles: roles.map((r) => ({ ...r, shift: roleShiftBy.has(r.key) ? describe(roleShiftBy.get(r.key), 'role') : null })),
    employees: memberships
      .map((m) => {
        const userId = String(m.userId);
        const role = String(m.role || '').toLowerCase();
        return {
          userId,
          name: (names && names[userId]) || userId,
          role,
          roleLabel: roleLabel.get(role) || role,
          designation: String(m.designation || ''),
          override: ownBy.has(userId) ? describe(ownBy.get(userId), 'user') : null,
          shift: effective.get(userId) || null
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name)),
    truncated: memberships.length >= EMPLOYEE_LIMIT
  };
}

async function myShift(req) {
  if (!req || !req.user || isClientUser(req)) throw appError('Shifts are for staff.', 403, 'SHIFT_VIEW_FORBIDDEN');
  return { shift: await effectiveShift(req, resolveUserId(req)) };
}

async function audit(req, description, recordId, metadata) {
  try {
    await require('./audit.service').log(req, { action: 'updated', module: 'shift', recordId, description, metadata });
  } catch {
    /* the change is saved; audit is best effort */
  }
}

async function upsert(req, filter, value, description, recordId) {
  const Shift = model(req, 'ShiftSchedule');
  if (!Shift) throw appError('Shift service unavailable', 503);
  const userId = String(resolveUserId(req) || 'system');
  const doc = await settle(
    Shift.findOneAndUpdate(
      filter,
      { $set: { ...value, updatedBy: userId }, $setOnInsert: { createdBy: userId } },
      { new: true, upsert: true, runValidators: true }
    )
  );
  await audit(req, description, recordId, { ...value });
  return describe(doc || value, filter.scope);
}

async function saveRoleShift(req, role, input) {
  assertCanEdit(req);
  const key = String(role || '').trim().toLowerCase();
  if (!roleList().some((r) => r.key === key)) throw appError('Unknown role', 404, 'SHIFT_ROLE_NOT_FOUND');
  const { value, error } = normalizeInput(input);
  if (error) throw appError(error, 400, 'SHIFT_INVALID');
  const tenantId = resolveTenantId(req);
  return upsert(req, { tenantId, scope: 'role', role: key, userId: '' }, value, `Default shift for role ${key} set to ${value.shiftStart}–${value.shiftEnd}`, key);
}

async function assertStaffMember(req, userId) {
  if (!ID_RE.test(userId)) throw appError('Employee not found', 404, 'SHIFT_EMPLOYEE_NOT_FOUND');
  const Membership = model(req, 'TenantMembership');
  if (!Membership) return;
  const m = await settle(Membership.findOne({ tenantId: resolveTenantId(req), userId, status: { $ne: 'inactive' } }));
  if (!m) throw appError('Employee not found in this workspace', 404, 'SHIFT_EMPLOYEE_NOT_FOUND');
  if (EXCLUDED_ROLES.includes(String(m.role || '').toLowerCase())) throw appError('Clients do not have shifts', 400, 'SHIFT_CLIENT');
}

async function saveUserShift(req, userId, input) {
  assertCanEdit(req);
  const id = String(userId || '').trim();
  await assertStaffMember(req, id);
  const { value, error } = normalizeInput(input);
  if (error) throw appError(error, 400, 'SHIFT_INVALID');
  const tenantId = resolveTenantId(req);
  return upsert(req, { tenantId, scope: 'user', role: '', userId: id }, value, `Employee shift set to ${value.shiftStart}–${value.shiftEnd}`, id);
}

async function removeShift(req, filter, description, recordId) {
  assertCanEdit(req);
  const Shift = model(req, 'ShiftSchedule');
  if (!Shift) throw appError('Shift service unavailable', 503);
  if (typeof Shift.deleteOne === 'function') await Shift.deleteOne(filter);
  await audit(req, description, recordId, {});
  return { removed: true };
}

async function removeUserShift(req, userId) {
  const id = String(userId || '').trim();
  if (!ID_RE.test(id)) throw appError('Employee not found', 404, 'SHIFT_EMPLOYEE_NOT_FOUND');
  return removeShift(req, { tenantId: resolveTenantId(req), scope: 'user', role: '', userId: id }, 'Employee shift removed (the role default applies)', id);
}

async function removeRoleShift(req, role) {
  const key = String(role || '').trim().toLowerCase();
  return removeShift(req, { tenantId: resolveTenantId(req), scope: 'role', role: key, userId: '' }, `Default shift for role ${key} removed`, key);
}

module.exports = {
  normalizeInput,
  describe,
  fromProjectMember,
  engineShift,
  canEdit,
  canViewAll,
  resolveForUsers,
  effectiveShift,
  overview,
  myShift,
  saveRoleShift,
  saveUserShift,
  removeUserShift,
  removeRoleShift,
  _internal: { toMin, fromMin, forward, DAY_NAMES }
};
