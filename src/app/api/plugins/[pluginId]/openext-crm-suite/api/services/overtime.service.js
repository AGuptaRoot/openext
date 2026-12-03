'use strict';

const { resolveTenantId, resolveUserId } = require('../utils/tenant.util');
const ShiftAlertsService = require('./shift-alerts.service');
const AuditService = require('./audit.service');

const OVER_AFTER_MIN = 5;
const OVER_WINDOW_MIN = 60;
const RESPONSE_WINDOW_MS = 10 * 60 * 1000;
const PROJECT_LIMIT = 500;
const ID_RE = /^[a-f0-9]{24}$/i;
const UNCOUNTED_AFTER_SHIFT = 'Started after the shift ended';

const settle = async (q) => (q && typeof q.lean === 'function' ? q.lean() : q);
const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
const text = (v, max = 120) => (v === null || v === undefined ? '' : String(v)).replace(/\s+/g, ' ').trim().slice(0, max);

function appError(message, status = 400, code = undefined) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

function model(req, name) {
  return req && req.cms && req.cms.models && typeof req.cms.models.get === 'function' ? req.cms.models.get(name) : null;
}

/**
 * Stops any running regular (non-overtime) timer for a user and closes the regular shift.
 * Unapproved post-shift time is capped at shiftEndAt (if provided and after checkInTime)
 * so unapproved time is never counted as overtime.
 */
async function stopRegularRunningTimer(req, userId, { now = new Date(), capAtDate = null, reason = 'Regular shift closed' } = {}) {
  const TimeLog = model(req, 'TimeLog');
  if (!TimeLog) return null;

  const tenantId = resolveTenantId(req);
  const running = await settle(
    TimeLog.findOne({
      tenantId,
      createdBy: String(userId),
      status: 'Running',
      sessionType: { $ne: 'overtime' },
      isDeleted: { $ne: true }
    })
  );

  if (!running) return null;

  const startMs = new Date(running.checkInTime || running.createdAt || now).getTime();
  let endMs = new Date(now).getTime();
  // 3.78.0: a regular timer started at or after the shift end counts 0 hours (post-shift time is overtime only
  // when the employee says Yes and a manager approves). The entry is kept, with the real times and the reason.
  let startedAfterShift = false;
  if (capAtDate) {
    const capMs = new Date(capAtDate).getTime();
    if (Number.isFinite(capMs) && capMs >= startMs && capMs < endMs) {
      endMs = capMs;
    } else if (Number.isFinite(capMs) && startMs >= capMs) {
      startedAfterShift = true;
    }
  }
  const checkOutTime = new Date(Math.max(startMs + 1000, endMs));
  const elapsedMs = Math.max(1000, checkOutTime.getTime() - startMs);
  const calculatedHours = startedAfterShift ? 0 : Math.max(0.01, Math.round((elapsedMs / (1000 * 60 * 60)) * 100) / 100);
  const hourlyRate = Number(running.hourlyRate || 0);
  const isBillable = running.isBillable !== false;
  const billableAmount = isBillable ? Math.round(calculatedHours * hourlyRate * 100) / 100 : 0;

  const updated = await settle(
    TimeLog.findOneAndUpdate(
      { _id: running._id, tenantId, status: 'Running' },
      {
        $set: {
          checkOutTime,
          hours: calculatedHours,
          billableAmount,
          status: 'Completed',
          sessionType: 'regular',
          uncountedReason: startedAfterShift ? UNCOUNTED_AFTER_SHIFT : '',
          updatedBy: String(userId)
        }
      },
      { new: true }
    )
  );

  if (updated) {
    try {
      await AuditService.log(req, {
        action: 'check_out',
        module: 'time_log',
        recordId: String(updated._id),
        description: startedAfterShift
          ? `${reason} (0h counted: ${UNCOUNTED_AFTER_SHIFT.toLowerCase()})`
          : `${reason} (${calculatedHours}h logged)`,
        metadata: { taskId: updated.taskId, hours: calculatedHours, sessionType: 'regular', startedAfterShift }
      });
    } catch {
      /* audit failure never blocks timer stop */
    }
  }

  return updated;
}

/**
 * Checks shifts that ended >= 5 minutes ago and creates Pending OvertimeSessions
 * + sends "Do you want to continue working overtime?" notifications when open tasks exist.
 */
