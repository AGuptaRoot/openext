'use strict';

const { resolveTenantId, resolveUserId, isClientUser } = require('../utils/tenant.util');
const { isSuperAdminUser } = require('../middleware/permission.middleware');
const ShiftAlertsService = require('./shift-alerts.service');
const AuditService = require('./audit.service');

const ID_RE = /^[a-f0-9]{24}$/i;
const MANAGER_ROLES = Object.freeze(['crm-manager', 'tenant-admin', 'admin', 'project-manager']);
const MANAGER_NOTIFY_LIMIT = 20;

const settle = async (q) => (q && typeof q.lean === 'function' ? q.lean() : q);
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

function isManagerOrAdmin(req) {
  if (isClientUser(req)) return false;
  if (isSuperAdminUser(req) || Boolean(req?.user?.isAdmin)) return true;
  const role = String(
    (req && (req.tenantRole || (req.user && (req.user.crmRole || req.user.tenantRole)))) || ''
  ).trim().toLowerCase();
  return MANAGER_ROLES.includes(role);
}

async function resolveUserName(req, userId) {
  try {
    const u = await require('../utils/user.util').findCmsUserById(req, userId);
    return text((u && (u.displayName || u.username || u.email)) || '', 80) || String(userId);
  } catch {
    return String(userId);
  }
}

