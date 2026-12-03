'use strict';

/**
 * CRM 3.81.0 — project hours and project / task date rules (Project Delivery, generic CRM core).
 *
 * Hours: the estimated hours of all tasks in a project (deleted tasks excluded, the edited task counted once) must fit
 * in the project's estimated hours. Over the limit → 409 PROJECT_HOURS_EXCEEDED; an Admin / CRM Manager /
 * Project Manager, or the lead of that project, can resend with `increaseProjectHours: true` to raise the project
 * hours to the new total. A project with 0 hours has no limit.
 *
 * Dates: compared by calendar day in the workspace time zone (Settings → timezone, default Asia/Kolkata); today is
 * allowed. A date is checked only when it is set or changed, so old records stay editable.
 *
 * Both rule groups can be switched off per workspace: settings `project_task_hours_check` and
 * `project_task_date_check` (default ON).
 */

const { resolveTenantId } = require('../utils/tenant.util');
const { workDateIn, DEFAULT_TIME_ZONE } = require('../utils/work-date.util');

const ID_RE = /^[0-9a-fA-F]{24}$/;
const DAY_RE = /^(\d{4}-\d{2}-\d{2})$/;
const LOCAL_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MAX_LISTED_TASKS = 10;

function ruleError(message, status, code, data) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  if (data !== undefined) error.data = data;
  return error;
}

/** Runs a find query with a field selection (mongoose) or returns a plain result (test mocks). */
async function leanRows(query, fields) {
  let q = query;
  if (q && typeof q.select === 'function') q = q.select(fields);
  if (q && typeof q.lean === 'function') q = q.lean();
  return q;
}

function isOn(value) {
  return !(value === false || value === 'false' || value === 0 || value === '0' || value === 'off');
}

async function loadRules(req) {
  let settings = {};
  try {
    settings = (await require('./setting.service').getAll(req)) || {};
  } catch {
    settings = {};
  }
  return {
    hours: isOn(settings.project_task_hours_check),
    dates: isOn(settings.project_task_date_check),
    timeZone: String(settings.timezone || settings.time_zone || DEFAULT_TIME_ZONE)
  };
}

function keyOf(date) {
  return date.toISOString().slice(0, 10);
}

/**
 * The calendar day ('YYYY-MM-DD') of a date value:
 * - 'YYYY-MM-DD' or a stored date-only value (UTC midnight) → that day;
 * - 'YYYY-MM-DDTHH:mm' without an offset (a datetime-local field) → the typed day;
 * - any other instant → its day in the workspace time zone.
 */
function dayKey(value, timeZone) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string') {
    const text = value.trim();
    const plain = DAY_RE.exec(text) || LOCAL_DATETIME_RE.exec(text);
    if (plain) return plain[1];
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const isDateOnly =
    date.getUTCHours() === 0 && date.getUTCMinutes() === 0 && date.getUTCSeconds() === 0 && date.getUTCMilliseconds() === 0;
  if (isDateOnly) return keyOf(date);
  return keyOf(workDateIn(timeZone || DEFAULT_TIME_ZONE, date));
}

function todayKey(timeZone, now = new Date()) {
  return keyOf(workDateIn(timeZone || DEFAULT_TIME_ZONE, now));
}

/** '2026-12-31' → '31 Dec 2026' */
function formatDay(key) {
  if (!key) return '';
  const [y, m, d] = key.split('-').map(Number);
  return `${d} ${MONTHS[m - 1] || ''} ${y}`;
}

/** True when the incoming value names another day than the stored one (or sets / clears it). */
function dayChanged(incoming, stored, timeZone) {
  if (incoming === undefined) return false;
  const next = dayKey(incoming, timeZone);
  const prev = dayKey(stored, timeZone);
  return next !== prev;
}

/** A real Project document (not a pseudo project such as 'marketing-leads' or a missing project). */
function isRealProject(project) {
  return Boolean(project && !project.isPseudo && project.clientId && ID_RE.test(String(project._id || '')));
}

/* ------------------------------------------------------------------------------------------------ dates */

/**
 * Task dates. `changed` says which dates were set or changed in this request; only those are checked.
 * Throws 400 with a clear message and a code.
 */