async function checkEndedShiftsForTenant(cms, tenantId, now = new Date()) {
  const req = { cms, tenantId, headers: {}, user: null };
  const out = { prompted: 0 };

  const Project = model(req, 'Project');
  const Member = model(req, 'ProjectMember');
  const Task = model(req, 'Task');
  const TimeLog = model(req, 'TimeLog');
  const OvertimeSession = model(req, 'OvertimeSession');
  if (!Project || !Member || !Task || !OvertimeSession) return out;

  let pq = Project.find({ tenantId, status: 'In Progress', isDeleted: { $ne: true } });
  if (pq && typeof pq.select === 'function') pq = pq.select('_id name');
  if (pq && typeof pq.limit === 'function') pq = pq.limit(PROJECT_LIMIT);
  const projects = (await settle(pq)) || [];
  if (!projects.length) return out;

  const projectIds = projects.map((p) => String(p._id));
  // CRM 3.82.0: every member; the shift is the person's ONE shift (Shifts page → role default → old project shift).
  const members = ((await settle(
    Member.find({ tenantId, projectId: { $in: projectIds }, isDeleted: { $ne: true } })
  )) || []).filter((m) => ID_RE.test(String(m.userId || '')));
  if (!members.length) return out;

  let tq = Task.find({
    tenantId,
    projectId: { $in: [...new Set(members.map((m) => String(m.projectId)))] },
    isDeleted: { $ne: true },
    status: { $ne: 'Completed' }
  });
  if (tq && typeof tq.select === 'function') tq = tq.select('_id projectId assignedTo status');
  const tasks = (await settle(tq)) || [];

  const userIds = [...new Set(members.map((m) => String(m.userId)))];
  const runningTimers = TimeLog
    ? ((await settle(
        TimeLog.find({ tenantId, status: 'Running', isDeleted: { $ne: true }, createdBy: { $in: userIds } })
      )) || [])
    : [];
  const ShiftService = require('./shift.service');
  const shifts = await ShiftService.resolveForUsers(req, userIds);

  const settings = await require('./setting.service').getAll(req).catch(() => ({}));
  const timeZone = String((settings && (settings.timezone || settings.time_zone)) || 'Asia/Kolkata');
  const { wallMinutes, shiftsAround } = ShiftAlertsService._internal;
  const nowWall = wallMinutes(now, timeZone);
  const realOf = (wall) => new Date(now.getTime() - (nowWall - wall) * 60000);
  const notify = require('./notification.service').notify;

  for (const userId of userIds) {
    const memberProjects = new Set(members.filter((m) => String(m.userId) === userId).map((m) => String(m.projectId)));
    const openTasks = tasks.filter((t) => memberProjects.has(String(t.projectId)) && same(t.assignedTo, userId));
    const runningForUser = runningTimers.find((r) => String(r.createdBy) === userId);
    if (!openTasks.length && !runningForUser) continue;

    // Skip if already running an approved overtime session
    if (runningForUser && runningForUser.sessionType === 'overtime') continue;

    const effective = shifts.get(userId);
    const engine = ShiftService.engineShift(effective);
    if (!engine) continue;

    let endedShift = null;
    for (const s of shiftsAround(engine, nowWall)) {
      if (nowWall >= s.endWall + OVER_AFTER_MIN && nowWall < s.endWall + OVER_AFTER_MIN + OVER_WINDOW_MIN) {
        endedShift = s;
        break;
      }
    }
    if (!endedShift) continue;

    // One question per person and shift: any session that day (also an older per-project one) = already asked.
    const existing = await settle(
      OvertimeSession.findOne({
        tenantId,
        userId,
        shiftDateKey: endedShift.dateKey
      })
    );
    if (existing) continue;

    // The session starts on the project of the running timer (else of the first open task); the employee's answer
    // ("yes" + a task) moves it to the chosen task's project.
    const projectId = String(
      (runningForUser && runningForUser.projectId) || (openTasks[0] && openTasks[0].projectId) || [...memberProjects][0]
    );
    const shiftEndAt = realOf(endedShift.endWall);
    const expiresAt = new Date(now.getTime() + RESPONSE_WINDOW_MS);
    const shiftEndLabel = effective.shiftEnd + (effective.overnight ? ' (next day)' : '');

    let session;
    try {
      session = await OvertimeSession.create({
        tenantId,
        userId,
        projectId,
        shiftDateKey: endedShift.dateKey,
        shiftStart: effective.shiftStart,
        shiftEnd: shiftEndLabel,
        shiftEndAt,
        status: 'Pending',
        notifiedAt: now,
        expiresAt,
        regularTimeLogId: runningForUser ? String(runningForUser._id) : null
      });
    } catch (err) {
      // Duplicate key under concurrent sweeps
      if (err && (err.code === 11000 || /duplicate/i.test(String(err.message)))) continue;
      throw err;
    }

    try {
      await notify(req, {
        type: 'overtime_prompt',
        title: 'Shift Ended — Overtime?',
        message: `Your shift ended at ${shiftEndLabel}. Do you want to continue working overtime?`,
        link: `/tasks?overtime=${String(session._id)}`,
        linkLabel: 'Respond',
        key: `overtime_prompt:${userId}:${endedShift.dateKey}`,
        userIds: [userId]
      });
      out.prompted += 1;
    } catch {
      // 3.76.0: the question did not go out — remove the prompt so the next sweep (1 minute) tries again.
      // A timer is never auto-stopped for a question the employee never got.
      try {
        if (typeof OvertimeSession.deleteOne === 'function') {
          await OvertimeSession.deleteOne({ _id: session._id, tenantId, status: 'Pending' });
        }
      } catch {
        /* one member never stops others */
      }
    }
  }

  return out;
}

/**
 * Automatically closes Pending OvertimeSessions that exceeded the 10-minute response window,
 * stops their active regular task timer, and notifies the employee.
 */
