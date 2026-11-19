import { supabase } from "../../utils/supabase.js";
import { GuestRequestService } from "./guest-request.service.js";
import { hkModel } from "../../models/housekeeping/index.js";
import { AppError, ConflictError, NotFoundError } from "../../errors/index.js";
import {
  enrichHkTask,
  enrichHkTasks,
  buildHkTaskSchedulePayload,
  parseHkTaskScheduleInput,
  persistHkTaskRow,
  resolveHkTaskAssignee,
  resolveHkTaskAssigneeLabel,
  resolveHkTaskId,
  resolveRoomIdForTask,
  sanitizeHkTaskInput,
  validateHkTaskScheduleNotInPast,
  type HkTaskScheduleInput,
} from "./hk-task-enrich.js";
import { persistHkRoomRow, resolveHkRoomId } from "./hk-room-enrich.js";
import { throwIfRlsError } from "../../utils/db-errors.js";
import { getActivePropertyId } from "../../utils/request-context.js";
import { ReservationService } from "../front-office/reservation.service.js";
import { ReservationStatus } from "../../constants/front-office.js";
import {
  normalizeHkTaskPriority,
  normalizeHkTaskStatus,
  normalizeHkTaskType,
  type HkTask,
  type HkTaskStatus,
} from "../../types/housekeeping.js";

const ACTIVE_STATUSES: HkTaskStatus[] = [
  "PENDING",
  "ASSIGNED",
  "IN_PROGRESS",
  "PENDING_INSPECTION",
];

async function applySchedulePatch(
  taskId: string,
  schedule: HkTaskScheduleInput,
): Promise<void> {
  const payload = buildHkTaskSchedulePayload(schedule);
  if (!Object.keys(payload).length) return;
  await hkModel.update<HkTask>(hkModel.tables.tasks, taskId, payload);
}

async function getTaskOrThrow(id: string): Promise<HkTask> {
  const row = await hkModel.get<HkTask>(hkModel.tables.tasks, id);
  if (!row) throw new NotFoundError("Task not found");
  return row;
}

async function syncHkRoomForTask(
  roomId: string,
  patch: Record<string, unknown>,
  staffLabels?: { assigned?: string; inspected?: string },
): Promise<void> {
  const hkRoomId = await resolveHkRoomId(roomId);
  if (hkRoomId) {
    await persistHkRoomRow(
      patch,
      { mode: "update", id: hkRoomId },
      staffLabels,
    );
    return;
  }

  await persistHkRoomRow(
    {
      roomId,
      status: patch.status ?? "DIRTY",
      ...patch,
    },
    { mode: "create" },
    staffLabels,
  );
}

async function appendHistory(entry: {
  user: string;
  category: string;
  action: string;
  room?: string;
  details: string;
}) {
  await hkModel.create(hkModel.tables.history, {
    id: hkModel.newId("H"),
    timestamp: new Date().toISOString(),
    ...entry,
  });
}

