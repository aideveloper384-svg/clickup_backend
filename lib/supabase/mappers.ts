import type {
  List,
  Space,
  Task,
  User,
  UserAssociation,
  Workspace,
} from "@/app/server-actions/types";
import { Role } from "@/app/server-actions/types";
import { TaskPriority, TaskStatus } from "@/app/(dashboard)/[id]/home/types";
import { toDateOrNull, toTimestamp } from "@/lib/timestamp";

type Row = Record<string, unknown>;

const DEFAULT_FILTERS_STATE: Space["filtersState"] = {
  isOpen: false,
  searchQuery: "",
  assignedToMe: false,
  assignedTo: [],
  statuses: [],
};

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asBoolean(value: unknown): boolean {
  return value === true;
}

function asDateString(value: unknown): string {
  const date = toDateOrNull(value as string | Date | null | undefined);
  return date ? date.toISOString() : new Date(0).toISOString();
}

function toRole(value: unknown): Role {
  switch (String(value).toUpperCase()) {
    case "ADMIN":
      return Role.admin;
    case "GUEST":
      return Role.guest;
    default:
      return Role.member;
  }
}

export function roleToDb(role: Role | string): "ADMIN" | "MEMBER" | "GUEST" {
  const normalized = String(role).toUpperCase();
  if (normalized === "ADMIN" || normalized === "Admin") return "ADMIN";
  if (normalized === "GUEST" || normalized === "Guest") return "GUEST";
  return "MEMBER";
}

export function statusToDb(status: TaskStatus | string): string {
  switch (status) {
    case TaskStatus.inProgress:
      return "in_progress";
    case TaskStatus.completed:
      return "completed";
    case TaskStatus.todo:
    default:
      return "todo";
  }
}

export function priorityToDb(priority: TaskPriority | string): string {
  const value = String(priority);
  if (value === TaskPriority.urgent) return "urgent";
  if (value === TaskPriority.high) return "high";
  if (value === TaskPriority.normal) return "normal";
  if (value === TaskPriority.low) return "low";
  return "";
}

export function statusFromDb(value: unknown): TaskStatus {
  switch (String(value)) {
    case "in_progress":
      return TaskStatus.inProgress;
    case "completed":
      return TaskStatus.completed;
    default:
      return TaskStatus.todo;
  }
}

export function priorityFromDb(value: unknown): TaskPriority {
  switch (String(value)) {
    case "urgent":
      return TaskPriority.urgent;
    case "high":
      return TaskPriority.high;
    case "normal":
      return TaskPriority.normal;
    case "low":
      return TaskPriority.low;
    default:
      return TaskPriority.none;
  }
}

/** Minutes are the canonical Postgres representation of a time estimate. */
export function minutesToLegacyDate(value: unknown): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  return new Date(minutes * 60 * 1000);
}

export function legacyDateToMinutes(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return Math.max(0, Math.round(value.getTime() / 60_000));
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : null;
}

export function mapProfile(row: Row): User {
  return {
    id: asString(row.id),
    signUpFullName: asString(row.full_name, "Unregistered"),
    signUpEmail: asString(row.email).toLowerCase(),
    activeWorkspace: asString(row.active_workspace_id),
    lastActive: toTimestamp(
      (row.updated_at ?? row.created_at) as string | Date | null | undefined
    ),
    userId: asString(row.id),
  };
}

export function mapWorkspace(row: Row): Workspace {
  return {
    id: asString(row.id),
    name: asString(row.name, "Workspace"),
    createdAt: asDateString(row.created_at),
    description: asString(row.description),
  };
}

export function mapSpace(row: Row): Space {
  return {
    id: asString(row.id),
    createdAt: asDateString(row.created_at),
    name: asString(row.name, "Space"),
    isPrivate: asBoolean(row.is_private),
    desc: asString(row.description),
    icon: {
      activeColor: asString(row.icon_active_color, "indigo-500"),
      selectedIconName: asString(row.icon_name),
    },
    filtersState: { ...DEFAULT_FILTERS_STATE },
  };
}

export function mapList(row: Row): List {
  return {
    id: asString(row.id),
    createdAt: asDateString(row.created_at),
    name: asString(row.name, "List"),
    isPrivate: asBoolean(row.is_private),
  };
}

export function mapTask(row: Row, assignees: User[] = []): Task {
  return {
    id: asString(row.id),
    taskName: asString(row.task_name),
    assignees,
    createdAt: toTimestamp(row.created_at as string | Date | null | undefined),
    status: statusFromDb(row.status),
    dueDate: toDateOrNull(row.due_date as string | Date | null | undefined),
    timeEstimate: minutesToLegacyDate(row.time_estimate_minutes),
    priority: priorityFromDb(row.priority),
    lastUpdated: toTimestamp(
      (row.updated_at ?? row.created_at) as string | Date | null | undefined
    ),
    details: asString(row.details),
    subtasks: [],
  };
}

export function mapSubtask(row: Row) {
  return {
    id: asString(row.id),
    taskId: asString(row.task_id),
    subTaskName: asString(row.name),
    subTaskStatus: asString(row.status),
    dueDate: toDateOrNull(row.due_date as string | Date | null | undefined),
    assignees: asString(row.assignee_ids),
    timeEstimate: asString(row.time_estimate_minutes),
    priority: asString(row.priority),
    details: asString(row.details),
  };
}

export function mapUserAssociation(row: Row, profile?: Row): UserAssociation {
  const email = asString(row.email ?? profile?.email).toLowerCase();
  const fullName = asString(row.full_name ?? profile?.full_name, "Unregistered");
  return {
    id: asString(row.id),
    userId: asString(row.user_id),
    userEmail: email,
    userFullName: fullName,
    userLastActive: toTimestamp(row.joined_at as string | Date | null | undefined),
    workspaceId: asString(row.workspace_id),
    role: toRole(row.role),
    joinedAt:
      toDateOrNull(row.joined_at as string | Date | null | undefined) ?? new Date(0),
  };
}