async function expireUnansweredOvertimeForTenant(cms, tenantId, now = new Date()) {
  const req = { cms, tenantId, headers: {}, user: null };
  const out = { expired: 0 };

  const OvertimeSession = model(req, 'OvertimeSession');
  if (!OvertimeSession) return out;

  const due = (await settle(
    OvertimeSession.find({
      tenantId,
      status: 'Pending',
      expiresAt: { $lte: now },
      isDeleted: { $ne: true }
    })
  )) || [];

  const notify = require('./notification.service').notify;

  for (const session of due) {
    // Atomically transition Pending -> Expired to avoid duplicate processing
    const claimed = await settle(
      OvertimeSession.findOneAndUpdate(
        { _id: session._id, tenantId, status: 'Pending' },
        { $set: { status: 'Expired', autoStoppedAt: now } },
        { new: true }
      )
    );
    if (!claimed) continue;

    const stopped = await stopRegularRunningTimer(req, session.userId, {
      now,
      capAtDate: session.shiftEndAt,
      reason: 'Regular shift auto-closed (no overtime response within 10 minutes)'
    });

    try {
      await notify(req, {
        type: 'overtime_prompt',
        title: 'Shift Auto-Closed',
        // CRM 3.82.0: say "timer stopped" only when a timer was really stopped.
        message: stopped
          ? 'No overtime response was received within 10 minutes. Your active task timer has been stopped and your regular work session is closed.'
          : 'No overtime response was received within 10 minutes. Your regular work session is closed.',
        link: '/tasks',
        linkLabel: 'Open Tasks',
        key: `overtime_expired:${String(session._id)}`,
        userIds: [String(session.userId)]
      });
    } catch {
      /* ignore notification error */
    }

    out.expired += 1;
  }

  return out;
}

/**
 * Runs both overtime checks across all tenants (executed every 1 minute by CronScheduler).
 */
async function overtimeSweep(cms, now = new Date()) {
  const { tenantIds } = require('./extension-schedule.service');
  const total = { tenants: 0, prompted: 0, expired: 0 };
  for (const tenantId of await tenantIds(cms)) {
    try {
      const p = await checkEndedShiftsForTenant(cms, tenantId, now);
      const e = await expireUnansweredOvertimeForTenant(cms, tenantId, now);
      const s = await superviseRunningOvertimeForTenant(cms, tenantId, now);
      total.tenants += 1;
      total.prompted += p.prompted;
      total.expired += e.expired;
      total.reminded = (total.reminded || 0) + s.reminded;
      total.autoStopped = (total.autoStopped || 0) + s.autoStopped;
    } catch {
      /* one tenant never stops others */
    }
  }
  return total;
}

/* ------------------------------------------------ 3.79.0: reminder + auto-stop of a forgotten overtime timer */

const GRACE_DEFAULT = 30;
const MAX_DEFAULT = 240;

function clampMinutes(value, min, max, fallback) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

/** Tenant rules (Settings): grace after the expected time, and the max when no expected time was given. */
async function overtimeLimits(req) {
  const settings = await require('./setting.service').getAll(req).catch(() => ({}));
  return {
    grace: clampMinutes(settings && settings.overtime_autostop_grace_minutes, 0, 240, GRACE_DEFAULT),
    max: clampMinutes(settings && settings.overtime_max_minutes, 30, 1440, MAX_DEFAULT)
  };
}

/** Minutes after the overtime start when the timer is stopped automatically. */
function autoStopAfterMinutes(session, limits) {
  const expected = Number(session.expectedDurationMinutes);
  return Math.min(1440, expected > 0 ? expected + limits.grace : limits.max);
}

/**
 * For each running overtime (employee said Yes): when the expected time is over, remind once; at the limit,
 * stop the timer AT the limit (not "now"), finish the overtime and send it to the manager for approval.
 */