function formatDateTime(value, timeZone = 'Asia/Kolkata') {
  if (!value) return 'No deadline';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return 'No deadline';
  try {
    return d.toLocaleString('en-IN', {
      timeZone,
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }
}

/** CRM 3.81.0: the requested due date follows the task date rules (not in the past, within the project dates). */
async function assertRequestedDateAllowed(req, task, project, requestedDueDate) {
  const ProjectRules = require('./project-rules.service');
  if (!project || !ProjectRules.isRealProject(project)) return;
  const rules = await ProjectRules.loadRules(req);
  if (!rules.dates) return;
  ProjectRules.assertTaskDates({
    start: task.startDate,
    due: requestedDueDate,
    changed: { due: true, start: false },
    project,
    timeZone: rules.timeZone
  });
}

async function buildContextSnapshot(req, task, project, userId, requestedDueDate = null) {
  const tenantId = resolveTenantId(req);
  const ProjectMember = model(req, 'ProjectMember');
  const Task = model(req, 'Task');

  const settings = await require('./setting.service').getAll(req).catch(() => ({}));
  const timeZone = String((settings && (settings.timezone || settings.time_zone)) || 'Asia/Kolkata');

  // CRM 3.81.0: the project due date is `deadline` (was read as `endDate`, so the warning never showed); by day.
  const ProjectRules = require('./project-rules.service');
  const projectEndKey = project ? ProjectRules.dayKey(project.deadline || project.endDate, timeZone) : null;
  const requestedKey = requestedDueDate ? ProjectRules.dayKey(requestedDueDate, timeZone) : null;
  const afterProjectDeadline = Boolean(projectEndKey && requestedKey && requestedKey > projectEndKey);

  let shiftWindow = '';
  let withinShift = null;
  // CRM 3.82.0: the person's ONE shift (Shifts page → role default → old project shift). Saved with the request
  // when it is sent; older requests keep the snapshot they were saved with.
  void ProjectMember;
  const ShiftService = require('./shift.service');
  const effective = await ShiftService.effectiveShift(req, String(userId)).catch(() => null);
  const engine = ShiftService.engineShift(effective);
  if (engine) {
    shiftWindow = effective.label;
    if (requestedDueDate) {
      const { wallMinutes, shiftsAround } = ShiftAlertsService._internal;
      const reqWall = wallMinutes(new Date(requestedDueDate), timeZone);
      const shifts = shiftsAround(engine, reqWall);
      withinShift = shifts.some((s) => reqWall >= s.startWall && reqWall <= s.endWall);
    }
  }

  let activeTaskCount = 0;
  if (Task) {
    const openTasks = (await settle(
      Task.find({
        tenantId,
        assignedTo: String(userId),
        status: { $ne: 'Completed' },
        isDeleted: { $ne: true }
      })
    )) || [];
    activeTaskCount = openTasks.length;
  }

  return {
    projectEndDate: projectEndKey ? new Date(project.deadline || project.endDate).toISOString() : null,
    afterProjectDeadline,
    shiftWindow,
    withinShift,
    activeTaskCount,
    timeZone
  };
}

async function findManagersToNotify(req, project) {
  const tenantId = resolveTenantId(req);
  const ProjectMember = model(req, 'ProjectMember');
  const Membership = model(req, 'TenantMembership');
  const ids = [];

  if (project && Array.isArray(project.assignedTo)) {
    for (const id of project.assignedTo) ids.push(String(id));
  } else if (project && project.assignedTo) {
    ids.push(String(project.assignedTo));
  }

  if (ProjectMember && project) {
    const leads = (await settle(
      ProjectMember.find({
        tenantId,
        projectId: String(project._id),
        role: 'lead',
        isDeleted: { $ne: true }
      })
    )) || [];
    for (const l of leads) if (l.userId) ids.push(String(l.userId));
  }

  if (Membership) {
    const staff = (await settle(
      Membership.find({
        tenantId,
        role: { $in: [...MANAGER_ROLES] },
        status: { $ne: 'inactive' }
      })
    )) || [];
    for (const s of staff) if (s.userId) ids.push(String(s.userId));
  }

  return [...new Set(ids)].filter((id) => ID_RE.test(id)).slice(0, MANAGER_NOTIFY_LIMIT);
}

/**
 * Lists all due date change requests (history) for a task + current workload/shift/deadline context.
 */
async function listForTask(req, taskId) {
  if (!ID_RE.test(String(taskId || ''))) throw appError('Invalid task ID', 400);
  const tenantId = resolveTenantId(req);
  const userId = resolveUserId(req);
  const Task = model(req, 'Task');
  const Project = model(req, 'Project');
  const ReqModel = model(req, 'TaskDueDateRequest');
  if (!Task || !ReqModel) throw appError('Task service unavailable', 503);

  const task = await settle(Task.findOne({ _id: String(taskId), tenantId, isDeleted: { $ne: true } }));
  if (!task) throw appError('Task not found', 404);

  const project = Project
    ? await settle(Project.findOne({ _id: String(task.projectId), tenantId, isDeleted: { $ne: true } }))
    : null;

  const items = (await settle(
    ReqModel.find({ tenantId, taskId: String(taskId), isDeleted: { $ne: true } }).sort({ createdAt: -1 })
  )) || [];

  const targetUserId = task.assignedTo || userId;
  const context = await buildContextSnapshot(req, task, project, targetUserId, null);

  return {
    items: items.map((r) => ({ ...r, _id: String(r._id) })),
    context
  };
}

/**
 * Employee submits a request to change a task's due date & time.
 */
async function createRequest(req, taskId, input = {}) {
  if (isClientUser(req)) throw appError('Clients cannot request task due date changes', 403);
  if (isManagerOrAdmin(req)) {
    throw appError('Admins and Project Managers can edit task deadlines directly and review employee requests.', 403);
  }
  if (!ID_RE.test(String(taskId || ''))) throw appError('Invalid task ID', 400);

  const tenantId = resolveTenantId(req);
  const userId = resolveUserId(req);
  const Task = model(req, 'Task');
  const Project = model(req, 'Project');
  const ReqModel = model(req, 'TaskDueDateRequest');
  if (!Task || !ReqModel) throw appError('Due date request service unavailable', 503);

  const task = await settle(Task.findOne({ _id: String(taskId), tenantId, isDeleted: { $ne: true } }));
  if (!task) throw appError('Task not found', 404);

  const isAssignee = String(task.assignedTo || '').trim() === String(userId).trim();
  if (!isAssignee && !isManagerOrAdmin(req)) {
    throw appError('Only the assigned employee or a project manager can request a due date change.', 403);
  }

  const rawDue = input.requestedDueDate;
  const requestedDueDate = rawDue ? new Date(rawDue) : null;
  if (!requestedDueDate || Number.isNaN(requestedDueDate.getTime())) {
    throw appError('A valid requested due date and time is required.', 400);
  }

  const reason = String(input.reason || '').trim();
  if (!reason) {
    throw appError('Reason for changing the deadline is required.', 400);
  }
  if (reason.length > 2000) {
    throw appError('Reason cannot exceed 2000 characters.', 400);
  }

  const existingPending = await settle(
    ReqModel.findOne({ tenantId, taskId: String(taskId), status: 'Pending', isDeleted: { $ne: true } })
  );
  if (existingPending) {
    throw appError('A pending due date change request already exists for this task.', 409, 'PENDING_REQUEST_EXISTS');
  }

  const project = Project
    ? await settle(Project.findOne({ _id: String(task.projectId), tenantId, isDeleted: { $ne: true } }))
    : null;

  await assertRequestedDateAllowed(req, task, project, rawDue);

  const requestedByName = await resolveUserName(req, userId);
  const contextSnapshot = await buildContextSnapshot(req, task, project, userId, requestedDueDate);

  let created;
  try {
    created = await ReqModel.create({
      tenantId,
      taskId: String(task._id),
      projectId: String(task.projectId),
      requestedBy: String(userId),
      requestedByName,
      oldDueDate: task.dueDate ? new Date(task.dueDate) : null,
      requestedDueDate,
      reason,
      status: 'Pending',
      contextSnapshot
    });
  } catch (err) {
    if (err && (err.code === 11000 || /duplicate/i.test(String(err.message)))) {
      throw appError('A pending due date change request already exists for this task.', 409, 'PENDING_REQUEST_EXISTS');
    }
    throw err;
  }

  const doc = created.toObject ? created.toObject() : created;

  // Notify Admins, Project Managers, task creator/assigner, and the task's assigned person
  try {
    const formattedNew = formatDateTime(requestedDueDate, contextSnapshot.timeZone);
    const managerList = await findManagersToNotify(req, project);
    if (task.createdBy && ID_RE.test(String(task.createdBy))) {
      managerList.push(String(task.createdBy));
    }
    const recipients = [...new Set(managerList)].filter((id) => id !== String(userId));
    const notifyFn = require('./notification.service').notify;

    if (recipients.length) {
      await notifyFn(req, {
        type: 'due_date_change',
        title: 'Task Due Date Change Request',
        message: `${requestedByName} requested to move "${text(task.title, 80)}" to ${formattedNew}. Reason: ${text(reason, 120)}`,
        link: `/tasks/${String(task._id)}`,
        linkLabel: 'Review Request',
        key: `due_date_req:${String(doc._id)}`,
        userIds: recipients
      });
    }

    const assignedId = String(task.assignedTo || '').trim();
    if (ID_RE.test(assignedId)) {
      if (assignedId === String(userId)) {
        await notifyFn(req, {
          type: 'due_date_change',
          title: 'Due Date Change Request Submitted',
          message: `Your request to move "${text(task.title, 80)}" to ${formattedNew} has been sent for manager approval.`,
          link: `/tasks/${String(task._id)}`,
          linkLabel: 'View Task',
          key: `due_date_req_emp:${String(doc._id)}`,
          userIds: [assignedId]
        });
      } else if (!recipients.includes(assignedId)) {
        await notifyFn(req, {
          type: 'due_date_change',
          title: 'Task Due Date Change Request',
          message: `${requestedByName} requested to move "${text(task.title, 80)}" to ${formattedNew}. Reason: ${text(reason, 120)}`,
          link: `/tasks/${String(task._id)}`,
          linkLabel: 'View Task',
          key: `due_date_req:${String(doc._id)}`,
          userIds: [assignedId]
        });
      }
    }
  } catch {
    /* notification failure never blocks request creation */
  }

  try {
    await AuditService.log(req, {
      action: 'due_date_change_requested',
      module: 'task',
      recordId: String(task._id),
      description: `Due date change requested to ${requestedDueDate.toISOString()} (${reason})`,
      metadata: { requestId: String(doc._id), oldDueDate: task.dueDate, requestedDueDate }
    });
  } catch {
    /* ignore audit failure */
  }

  return { ...doc, _id: String(doc._id) };
}

/**
 * Admin or Project Manager approves or rejects a pending due date change request.
 */
async function reviewRequest(req, requestId, input = {}) {
  if (!isManagerOrAdmin(req)) {
    throw appError('Only authorized Admins or Project Managers can approve or reject due date change requests.', 403);
  }
  if (!ID_RE.test(String(requestId || ''))) throw appError('Invalid request ID', 400);

  const decision = String(input.decision || '').trim().toLowerCase();
  if (decision !== 'approve' && decision !== 'reject') {
    throw appError('decision must be "approve" or "reject"', 400);
  }

  const decisionNote = String(input.decisionNote || '').trim().slice(0, 1000);
  const tenantId = resolveTenantId(req);
  const reviewerId = resolveUserId(req);
  const ReqModel = model(req, 'TaskDueDateRequest');
  const Task = model(req, 'Task');
  if (!ReqModel || !Task) throw appError('Task service unavailable', 503);

  const existing = await settle(
    ReqModel.findOne({ _id: String(requestId), tenantId, isDeleted: { $ne: true } })
  );
  if (!existing) throw appError('Due date change request not found', 404);
  if (existing.status !== 'Pending') {
    throw appError(`This request has already been ${existing.status.toLowerCase()}.`, 409);
  }

  const nextStatus = decision === 'approve' ? 'Approved' : 'Rejected';
  if (nextStatus === 'Approved') {
    // CRM 3.81.0: re-check against the project as it is NOW (its due date may have moved since the request).
    const task = await settle(Task.findOne({ _id: String(existing.taskId), tenantId, isDeleted: { $ne: true } }));
    const Project = model(req, 'Project');
    const project = task && Project
      ? await settle(Project.findOne({ _id: String(task.projectId), tenantId, isDeleted: { $ne: true } }))
      : null;
    if (task) await assertRequestedDateAllowed(req, task, project, existing.requestedDueDate);
  }
  const now = new Date();
  const reviewedByName = await resolveUserName(req, reviewerId);

  const updatedReq = await settle(
    ReqModel.findOneAndUpdate(
      { _id: existing._id, tenantId, status: 'Pending' },
      {
        $set: {
          status: nextStatus,
          reviewedBy: String(reviewerId),
          reviewedByName,
          reviewedAt: now,
          decisionNote
        }
      },
      { new: true }
    )
  );
  if (!updatedReq) {
    throw appError('Request was already reviewed.', 409);
  }

  let updatedTask = await settle(Task.findOne({ _id: String(existing.taskId), tenantId, isDeleted: { $ne: true } }));

  if (nextStatus === 'Approved' && updatedTask) {
    updatedTask = await settle(
      Task.findOneAndUpdate(
        { _id: String(existing.taskId), tenantId, isDeleted: { $ne: true } },
        { $set: { dueDate: new Date(existing.requestedDueDate), updatedBy: String(reviewerId) } },
        { new: true }
      )
    );
  }

  // Notify requesting employee
  try {
    if (ID_RE.test(String(existing.requestedBy))) {
      const settings = await require('./setting.service').getAll(req).catch(() => ({}));
      const timeZone = String((settings && (settings.timezone || settings.time_zone)) || 'Asia/Kolkata');
      const taskTitle = text(updatedTask && updatedTask.title, 80) || 'Task';
      const formattedDue = formatDateTime(
        nextStatus === 'Approved' ? existing.requestedDueDate : existing.oldDueDate,
        timeZone
      );
      await require('./notification.service').notify(req, {
        type: 'due_date_change',
        title: `Due Date Change ${nextStatus}`,
        message:
          nextStatus === 'Approved'
            ? `${reviewedByName} approved your deadline change for "${taskTitle}". New deadline: ${formattedDue}.`
            : `${reviewedByName} rejected your deadline change for "${taskTitle}". Deadline remains ${formattedDue}.${decisionNote ? ` Note: ${text(decisionNote, 100)}` : ''}`,
        link: `/tasks/${String(existing.taskId)}`,
        linkLabel: 'Open Task',
        key: `due_date_decision:${String(existing._id)}`,
        userIds: [String(existing.requestedBy)]
      });
    }
  } catch {
    /* notification failure never blocks review */
  }

  try {
    await AuditService.log(req, {
      action: nextStatus === 'Approved' ? 'due_date_change_approved' : 'due_date_change_rejected',
      module: 'task',
      recordId: String(existing.taskId),
      description: `Due date change request ${nextStatus.toLowerCase()} by ${reviewedByName}`,
      metadata: {
        requestId: String(existing._id),
        oldDueDate: existing.oldDueDate,
        requestedDueDate: existing.requestedDueDate,
        decisionNote
      }
    });
  } catch {
    /* ignore audit failure */
  }

  return {
    request: { ...updatedReq, _id: String(updatedReq._id) },
    task: updatedTask ? { ...updatedTask, _id: String(updatedTask._id) } : null
  };
}

module.exports = {
  isManagerOrAdmin,
  listForTask,
  createRequest,
  reviewRequest,
  buildContextSnapshot
};