function assertTaskDates({ start, due, changed, project, timeZone, now }) {
  const startKey = dayKey(start, timeZone);
  const dueKey = dayKey(due, timeZone);
  const today = todayKey(timeZone, now);
  const real = isRealProject(project);
  const projectStart = real ? dayKey(project.startDate, timeZone) : null;
  const projectEnd = real ? dayKey(project.deadline, timeZone) : null;
  const range = projectStart && projectEnd
    ? `${formatDay(projectStart)} – ${formatDay(projectEnd)}`
    : projectStart
      ? `from ${formatDay(projectStart)}`
      : `until ${formatDay(projectEnd)}`;

  if (changed.due && dueKey && dueKey < today) {
    throw ruleError(`Task due date cannot be in the past (today is ${formatDay(today)}).`, 400, 'TASK_DUE_IN_PAST');
  }
  if ((changed.due || changed.start) && dueKey && startKey && dueKey < startKey) {
    throw ruleError(
      `Task due date (${formatDay(dueKey)}) cannot be before the task start date (${formatDay(startKey)}).`,
      400,
      'TASK_DUE_BEFORE_START'
    );
  }
  if (changed.due && dueKey && projectEnd && dueKey > projectEnd) {
    throw ruleError(
      `Task due date cannot be after the project due date (${formatDay(projectEnd)}).`,
      400,
      'TASK_DUE_AFTER_PROJECT'
    );
  }
  const outside = (key) => key && ((projectStart && key < projectStart) || (projectEnd && key > projectEnd));
  if ((changed.start && outside(startKey)) || (changed.due && outside(dueKey))) {
    throw ruleError(`Task dates must be within the project dates (${range}).`, 400, 'TASK_OUTSIDE_PROJECT');
  }
}

/**
 * Project dates. `existing` is the stored project on edit (null on create). Only set / changed dates are checked;
 * the start date "not in the past" rule is for a new project only.
 */
function assertProjectDates({ input, existing, timeZone, now }) {
  const creating = !existing;
  const startChanged = creating ? Boolean(input.startDate) : dayChanged(input.startDate, existing.startDate, timeZone);
  const endChanged = creating ? Boolean(input.deadline) : dayChanged(input.deadline, existing.deadline, timeZone);
  const startKey = dayKey(input.startDate !== undefined ? input.startDate : existing && existing.startDate, timeZone);
  const endKey = dayKey(input.deadline !== undefined ? input.deadline : existing && existing.deadline, timeZone);
  const today = todayKey(timeZone, now);

  if (creating && startChanged && startKey && startKey < today) {
    throw ruleError(`Project start date cannot be in the past (today is ${formatDay(today)}).`, 400, 'PROJECT_START_IN_PAST');
  }
  if (endChanged && endKey && endKey < today) {
    throw ruleError(`Project due date cannot be in the past (today is ${formatDay(today)}).`, 400, 'PROJECT_DUE_IN_PAST');
  }
  if ((startChanged || endChanged) && startKey && endKey && endKey < startKey) {
    throw ruleError(
      `Project due date (${formatDay(endKey)}) cannot be before the project start date (${formatDay(startKey)}).`,
      400,
      'PROJECT_DUE_BEFORE_START'
    );
  }
  return { startChanged, endChanged, startKey, endKey };
}

/**
 * Moving the project dates must not push open tasks outside them (tasks already outside the old dates are left alone). Completed, archived and deleted tasks are not
 * checked. Throws 409 PROJECT_DATES_CONFLICT_TASKS with the tasks to fix first.
 */
async function assertOpenTasksFitProject(req, projectId, { startKey, endKey, oldStartKey = null, oldEndKey = null }, timeZone) {
  const Task = req.cms && req.cms.models && req.cms.models.get && req.cms.models.get('Task');
  if (!Task || (!startKey && !endKey)) return;
  const query = Task.find({
    tenantId: resolveTenantId(req),
    projectId: String(projectId),
    isDeleted: { $ne: true },
    isArchived: { $ne: true },
    status: { $ne: 'Completed' }
  });
  const rows = (await leanRows(query, '_id title startDate dueDate')) || [];
  const conflicts = [];
  for (const task of rows) {
    const due = dayKey(task.dueDate, timeZone);
    const start = dayKey(task.startDate, timeZone);
    const outsideNew = (key) => key && ((endKey && key > endKey) || (startKey && key < startKey));
    const outsideOld = (key) => key && ((oldEndKey && key > oldEndKey) || (oldStartKey && key < oldStartKey));
    // Only a task the move makes invalid (an older out-of-range date is not blocked by an unrelated move).
    const bad = [due, start].some((key) => outsideNew(key) && !outsideOld(key));
    if (bad) {
      conflicts.push({
        _id: String(task._id),
        title: String(task.title || 'Task'),
        startDate: start,
        dueDate: due
      });
    }
  }
  if (!conflicts.length) return;
  const listed = conflicts
    .slice(0, MAX_LISTED_TASKS)
    .map((t) => `${t.title} (${formatDay(t.dueDate || t.startDate)})`)
    .join(', ');
  const more = conflicts.length > MAX_LISTED_TASKS ? ` and ${conflicts.length - MAX_LISTED_TASKS} more` : '';
  const range = startKey && endKey
    ? `${formatDay(startKey)} – ${formatDay(endKey)}`
    : startKey
      ? `from ${formatDay(startKey)}`
      : `until ${formatDay(endKey)}`;
  throw ruleError(
    `${conflicts.length} open task${conflicts.length === 1 ? ' has dates' : 's have dates'} outside the new project dates (${range}): ${listed}${more}. Change these tasks first.`,
    409,
    'PROJECT_DATES_CONFLICT_TASKS',
    { tasks: conflicts.slice(0, 50) }
  );
}