async function superviseRunningOvertimeForTenant(cms, tenantId, now = new Date()) {
  const req = { cms, tenantId, headers: {}, user: null };
  const out = { reminded: 0, autoStopped: 0 };
  const OvertimeSession = model(req, 'OvertimeSession');
  const TimeLog = model(req, 'TimeLog');
  if (!OvertimeSession || !TimeLog) return out;

  const running = (await settle(OvertimeSession.find({ tenantId, status: 'Approved', isDeleted: { $ne: true } }))) || [];
  if (!running.length) return out;
  const limits = await overtimeLimits(req);
  const notify = require('./notification.service').notify;

  for (const s of running) {
    const startMs = new Date(s.overtimeStartTime || 0).getTime();
    if (!startMs || !s.overtimeTimeLogId) continue;
    const elapsedMin = (now.getTime() - startMs) / 60000;
    const limitMin = autoStopAfterMinutes(s, limits);
    const expected = Number(s.expectedDurationMinutes) || 0;

    if (elapsedMin >= limitMin) {
      const log = await settle(TimeLog.findOne({ _id: String(s.overtimeTimeLogId), tenantId, status: 'Running' }));
      if (!log) continue;
      const checkOutTime = new Date(startMs + limitMin * 60000);
      const inMs = new Date(log.checkInTime || startMs).getTime();
      const hours = Math.min(24, Math.max(0.01, Math.round(((checkOutTime.getTime() - inMs) / 3600000) * 100) / 100));
      const rate = Number(log.hourlyRate || 0);
      const billableAmount = log.isBillable !== false ? Math.round(hours * rate * 100) / 100 : 0;
      const closed = await settle(
        TimeLog.findOneAndUpdate(
          { _id: log._id, tenantId, status: 'Running' },
          { $set: { checkOutTime, hours, billableAmount, status: 'Completed', updatedBy: 'system' } },
          { new: true }
        )
      );
      if (!closed) continue; // the employee stopped it in the same moment
      await settle(OvertimeSession.findOneAndUpdate({ _id: s._id, tenantId, status: 'Approved' }, { $set: { autoStoppedAt: now } }, { new: true }));
      await finalizeOvertimeOnCheckOut(req, closed, checkOutTime);
      try {
        await AuditService.log(req, {
          action: 'overtime_auto_stopped',
          module: 'time_log',
          recordId: String(closed._id),
          description: `Overtime timer stopped automatically after ${limitMin} min (${hours}h)`,
          metadata: { overtimeSessionId: String(s._id), limitMinutes: limitMin, expectedDurationMinutes: expected || null }
        });
      } catch {
        /* audit failure never blocks the stop */
      }
      try {
        await notify(req, {
          type: 'overtime_prompt',
          title: 'Overtime timer stopped',
          message: `Your overtime timer was stopped automatically after ${limitMin} min (${expected ? `expected ${expected} min + ${limits.grace} min` : 'the maximum overtime'}). It was sent to your manager for approval.`,
          link: '/tasks',
          linkLabel: 'Open Tasks',
          key: `overtime_autostop:${String(s._id)}`,
          userIds: [String(s.userId)]
        });
      } catch {
        /* the stop is saved even if the alert fails */
      }
      out.autoStopped += 1;
      continue;
    }

    if (expected > 0 && elapsedMin >= expected && !s.reminderSentAt) {
      const claimed = await settle(
        OvertimeSession.findOneAndUpdate(
          { _id: s._id, tenantId, status: 'Approved', reminderSentAt: null },
          { $set: { reminderSentAt: now } },
          { new: true }
        )
      );
      if (!claimed) continue;
      try {
        await notify(req, {
          type: 'overtime_prompt',
          title: 'Expected overtime is over',
          message: `Your expected overtime (${expected} min) is over. Stop your timer if you are done. It stops automatically in ${Math.max(0, Math.round(limitMin - elapsedMin))} min.`,
          link: '/tasks',
          linkLabel: 'Open Tasks',
          key: `overtime_reminder:${String(s._id)}`,
          userIds: [String(s.userId)]
        });
        out.reminded += 1;
      } catch {
        /* one member never stops others */
      }
    }
  }
  return out;
}

/**
 * Fetches the signed-in user's pending overtime prompt (if any) + active open tasks.
 */
async function getPendingForUser(req, sessionId = null) {
  const OvertimeSession = model(req, 'OvertimeSession');
  const Task = model(req, 'Task');
  const Project = model(req, 'Project');
  if (!OvertimeSession) return { session: null, tasks: [] };

  const tenantId = resolveTenantId(req);
  const userId = resolveUserId(req);
  const now = new Date();

  const filter = {
    tenantId,
    userId: String(userId),
    status: 'Pending',
    isDeleted: { $ne: true }
  };
  if (sessionId && ID_RE.test(String(sessionId))) {
    filter._id = String(sessionId);
  }

  let session = await settle(OvertimeSession.findOne(filter).sort({ createdAt: -1 }));
  if (!session) return { session: null, tasks: [] };

  // If expired right before user opened the modal, auto-close it cleanly now
  if (new Date(session.expiresAt).getTime() <= now.getTime()) {
    await expireUnansweredOvertimeForTenant(req.cms, tenantId, now);
    return { session: null, tasks: [], expired: true };
  }

  let projectName = 'Project';
  if (Project) {
    const proj = await settle(Project.findOne({ _id: session.projectId, tenantId }));
    if (proj && proj.name) projectName = proj.name;
  }

  let tasks = [];
  if (Task) {
    // CRM 3.82.0: one question per person → their open tasks in every project (not only the session's project).
    const rawTasks = (await settle(
      Task.find({
        tenantId,
        assignedTo: String(userId),
        status: { $ne: 'Completed' },
        isDeleted: { $ne: true },
        isArchived: { $ne: true }
      }).sort({ updatedAt: -1 })
    )) || [];
    // 3.76.0: only the employee's own open tasks (same rule as Start Timer).
    const filtered = rawTasks.filter((t) => same(t.assignedTo, userId));
    const projectIdsOfTasks = [...new Set(filtered.map((t) => String(t.projectId)))];
    const projectRows = Project && projectIdsOfTasks.length
      ? ((await settle(Project.find({ tenantId, _id: { $in: projectIdsOfTasks }, isDeleted: { $ne: true } }))) || [])
      : [];
    const openProject = new Map(
      projectRows
        .filter((p) => !p.isArchived && String(p.status || '') !== 'Completed')
        .map((p) => [String(p._id), String(p.name || 'Project')])
    );
    tasks = filtered
      .filter((t) => !Project || openProject.has(String(t.projectId)))
      .map((t) => ({
        _id: String(t._id),
        title: t.title || 'Untitled Task',
        status: t.status || 'Todo',
        priority: t.priority || 'Medium',
        projectId: String(t.projectId),
        projectName: openProject.get(String(t.projectId)) || ''
      }));
  }

  return {
    session: {
      ...session,
      _id: String(session._id),
      projectName
    },
    tasks
  };
}