export const HkTaskService = {
  async list(filters: {
    status?: string;
    roomId?: string;
    bookingId?: string;
    taskType?: string;
  } = {}): Promise<HkTask[]> {
    const queryFilters: Record<string, string | undefined> = {};
    if (filters.status) queryFilters.status = normalizeHkTaskStatus(filters.status);
    if (filters.taskType) queryFilters.task_type = normalizeHkTaskType(filters.taskType);

    let rows = await hkModel.list<HkTask>(hkModel.tables.tasks, {
      filters: queryFilters,
      orderBy: "created_at",
      ascending: false,
    });

    if (filters.roomId) {
      const roomId = (await resolveRoomIdForTask(filters.roomId)) ?? filters.roomId;
      rows = rows.filter((r) => String(r.roomId) === roomId);
    }
    if (filters.bookingId) {
      rows = rows.filter((r) => String(r.bookingId) === filters.bookingId);
    }

    return enrichHkTasks(rows);
  },

  async get(id: string): Promise<HkTask> {
    const resolved = await resolveHkTaskId(id);
    if (!resolved) throw new NotFoundError("Task not found");
    return enrichHkTask(await getTaskOrThrow(resolved));
  },

  async findActiveForRoom(roomKey: string): Promise<HkTask | null> {
    const roomId = await resolveRoomIdForTask(roomKey);
    if (!roomId) return null;

    const { data, error } = await supabase
      .from(hkModel.tables.tasks)
      .select("*")
      .eq("room_id", roomId)
      .in("status", ACTIVE_STATUSES)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) throw new AppError(error.message);
    if (!data) return null;
    const row = data as Record<string, unknown>;
    const task: HkTask = {
      id: String(row.id),
      taskNumber: row.task_number as string | undefined,
      roomId: String(row.room_id),
      bookingId: row.booking_id as string | null | undefined,
      taskType: normalizeHkTaskType(row.task_type),
      status: normalizeHkTaskStatus(row.status),
      assignedTo: row.assigned_to as string | null | undefined,
      assignedStaffIds: row.assigned_staff_ids as string[] | null | undefined,
      createdBy: row.created_by as string | null | undefined,
      priority: normalizeHkTaskPriority(row.priority),
      notes: row.notes as string | null | undefined,
      assignedAt: row.assigned_at as string | null | undefined,
      startedAt: row.started_at as string | null | undefined,
      completedAt: row.completed_at as string | null | undefined,
      approvedAt: row.approved_at as string | null | undefined,
      approvedBy: row.approved_by as string | null | undefined,
      createdAt: row.created_at as string | undefined,
      updatedAt: row.updated_at as string | undefined,
    };
    return enrichHkTask(task);
  },

  async create(input: Record<string, unknown>): Promise<HkTask> {
    let body = sanitizeHkTaskInput(input);
    const schedule = parseHkTaskScheduleInput(input);
    const roomKey = String(body.roomId ?? "").trim();
    if (!roomKey) throw new AppError("roomId is required", 400);

    const roomId = (await resolveRoomIdForTask(roomKey)) ?? roomKey;
    body.roomId = roomId;
    if (!body.id) body.id = hkModel.newId();
    if (!body.taskType) body.taskType = "REGULAR_CLEANING";
    body.taskType = normalizeHkTaskType(body.taskType);
    if (!body.status) body.status = "PENDING";
    body.status = normalizeHkTaskStatus(body.status);
    if (!body.priority) body.priority = "MEDIUM";
    body.priority = normalizeHkTaskPriority(body.priority);

    if (body.bookingId === "") body.bookingId = null;
    if (body.requestId === "") body.requestId = null;

    if (body.bookingId) {
      const current = await ReservationService.findCurrentForRoom(roomKey);
      const isActiveInHouse =
        current &&
        String(current.id) === String(body.bookingId) &&
        (current.status === ReservationStatus.CHECKED_IN ||
          current.status === ReservationStatus.IN_HOUSE);
      if (!isActiveInHouse) {
        body.bookingId = null;
      }
    }

    const scheduleError = validateHkTaskScheduleNotInPast(schedule);
    if (scheduleError) throw new AppError(scheduleError, 400);

    Object.assign(body, buildHkTaskSchedulePayload(schedule));

    const propertyId = getActivePropertyId();
    if (propertyId) {
      const created = await persistHkTaskRow(body, { mode: "create" });
      if (body.status === "PENDING" && body.taskType !== "INSPECTION") {
        await syncHkRoomForTask(roomId, { status: "DIRTY" });
      }
      if (body.requestId) await GuestRequestService.syncFromTask(String(body.requestId), "CREATED");
      return enrichHkTask(created);
    }

    let row: HkTask;

    const { data: rpcId, error: rpcError } = await supabase.rpc("hk_create_task", {
      p_room_id: roomId,
      p_booking_id: (body.bookingId as string | null | undefined) ?? null,
      p_task_type: body.taskType,
      p_status: body.status,
      p_priority: body.priority,
      p_notes: (body.notes as string | null | undefined) ?? null,
      p_assigned_to: (body.assignedTo as string | null | undefined) ?? null,
      p_created_by: (body.createdBy as string | null | undefined) ?? null,
    });

    if (!rpcError && rpcId) {
      await applySchedulePatch(String(rpcId), schedule);
      row = await this.get(String(rpcId));
    } else if (
      rpcError &&
      /hk_create_task|Could not find the function/i.test(rpcError.message)
    ) {
      row = await enrichHkTask(
        await hkModel.create<HkTask>(hkModel.tables.tasks, body),
      );
      if (body.status === "PENDING" && body.taskType !== "INSPECTION") {
        await syncHkRoomForTask(roomId, { status: "DIRTY" });
      }
      if (body.requestId) await GuestRequestService.syncFromTask(String(body.requestId), "CREATED");
      return row;
    } else if (rpcError) {
      throwIfRlsError(rpcError.message);
    } else {
      row = await enrichHkTask(
        await hkModel.create<HkTask>(hkModel.tables.tasks, body),
      );
    }

    if (body.requestId) await GuestRequestService.syncFromTask(String(body.requestId), "CREATED");
    return row;
  },

  /** Called from checkout fallback when RPC is unavailable. */
  async onCheckout(options: {
    roomId: string;
    bookingId: string;
    notes?: string;
    createdBy?: string;
  }): Promise<HkTask | null> {
    const roomId =
      (await resolveRoomIdForTask(options.roomId)) ?? options.roomId;
    if (!roomId) return null;

    const { data, error } = await supabase.rpc("hk_create_checkout_task", {
      p_room_id: roomId,
      p_booking_id: options.bookingId,
      p_notes: options.notes ?? null,
      p_created_by: options.createdBy ?? null,
    });

    if (error) {
      if (/hk_create_checkout_task|Could not find the function/i.test(error.message)) {
        await syncHkRoomForTask(roomId, { status: "DIRTY" });
        return this.create({
          roomId,
          bookingId: options.bookingId,
          taskType: "CHECKOUT_CLEANING",
          status: "PENDING",
          priority: "HIGH",
          notes: options.notes ?? "Auto-created on guest checkout",
          createdBy: options.createdBy,
        });
      }
      throw new AppError(error.message);
    }

    const taskId = data ? String(data) : null;
    if (!taskId) return null;
    return this.get(taskId);
  },

  /**
   * Create + assign + start in one write path (single room sync / enrich / history).
   * Used by HK Console "Create & Start" to avoid 3 sequential HTTP round-trips.
   */
  async createAndStart(input: Record<string, unknown>): Promise<HkTask> {
    const rawAssignees = [
      ...new Set(
        (
          (Array.isArray(input.assignedStaffIds)
            ? input.assignedStaffIds
            : Array.isArray(input.assignedTo)
              ? input.assignedTo
              : [input.assignedStaffIds ?? input.assignedTo ?? input.assignedStaff]
          ) as unknown[]
        )
          .map((a) => String(a ?? "").trim())
          .filter(Boolean),
      ),
    ];
    if (!rawAssignees.length) {
      throw new AppError("Assign at least one housekeeper to start cleaning", 400);
    }

    let body = sanitizeHkTaskInput(input);
    const schedule = parseHkTaskScheduleInput(input);
    const roomKey = String(body.roomId ?? "").trim();
    if (!roomKey) throw new AppError("roomId is required", 400);

    const roomId = (await resolveRoomIdForTask(roomKey)) ?? roomKey;
    body.roomId = roomId;
    if (!body.id) body.id = hkModel.newId();
    body.taskType = normalizeHkTaskType(body.taskType ?? "REGULAR_CLEANING");
    body.priority = normalizeHkTaskPriority(body.priority ?? "MEDIUM");
    if (body.bookingId === "") body.bookingId = null;
    if (body.requestId === "") body.requestId = null;

    const scheduleError = validateHkTaskScheduleNotInPast(schedule);
    if (scheduleError) throw new AppError(scheduleError, 400);
    Object.assign(body, buildHkTaskSchedulePayload(schedule));

    const resolvedIds = (
      await Promise.all(rawAssignees.map((raw) => resolveHkTaskAssignee(raw)))
    ).filter((v): v is string => Boolean(v));
    const labels = await Promise.all(
      rawAssignees.map(async (raw) => (await resolveHkTaskAssigneeLabel(raw)) || raw),
    );
    if (!resolvedIds.length) {
      throw new AppError("Assign at least one housekeeper to start cleaning", 400);
    }

    const now = new Date().toISOString();
    const assigneeLabel = labels.join(", ");
    const resolvedAssignee = resolvedIds[0] ?? null;

    body.status = "IN_PROGRESS";
    body.assignedTo = resolvedAssignee;
    body.assignedStaffIds = resolvedIds;
    body.assignedAt = now;
    body.startedAt = now;

    let saved: HkTask;
    try {
      saved = await persistHkTaskRow(
        body,
        { mode: "create" },
        { assigned: assigneeLabel || undefined },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/assigned_staff_ids/i.test(message)) throw error;
      delete body.assignedStaffIds;
      saved = await persistHkTaskRow(
        body,
        { mode: "create" },
        { assigned: assigneeLabel || undefined },
      );
    }

    await syncHkRoomForTask(
      roomId,
      {
        status: "INSPECTING",
        assignedTo: resolvedAssignee,
      },
      { assigned: assigneeLabel || undefined },
    );

    if (body.requestId) {
      await GuestRequestService.syncFromTask(String(body.requestId), "CREATED");
    }

    const row = await enrichHkTask(saved);

    await appendHistory({
      user: assigneeLabel || String(resolvedAssignee ?? "Housekeeper"),
      category: "Cleaning",
      action: "Task started",
      room: row.roomNo ?? roomId,
      details: `${row.taskNumber ?? saved.id} created and started`,
    });

    return row;
  },

  async assign(id: string, assignees: string | string[]): Promise<HkTask> {
    const resolved = await resolveHkTaskId(id);
    if (!resolved) throw new NotFoundError("Task not found");
    const existing = await getTaskOrThrow(resolved);

    if (!["PENDING", "ASSIGNED"].includes(existing.status)) {
      throw new ConflictError(`Cannot assign task in status ${existing.status}`);
    }

    const rawList = [
      ...new Set(
        (Array.isArray(assignees) ? assignees : [assignees])
          .map((a) => String(a ?? "").trim())
          .filter(Boolean),
      ),
    ];
    if (!rawList.length) throw new AppError("Select at least one staff member", 400);

    const resolvedIds = (
      await Promise.all(rawList.map((raw) => resolveHkTaskAssignee(raw)))
    ).filter((v): v is string => Boolean(v));
    const labels = await Promise.all(
      rawList.map(async (raw) => (await resolveHkTaskAssigneeLabel(raw)) || raw),
    );
    const assigneeLabel = labels.join(", ");
    const resolvedAssignee = resolvedIds[0] ?? null;

    const now = new Date().toISOString();
    const payload: Record<string, unknown> = {
      status: "ASSIGNED",
      assignedTo: resolvedAssignee,
      assignedStaffIds: resolvedIds,
      assignedAt: now,
    };
    let saved: HkTask;
    try {
      saved = await persistHkTaskRow(
        payload,
        { mode: "update", id: resolved },
        { assigned: assigneeLabel || undefined },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/assigned_staff_ids/i.test(message)) throw error;
      delete payload.assignedStaffIds;
      saved = await persistHkTaskRow(
        payload,
        { mode: "update", id: resolved },
        { assigned: assigneeLabel || undefined },
      );
    }
    const row = await enrichHkTask(saved);

    await syncHkRoomForTask(
      existing.roomId,
      {
        status: "DIRTY",
        assignedTo: resolvedAssignee,
      },
      { assigned: assigneeLabel || undefined },
    );

    await appendHistory({
      user: assigneeLabel,
      category: "Cleaning",
      action: "Task assigned",
      room: row.roomNo ?? existing.roomId,
      details: `${row.taskNumber ?? resolved} assigned`,
    });

    return row;
  },

  async start(id: string): Promise<HkTask> {
    const resolved = await resolveHkTaskId(id);
    if (!resolved) throw new NotFoundError("Task not found");
    const existing = await getTaskOrThrow(resolved);

    if (!["PENDING", "ASSIGNED"].includes(existing.status)) {
      throw new ConflictError(`Cannot start task in status ${existing.status}`);
    }

    const now = new Date().toISOString();
    const patch: Record<string, unknown> = {
      status: "IN_PROGRESS",
      startedAt: now,
    };
    if (!existing.assignedAt && existing.assignedTo) {
      patch.assignedAt = now;
    }

    const row = await enrichHkTask(
      await hkModel.update<HkTask>(hkModel.tables.tasks, resolved, patch),
    );

    const assigneeLabel = existing.assignedTo
      ? (await resolveHkTaskAssigneeLabel(existing.assignedTo)) ||
        row.assignedToName
      : undefined;

    await syncHkRoomForTask(
      existing.roomId,
      {
        status: "INSPECTING",
        assignedTo: existing.assignedTo ?? null,
      },
      assigneeLabel ? { assigned: assigneeLabel } : undefined,
    );

    await appendHistory({
      user: String(existing.assignedTo ?? "Housekeeper"),
      category: "Cleaning",
      action: "Task started",
      room: row.roomNo ?? existing.roomId,
      details: `${row.taskNumber ?? resolved} in progress`,
    });

    return row;
  },

  async complete(id: string, notes?: string): Promise<HkTask> {
    const resolved = await resolveHkTaskId(id);
    if (!resolved) throw new NotFoundError("Task not found");
    const existing = await getTaskOrThrow(resolved);

    if (existing.status !== "IN_PROGRESS") {
      throw new ConflictError(`Cannot complete task in status ${existing.status}`);
    }

    const now = new Date().toISOString();
    const row = await enrichHkTask(
      await hkModel.update<HkTask>(hkModel.tables.tasks, resolved, {
        status: "PENDING_INSPECTION",
        completedAt: now,
        notes: notes ?? existing.notes,
      }),
    );

    await syncHkRoomForTask(existing.roomId, {
      status: "CLEAN",
      lastCleanedAt: now,
    });

    if (existing.requestId) await GuestRequestService.syncFromTask(String(existing.requestId), "COMPLETED");

    await appendHistory({
      user: String(existing.assignedTo ?? "Housekeeper"),
      category: "Cleaning",
      action: "Task completed",
      room: row.roomNo ?? existing.roomId,
      details: `${row.taskNumber ?? resolved} pending inspection`,
    });

    return row;
  },

  async approve(id: string, approvedBy: string): Promise<HkTask> {
    const resolved = await resolveHkTaskId(id);
    if (!resolved) throw new NotFoundError("Task not found");
    const existing = await getTaskOrThrow(resolved);

    if (
      existing.status !== "PENDING_INSPECTION" &&
      existing.status !== "COMPLETED"
    ) {
      throw new ConflictError(`Cannot approve task in status ${existing.status}`);
    }

    const approverRaw = approvedBy.trim();
    const approverLabel =
      (await resolveHkTaskAssigneeLabel(approverRaw)) || approverRaw;
    const resolvedApprover = approverRaw
      ? await resolveHkTaskAssignee(approverRaw)
      : null;

    const now = new Date().toISOString();
    const row = await enrichHkTask(
      await persistHkTaskRow(
        {
          status: "APPROVED",
          approvedAt: now,
          approvedBy: resolvedApprover,
        },
        { mode: "update", id: resolved },
        { approved: approverLabel || undefined },
      ),
    );

    await syncHkRoomForTask(
      existing.roomId,
      {
        status: "INSPECTED",
        lastInspectedAt: now,
        inspectedBy: resolvedApprover,
        assignedTo: null,
      },
      { inspected: approverLabel || undefined },
    );

    await appendHistory({
      user: approverLabel || approvedBy,
      category: "Inspection",
      action: "Task approved",
      room: row.roomNo ?? existing.roomId,
      details: `${row.taskNumber ?? resolved} approved — room clean`,
    });

    return row;
  },

  async cancel(id: string, notes?: string): Promise<HkTask> {
    const resolved = await resolveHkTaskId(id);
    if (!resolved) throw new NotFoundError("Task not found");
    const existing = await getTaskOrThrow(resolved);

    if (existing.status === "APPROVED") {
      throw new ConflictError("Cannot cancel an approved task");
    }

    const cancelled = await enrichHkTask(
      await hkModel.update<HkTask>(hkModel.tables.tasks, resolved, {
        status: "CANCELLED",
        notes: notes ?? existing.notes,
      }),
    );
    if (existing.requestId) await GuestRequestService.syncFromTask(String(existing.requestId), "CANCELLED");
    return cancelled;
  },
};