/* ------------------------------------------------------------------------------------------------ hours */

function roundHours(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

/** Workspace Admin / CRM Manager / Project Manager, or a lead of this project (ProjectMember role 'lead'). */
async function canIncreaseProjectHours(req, project) {
  if (require('./task-due-date-request.service').isManagerOrAdmin(req)) return true;
  const ProjectMember = req.cms && req.cms.models && req.cms.models.get && req.cms.models.get('ProjectMember');
  const userId = String(require('../utils/tenant.util').resolveUserId(req) || '');
  if (!ProjectMember || !userId || !project) return false;
  const query = ProjectMember.findOne({
    tenantId: resolveTenantId(req),
    projectId: String(project._id),
    userId,
    role: 'lead',
    isDeleted: { $ne: true }
  });
  const member = typeof query?.lean === 'function' ? await query.lean() : await query;
  return Boolean(member);
}

/** Sum of the estimated hours of the project's tasks (deleted excluded), leaving out `excludeTaskId`. */
async function otherTasksHours(req, projectId, excludeTaskId) {
  const Task = req.cms.models.get('Task');
  const filter = { tenantId: resolveTenantId(req), projectId: String(projectId), isDeleted: { $ne: true } };
  if (excludeTaskId) filter._id = { $ne: String(excludeTaskId) };
  const rows = await leanRows(Task.find(filter), 'hoursEstimate');
  return roundHours((rows || []).reduce((sum, t) => sum + (Number(t.hoursEstimate) || 0), 0));
}

/**
 * Checks the hours of a new / edited task. Returns null when it fits, or `{ increaseTo, ... }` when an allowed user
 * asked to raise the project hours (the caller raises them with `increaseProjectHours` AFTER the task is saved).
 */
async function checkProjectHours(req, { project, taskId, hours, increase }) {
  const projectHours = roundHours(project && project.hoursEstimate);
  if (!(projectHours > 0)) return null; // no hours set = no limit
  const others = await otherTasksHours(req, project._id, taskId);
  const newTotal = roundHours(others + (Number(hours) || 0));
  if (newTotal <= projectHours) return null;

  const canApprove = await canIncreaseProjectHours(req, project);
  const data = { projectHours, otherTasksHours: others, taskHours: roundHours(hours), newTotal, canApprove };
  if (!increase) {
    throw ruleError(
      canApprove
        ? `Total task hours (${newTotal}h) exceed the project's estimated hours (${projectHours}h). Do you want to increase the project hours to ${newTotal}h?`
        : `Total task hours (${newTotal}h) exceed the project's estimated hours (${projectHours}h). Please ask your Project Manager to increase the project hours.`,
      409,
      'PROJECT_HOURS_EXCEEDED',
      data
    );
  }
  if (!canApprove) {
    throw ruleError(
      'Only an Admin, a Project Manager or the project lead can increase the project hours.',
      403,
      'PROJECT_HOURS_APPROVAL_REQUIRED',
      data
    );
  }
  return { increaseTo: newTotal, ...data };
}

/** Raises the project hours (never lowers them) and writes an audit entry. */
async function increaseProjectHours(req, project, increase, taskTitle) {
  if (!increase) return;
  const Project = req.cms.models.get('Project');
  await Project.updateOne(
    { _id: String(project._id), tenantId: resolveTenantId(req) },
    { $max: { hoursEstimate: increase.increaseTo } }
  );
  const timeNote = project.progressCalculationMethod === 'time' ? ' Progress % (time based) changes with it.' : '';
  await require('./audit.service')
    .log(req, {
      action: 'updated',
      module: 'project',
      recordId: String(project._id),
      description: `Project estimated hours increased from ${increase.projectHours}h to ${increase.increaseTo}h for task "${taskTitle}".${timeNote}`,
      metadata: { from: increase.projectHours, to: increase.increaseTo, reason: 'task_hours' }
    })
    .catch(() => null);
}

module.exports = {
  loadRules,
  dayKey,
  dayChanged,
  todayKey,
  formatDay,
  isRealProject,
  assertTaskDates,
  assertProjectDates,
  assertOpenTasksFitProject,
  checkProjectHours,
  increaseProjectHours,
  canIncreaseProjectHours,
  otherTasksHours
};