/**
 * Handles the employee's Yes / No response to an overtime prompt.
 */
async function respondToOvertime(req, sessionId, input = {}) {
  const OvertimeSession = model(req, 'OvertimeSession');
  const Task = model(req, 'Task');
  const TimeLog = model(req, 'TimeLog');
  const ProjectMember = model(req, 'ProjectMember');
  if (!OvertimeSession || !TimeLog) {
    throw appError('Overtime service unavailable', 503);
  }

  const tenantId = resolveTenantId(req);
  const userId = resolveUserId(req);
  const now = new Date();

  const session = await settle(
    OvertimeSession.findOne({
      _id: String(sessionId),
      tenantId,
      userId: String(userId),
      isDeleted: { $ne: true }
    })
  );

  if (!session) {
    throw appError('Overtime prompt not found', 404);
  }
  if (session.status !== 'Pending') {
    throw appError(`This overtime request is already ${session.status.toLowerCase()}.`, 409);
  }
  if (new Date(session.expiresAt).getTime() <= now.getTime()) {
    await expireUnansweredOvertimeForTenant(req.cms, tenantId, now);
    throw appError('Response window expired (10 minutes). Your regular timer has been stopped.', 409, 'OVERTIME_EXPIRED');
  }

  const decision = String(input.decision || '').trim().toLowerCase();
  if (decision !== 'yes' && decision !== 'no') {
    throw appError('decision must be "yes" or "no"', 400);
  }

  if (decision === 'no') {
    const claimed = await settle(
      OvertimeSession.findOneAndUpdate(
        { _id: session._id, tenantId, status: 'Pending' },
        { $set: { status: 'Declined', respondedAt: now } },
        { new: true }
      )
    );
    const stoppedTimer = await stopRegularRunningTimer(req, userId, {
      capAtDate: session.shiftEndAt,
      reason: 'Regular shift closed by employee (declined overtime)'
    });
    return { decision: 'no', session: claimed, stoppedTimer };
  }

  // decision === 'yes'
  const taskId = String(input.taskId || '').trim();
  const workDescription = String(input.workDescription || '').trim();
  const expectedRaw = input.expectedDurationMinutes;

  if (!taskId || !ID_RE.test(taskId)) {
    throw appError('Please select an active task for overtime.', 400);
  }
  if (!workDescription) {
    throw appError('Please enter a short work description for overtime.', 400);
  }

  let expectedDurationMinutes = null;
  if (expectedRaw !== undefined && expectedRaw !== null && expectedRaw !== '') {
    const parsed = Number(expectedRaw);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 1440) {
      throw appError('Expected overtime duration must be between 1 and 1440 minutes.', 400);
    }
    expectedDurationMinutes = Math.round(parsed);
  }

  // CRM 3.82.0: one overtime timer at a time (a running regular timer is fine: it is closed at the shift end below).
  const runningOvertime = await settle(
    TimeLog.findOne({ tenantId, createdBy: String(userId), status: 'Running', sessionType: 'overtime', isDeleted: { $ne: true } })
  );
  if (runningOvertime) {
    throw appError('You already have an overtime timer running. Stop it before starting another one.', 409, 'OVERTIME_ALREADY_RUNNING');
  }

  let overtimeProjectId = String(session.projectId);
  if (Task) {
    const task = await settle(
      Task.findOne({ _id: taskId, tenantId, isDeleted: { $ne: true } })
    );
    if (!task) {
      throw appError('Selected task not found.', 404);
    }
    overtimeProjectId = String(task.projectId);
    if (task.status === 'Completed') {
      throw appError('Cannot start overtime on an already completed task.', 400);
    }
    if (!same(task.assignedTo, userId)) {
      throw appError('You can start overtime only on a task assigned to you.', 403);
    }
  }

  // Close regular shift timer cleanly before starting approved overtime
  await stopRegularRunningTimer(req, userId, {
    capAtDate: session.shiftEndAt,
    reason: 'Regular shift closed prior to starting approved overtime'
  });

  // Resolve hourly rate from project member
  let hourlyRate = 0;
  if (ProjectMember) {
    const member = await settle(
      ProjectMember.findOne({ tenantId, projectId: overtimeProjectId, userId: String(userId), isDeleted: { $ne: true } })
    );
    if (member && Number(member.hourlyRate) > 0) hourlyRate = Number(member.hourlyRate);
  }

  // 3.80.0: the day in the workspace time zone (not the server clock).
  const workDate = await require('../utils/work-date.util').tenantWorkDate(req, now);

  const overtimeLog = await TimeLog.create({
    tenantId,
    taskId,
    projectId: overtimeProjectId,
    workDate,
    hours: 0.01,
    checkInTime: now,
    checkOutTime: null,
    status: 'Running',
    entryType: 'timer',
    sessionType: 'overtime',
    overtimeSessionId: String(session._id),
    // 3.76.0: overtime counts only after a manager approves it (POST /overtime/:id/review).
    approvalStatus: 'Pending',
    description: `[Overtime] ${workDescription}`,
    isBillable: true,
    hourlyRate,
    billableAmount: 0,
    createdBy: String(userId),
    updatedBy: String(userId)
  });

  const started = {
    status: 'Approved',
    respondedAt: now,
    taskId,
    workDescription,
    expectedDurationMinutes,
    overtimeStartTime: now,
    overtimeTimeLogId: String(overtimeLog._id)
  };
  const startSession = (fields) =>
    settle(OvertimeSession.findOneAndUpdate({ _id: session._id, tenantId, status: 'Pending' }, { $set: fields }, { new: true }));
  let updatedSession;
  try {
    // CRM 3.82.0: the project of the chosen task (reviewers and the review queue follow it).
    updatedSession = await startSession({ ...started, projectId: overtimeProjectId });
  } catch (err) {
    // Upgrade day: an older per-project question for that project and day holds the unique key — keep the project.
    if (!(err && (err.code === 11000 || /duplicate/i.test(String(err.message))))) throw err;
    updatedSession = await startSession(started);
  }

  try {
    await AuditService.log(req, {
      action: 'overtime_started',
      module: 'time_log',
      recordId: String(overtimeLog._id),
      description: `Approved overtime started: "${workDescription}"`,
      metadata: {
        overtimeSessionId: String(session._id),
        taskId,
        expectedDurationMinutes,
        overtimeStartTime: now.toISOString()
      }
    });
  } catch {
    /* audit failure never blocks overtime start */
  }

  return {
    decision: 'yes',
    session: updatedSession,
    timeLog: overtimeLog.toObject ? overtimeLog.toObject() : overtimeLog
  };
}

/**
 * Updates OvertimeSession with actual end time & total duration when an overtime TimeLog checks out.
 */
async function finalizeOvertimeOnCheckOut(req, completedLog, checkOutTime = new Date()) {
  if (!completedLog || completedLog.sessionType !== 'overtime' || !completedLog.overtimeSessionId) {
    return null;
  }
  const OvertimeSession = model(req, 'OvertimeSession');
  if (!OvertimeSession) return null;

  const tenantId = resolveTenantId(req);
  const session = await settle(
    OvertimeSession.findOne({ _id: String(completedLog.overtimeSessionId), tenantId })
  );
  // 3.79.0: one-shot — only a running overtime (status Approved = employee said Yes) is finished here.
  if (!session || session.status !== 'Approved') return null;

  const startMs = new Date(session.overtimeStartTime || completedLog.checkInTime || checkOutTime).getTime();
  const endMs = new Date(checkOutTime).getTime();
  const actualDurationMinutes = Math.max(1, Math.round(Math.max(60000, endMs - startMs) / 60000));

  const finished = await settle(
    OvertimeSession.findOneAndUpdate(
      { _id: session._id, tenantId, status: 'Approved' },
      {
        $set: {
          status: 'Completed',
          overtimeEndTime: checkOutTime,
          actualDurationMinutes,
          approvalStatus: 'Pending'
        }
      },
      { new: true }
    )
  );

  // 3.76.0: ask the project's reviewers to approve or reject (never the employee).
  if (finished) {
    try {
      const reviewers = (await reviewersOf(req, tenantId, finished.projectId)).filter((id) => id !== String(finished.userId));
      if (reviewers.length) {
        const Project = model(req, 'Project');
        const project = Project ? await settle(Project.findOne({ _id: String(finished.projectId), tenantId })) : null;
        const who = await personName(req, finished.userId);
        await require('./notification.service').notify(req, {
          type: 'overtime_review',
          title: 'Overtime waiting for approval',
          message: `${who}: ${actualDurationMinutes} min overtime on ${text((project && project.name) || 'Project', 80)} – ${text(finished.workDescription, 120)}`,
          link: `/tasks?overtimeReview=${String(finished._id)}`,
          linkLabel: 'Review',
          key: `overtime_review:${String(finished._id)}`,
          userIds: reviewers.slice(0, REVIEWER_LIMIT)
        });
      }
    } catch {
      /* the employee's check-out never fails because of the alert */
    }
  }
  return finished;
}

/* ---------------------------------------------------------------- 3.76.0: manager review */

const REVIEWER_ROLES = Object.freeze(['crm-manager', 'tenant-admin', 'admin', 'project-manager']);
const REVIEWER_LIMIT = 20;

async function personName(req, userId) {
  try {
    const u = await require('../utils/user.util').findCmsUserById(req, String(userId));
    return text((u && (u.displayName || u.username)) || '', 80) || 'A team member';
  } catch {
    return 'A team member';
  }
}

/** Workspace-wide reviewers (managers / admins by CRM role) for this tenant. */
async function staffReviewers(req, tenantId) {
  const Membership = model(req, 'TenantMembership');
  if (!Membership) return [];
  const rows = (await settle(Membership.find({ tenantId, role: { $in: [...REVIEWER_ROLES] }, status: { $ne: 'inactive' } }))) || [];
  return rows.map((r) => String(r.userId || '')).filter((id) => ID_RE.test(id));
}

/** Project reviewers: the project's assignees and members with role "lead". */
async function projectReviewers(req, tenantId, projectId) {
  const out = [];
  const Project = model(req, 'Project');
  const Member = model(req, 'ProjectMember');
  if (Project) {
    const p = await settle(Project.findOne({ _id: String(projectId), tenantId }));
    if (p) out.push(...[].concat(p.assignedTo || []).map(String));
  }
  if (Member) {
    const leads = (await settle(Member.find({ tenantId, projectId: String(projectId), role: 'lead', isDeleted: { $ne: true } }))) || [];
    out.push(...leads.map((l) => String(l.userId || '')));
  }
  return out.filter((id) => ID_RE.test(id));
}

async function reviewersOf(req, tenantId, projectId) {
  const staff = await staffReviewers(req, tenantId).catch(() => []);
  const project = await projectReviewers(req, tenantId, projectId).catch(() => []);
  return [...new Set([...project, ...staff])];
}

function isWorkspaceAdmin(req) {
  try {
    return Boolean(require('../utils/sales-access.util').isAdmin(req));
  } catch {
    return false;
  }
}

/** Can the signed-in user review overtime of this project? (Never their own — checked by the caller.) */
async function canReviewProject(req, tenantId, userId, projectId) {
  if (isWorkspaceAdmin(req)) return true;
  if ((await staffReviewers(req, tenantId)).includes(String(userId))) return true;
  return (await projectReviewers(req, tenantId, projectId)).includes(String(userId));
}

const REVIEW_STATUSES = ['Pending', 'Approved', 'Rejected'];

/**
 * Overtime the signed-in user can review: all projects for admins / managers, else the projects they lead.
 * Their own overtime is never listed.
 */
async function listReviews(req, { status = 'Pending' } = {}) {
  const OvertimeSession = model(req, 'OvertimeSession');
  if (!OvertimeSession) return { items: [], canReview: false };
  const tenantId = resolveTenantId(req);
  const userId = String(resolveUserId(req) || '');
  const wanted = REVIEW_STATUSES.includes(String(status)) ? String(status) : 'Pending';

  const everywhere = isWorkspaceAdmin(req) || (await staffReviewers(req, tenantId).catch(() => [])).includes(userId);
  const filter = { tenantId, approvalStatus: wanted, isDeleted: { $ne: true }, userId: { $ne: userId } };
  if (!everywhere) {
    const Project = model(req, 'Project');
    const Member = model(req, 'ProjectMember');
    const ids = new Set();
    if (Project) {
      for (const p of (await settle(Project.find({ tenantId, assignedTo: userId, isDeleted: { $ne: true } }))) || []) ids.add(String(p._id));
    }
    if (Member) {
      for (const m of (await settle(Member.find({ tenantId, userId, role: 'lead', isDeleted: { $ne: true } }))) || []) ids.add(String(m.projectId));
    }
    if (!ids.size) return { items: [], canReview: false };
    filter.projectId = { $in: [...ids] };
  }

  let q = OvertimeSession.find(filter);
  if (q && typeof q.sort === 'function') q = q.sort({ overtimeEndTime: -1 });
  if (q && typeof q.limit === 'function') q = q.limit(200);
  const rows = (await settle(q)) || [];

  const Project = model(req, 'Project');
  const Task = model(req, 'Task');
  const projectNames = new Map();
  const taskTitles = new Map();
  const people = new Map();
  const items = [];
  for (const s of rows) {
    const pid = String(s.projectId);
    if (!projectNames.has(pid) && Project) {
      const p = await settle(Project.findOne({ _id: pid, tenantId }));
      projectNames.set(pid, text((p && p.name) || 'Project', 80));
    }
    const tid = String(s.taskId || '');
    if (tid && !taskTitles.has(tid) && Task) {
      const t = await settle(Task.findOne({ _id: tid, tenantId }));
      taskTitles.set(tid, text((t && t.title) || 'Task', 120));
    }
    const uid = String(s.userId);
    if (!people.has(uid)) people.set(uid, await personName(req, uid));
    items.push({
      _id: String(s._id),
      userId: uid,
      employeeName: people.get(uid),
      projectId: pid,
      projectName: projectNames.get(pid) || 'Project',
      taskId: tid || null,
      taskTitle: taskTitles.get(tid) || '',
      workDescription: s.workDescription || '',
      expectedDurationMinutes: s.expectedDurationMinutes ?? null,
      overtimeStartTime: s.overtimeStartTime || null,
      overtimeEndTime: s.overtimeEndTime || null,
      actualDurationMinutes: Number(s.actualDurationMinutes || 0),
      approvalStatus: s.approvalStatus,
      autoStoppedAt: s.autoStoppedAt || null,
      reviewedAt: s.reviewedAt || null,
      reviewNote: s.reviewNote || ''
    });
  }
  return { items, canReview: true };
}

/**
 * Approve / reject a finished overtime (Pending only). Updates the overtime session AND its time log together.
 * Approved → counts as overtime. Rejected → the time log is kept (never deleted) but is not counted.
 */
async function reviewOvertime(req, sessionId, input = {}) {
  const OvertimeSession = model(req, 'OvertimeSession');
  const TimeLog = model(req, 'TimeLog');
  if (!OvertimeSession || !TimeLog) throw appError('Overtime service unavailable', 503);
  if (!ID_RE.test(String(sessionId || ''))) throw appError('Invalid overtime ID', 400);

  const tenantId = resolveTenantId(req);
  const userId = String(resolveUserId(req) || '');
  const decision = String(input.decision || '').trim().toLowerCase();
  if (decision !== 'approve' && decision !== 'reject') throw appError('decision must be "approve" or "reject"', 400);
  const note = String(input.note || '').trim();
  if (note.length > 1000) throw appError('Note cannot exceed 1000 characters.', 400);
  if (decision === 'reject' && !note) throw appError('Please give a reason for rejecting the overtime.', 400);

  const session = await settle(OvertimeSession.findOne({ _id: String(sessionId), tenantId, isDeleted: { $ne: true } }));
  if (!session) throw appError('Overtime not found', 404);
  if (String(session.userId) === userId) throw appError('You cannot approve or reject your own overtime.', 403, 'OVERTIME_OWN_REVIEW');
  if (!(await canReviewProject(req, tenantId, userId, session.projectId))) {
    throw appError('Only a project lead, manager or admin can review this overtime.', 403);
  }
  if (session.approvalStatus !== 'Pending') {
    throw appError(
      session.approvalStatus ? `This overtime is already ${String(session.approvalStatus).toLowerCase()}.` : 'This overtime has not finished yet.',
      409,
      'OVERTIME_NOT_PENDING'
    );
  }

  const now = new Date();
  const approved = decision === 'approve';
  const updated = await settle(
    OvertimeSession.findOneAndUpdate(
      { _id: session._id, tenantId, approvalStatus: 'Pending' },
      { $set: { approvalStatus: approved ? 'Approved' : 'Rejected', reviewedBy: userId, reviewedAt: now, reviewNote: note } },
      { new: true }
    )
  );
  if (!updated) throw appError('This overtime was already reviewed.', 409, 'OVERTIME_NOT_PENDING');

  if (session.overtimeTimeLogId) {
    await settle(
      TimeLog.findOneAndUpdate(
        { _id: String(session.overtimeTimeLogId), tenantId, sessionType: 'overtime' },
        {
          $set: approved
            ? { approvalStatus: 'Approved', approvedBy: userId, approvedAt: now, rejectionReason: '', updatedBy: userId }
            : { approvalStatus: 'Rejected', rejectedBy: userId, rejectedAt: now, rejectionReason: note, updatedBy: userId }
        },
        { new: true }
      )
    );
  }

  try {
    await AuditService.log(req, {
      action: approved ? 'overtime_approved' : 'overtime_rejected',
      module: 'time_log',
      recordId: String(session.overtimeTimeLogId || session._id),
      description: `Overtime ${approved ? 'approved' : 'rejected'} (${Number(session.actualDurationMinutes || 0)} min)`,
      metadata: { overtimeSessionId: String(session._id), employeeId: String(session.userId), minutes: Number(session.actualDurationMinutes || 0) }
    });
  } catch {
    /* audit failure never blocks the review */
  }

  try {
    await require('./notification.service').notify(req, {
      type: 'overtime_review',
      title: approved ? 'Overtime approved' : 'Overtime rejected',
      message: approved
        ? `Your ${Number(session.actualDurationMinutes || 0)} min overtime was approved.${note ? ` Note: ${text(note, 200)}` : ''}`
        : `Your ${Number(session.actualDurationMinutes || 0)} min overtime was rejected. Reason: ${text(note, 200)}`,
      link: '/tasks',
      linkLabel: 'Open Tasks',
      key: `overtime_reviewed:${String(session._id)}`,
      userIds: [String(session.userId)]
    });
  } catch {
    /* the decision is saved even if the alert fails */
  }

  return { session: updated };
}

/** One overtime for the review modal (same access rule as reviewOvertime). */
async function getReview(req, sessionId) {
  if (!ID_RE.test(String(sessionId || ''))) throw appError('Invalid overtime ID', 400);
  const { items } = await listReviews(req, { status: 'Pending' });
  const hit = items.find((i) => i._id === String(sessionId));
  if (hit) return hit;
  for (const status of ['Approved', 'Rejected']) {
    const more = await listReviews(req, { status });
    const found = more.items.find((i) => i._id === String(sessionId));
    if (found) return found;
  }
  throw appError('Overtime not found or you cannot review it.', 404);
}

module.exports = {
  checkEndedShiftsForTenant,
  expireUnansweredOvertimeForTenant,
  overtimeSweep,
  getPendingForUser,
  respondToOvertime,
  finalizeOvertimeOnCheckOut,
  stopRegularRunningTimer,
  listReviews,
  getReview,
  reviewOvertime,
  superviseRunningOvertimeForTenant,
  _internal: { reviewersOf, canReviewProject, overtimeLimits, autoStopAfterMinutes }
};
