// ---------------------------------------------------------------------------
// Monday.com sync: the I/O half. Three flows, each on its own board:
//
//   Employees    Monday -> dashboard. Preview first, then apply. Matches by
//                Employee #, then exact name; never guesses between two people
//                and never terminates someone just for being absent from Monday.
//   Side tasks   Both ways. Local edits are pushed as they happen; Monday edits
//                are pulled on the background cycle. If both sides changed since
//                the last sync, the more recent edit wins.
//   Attendance   Dashboard -> Monday. One item per day per shift with the
//                counts and who was out; re-sent only when something changed.
//
// Every entry point is best-effort and serialised per location (see withLock),
// so a slow or failing Monday never breaks the board and two overlapping syncs
// can't both create the same item.
// ---------------------------------------------------------------------------
import { after } from "next/server";
import { prisma, getActiveLocationId, runWithLocation } from "@/lib/prisma";
import { logActivity } from "@/lib/activity";
import { easternDateKey } from "@/lib/time";
import { SUPERADMIN_USERNAME } from "@/lib/access";
import { MondayClient, MondayError } from "./client";
import {
  ATTENDANCE_FIELDS,
  EMPLOYEE_FIELDS,
  JOB_FIELDS,
  attendanceFields,
  attendanceItemName,
  buildColumnValues,
  decideJobDirection,
  hashOf,
  jobFingerprint,
  itemToJobFields,
  jobToFields,
  parseLabelList,
  planEmployeeSync,
  resolveEmployeeName,
  summarizeAttendance,
  validColumnMap,
  type EmployeePlan,
  type JobStatus,
  type LocalJob,
  type MondayColumn,
  type MondayItem,
} from "./mapping";
import { readMondayConfig, writeSyncStatus, type MondayConfigFull } from "./config";

export { MondayError };

// ---- Plumbing --------------------------------------------------------------

// One chain of Monday work per location. In-process only, which matches how
// this app is deployed (a single Node server).
const locks = new Map<string, Promise<unknown>>();
async function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const key = (await getActiveLocationId()) ?? "";
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  locks.set(key, run);
  try {
    return await run;
  } finally {
    if (locks.get(key) === run) locks.delete(key);
  }
}

function clientFor(cfg: MondayConfigFull): MondayClient {
  if (!cfg.token) throw new MondayError("Add a Monday API token first");
  return new MondayClient(cfg.token);
}

// Board structure changes rarely; cache it briefly so every task push doesn't
// re-read the columns.
const boardCache = new Map<string, { at: number; columns: MondayColumn[]; name: string }>();
const BOARD_TTL_MS = 5 * 60_000;

async function boardInfo(client: MondayClient, boardId: string, fresh = false) {
  const hit = boardCache.get(boardId);
  if (!fresh && hit && Date.now() - hit.at < BOARD_TTL_MS) return hit;
  const b = await client.board(boardId);
  const entry = { at: Date.now(), columns: b.columns, name: b.name };
  boardCache.set(boardId, entry);
  return entry;
}

function typesOf(columns: MondayColumn[]): Record<string, string> {
  return Object.fromEntries(columns.map((c) => [c.id, c.type]));
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function toDateKey(d: Date | null | undefined): string | null {
  return d ? d.toISOString().slice(0, 10) : null;
}

function fromDateKey(k: string | null | undefined): Date | null {
  return k ? new Date(`${k}T00:00:00.000Z`) : null;
}

function parseRemote(ts: string | null | undefined): Date | null {
  if (!ts) return null;
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d;
}

// ---- Settings-page helpers -------------------------------------------------

export async function testConnection(): Promise<string> {
  const cfg = await readMondayConfig();
  const me = await clientFor(cfg).me();
  return `Connected as ${me.name}${me.account ? ` (${me.account})` : ""}`;
}

// Columns, groups and a suggested column mapping for one board.
export async function describeBoard(boardId: string) {
  const cfg = await readMondayConfig();
  const client = clientFor(cfg);
  const b = await client.board(boardId);
  boardCache.set(boardId, { at: Date.now(), columns: b.columns, name: b.name });
  return b;
}

// ---- Employees: Monday -> dashboard ----------------------------------------

async function employeeContext(cfg: MondayConfigFull) {
  if (!cfg.employees.boardId) throw new MondayError("Pick the Monday employee board first");
  const client = clientFor(cfg);
  const board = await boardInfo(client, cfg.employees.boardId, true);
  const map = validColumnMap(cfg.employees.map, board.columns, EMPLOYEE_FIELDS);
  const [items, employees, links] = await Promise.all([
    client.allItems(cfg.employees.boardId),
    prisma.employee.findMany({
      select: {
        id: true,
        name: true,
        employeeNumber: true,
        hireDate: true,
        shift: true,
        misc1: true,
        misc2: true,
        terminatedAt: true,
        username: true,
        isSuperAdmin: true,
      },
    }),
    prisma.mondayLink.findMany({ where: { kind: "employee" } }),
  ]);
  const plan = planEmployeeSync(
    items,
    employees.map((e) => ({
      id: e.id,
      name: e.name,
      employeeNumber: e.employeeNumber,
      hireDate: e.hireDate,
      shift: e.shift,
      misc1: e.misc1,
      misc2: e.misc2,
      terminated: !!e.terminatedAt,
      protected: e.username === SUPERADMIN_USERNAME || e.isSuperAdmin,
    })),
    links.map((l) => ({ itemId: l.itemId, employeeId: l.localId })),
    {
      map,
      activeLabels: parseLabelList(cfg.employees.activeLabels),
      termedLabels: parseLabelList(cfg.employees.termedLabels),
    }
  );
  return { plan, boardName: board.name, itemCount: items.length };
}

export async function previewEmployees() {
  const cfg = await readMondayConfig();
  return employeeContext(cfg);
}

// Apply what previewEmployees() showed. Re-plans from live data rather than
// trusting a plan the browser sends back, so a stale preview can't replay.
// `protectId` is the signed-in admin, who is never terminated by a sync.
export async function applyEmployees(protectId?: string): Promise<EmployeePlan> {
  return withLock(async () => {
    const cfg = await readMondayConfig();
    const { plan } = await employeeContext(cfg);
    await applyEmployeePlan(plan, protectId);
    return plan;
  });
}

async function linkEmployee(itemId: string, employeeId: string) {
  // An item can only point at one employee and vice versa; clear any stale
  // link on either side before writing the new one.
  await prisma.mondayLink.deleteMany({
    where: { kind: "employee", OR: [{ itemId }, { localId: employeeId }] },
  });
  await prisma.mondayLink.create({
    data: { kind: "employee", itemId, localId: employeeId },
  });
}

async function applyEmployeePlan(plan: EmployeePlan, protectId?: string) {
  for (const l of plan.link) await linkEmployee(l.itemId, l.employeeId);

  for (const c of plan.create) {
    const e = await prisma.employee.create({
      data: {
        name: c.fields.name,
        employeeNumber: c.fields.employeeNumber,
        hireDate: c.fields.hireDate,
        shift: c.fields.shift,
        misc1: c.fields.misc1,
        misc2: c.fields.misc2,
      },
    });
    await linkEmployee(c.itemId, e.id);
    await logActivity("Employee", `Added ${e.name} from Monday`, e.id);
  }

  for (const u of plan.update) {
    const data: Record<string, string | null> = {};
    for (const ch of u.changes) data[ch.field] = ch.to;
    await prisma.employee.update({ where: { id: u.employeeId }, data });
    const what = u.changes.map((c) => c.field).join(", ");
    await logActivity("Employee", `Updated ${u.name} from Monday (${what})`, u.employeeId);
  }

  for (const t of plan.terminate) {
    if (t.employeeId === protectId) continue;
    await prisma.employee.update({
      where: { id: t.employeeId },
      data: { terminatedAt: new Date(), accessLevel: "NONE", positionId: null, isLead: false },
    });
    await logActivity("Employee", `Terminated ${t.name} (termed on Monday)`, t.employeeId);
    // Same as a manual termination: keep their history past the 14-day purge.
    await prisma.activityLog.updateMany({
      where: { subjectId: t.employeeId },
      data: { archived: true },
    });
  }

  for (const r of plan.reactivate) {
    await prisma.employee.update({ where: { id: r.employeeId }, data: { terminatedAt: null } });
    await logActivity("Employee", `Reactivated ${r.name} (active on Monday)`, r.employeeId);
  }
}

// ---- Side tasks: both ways -------------------------------------------------

type JobRow = Awaited<ReturnType<typeof loadJob>>;
function loadJob(id: string) {
  return prisma.job.findUnique({ where: { id }, include: { assignedEmployee: true } });
}

function asLocalJob(j: NonNullable<JobRow>): LocalJob {
  return {
    id: j.id,
    title: j.title,
    description: j.description,
    status: j.status as JobStatus,
    assigneeName: j.assignedEmployee?.name ?? null,
    dueDate: toDateKey(j.dueDate),
    priority: j.priority,
  };
}

async function jobContext(cfg: MondayConfigFull) {
  const client = clientFor(cfg);
  const boardId = cfg.jobs.boardId;
  const board = await boardInfo(client, boardId);
  const map = validColumnMap(cfg.jobs.map, board.columns, JOB_FIELDS);
  return { client, boardId, map, types: typesOf(board.columns) };
}

type JobCtx = Awaited<ReturnType<typeof jobContext>>;

function jobColumnValues(ctx: JobCtx, cfg: MondayConfigFull, job: LocalJob) {
  const fields = jobToFields(job, cfg.jobs.labels, ctx.types[ctx.map.priority ?? ""]);
  return { name: job.title, ...buildColumnValues(fields, ctx.map, ctx.types) };
}

// Create or update the Monday item for one job and record the link.
async function pushOneJob(ctx: JobCtx, cfg: MondayConfigFull, job: NonNullable<JobRow>) {
  const link = await prisma.mondayLink.findFirst({ where: { kind: "job", localId: job.id } });
  const local = asLocalJob(job);
  const values = jobColumnValues(ctx, cfg, local);
  let res: { id: string; updated_at: string | null };
  if (link) {
    // If the item was deleted on Monday this throws; the next full sync sees
    // it gone and removes the task, rather than this quietly recreating it.
    res = await ctx.client.updateItem(ctx.boardId, link.itemId, values);
  } else {
    const { name, ...cols } = values;
    res = await ctx.client.createItem(ctx.boardId, String(name), cols);
  }
  const data = {
    itemId: res.id,
    remoteUpdatedAt: parseRemote(res.updated_at) ?? new Date(),
    localUpdatedAt: job.updatedAt,
    hash: jobFingerprint(local, ctx.map),
  };
  if (link) await prisma.mondayLink.update({ where: { id: link.id }, data });
  else await prisma.mondayLink.create({ data: { kind: "job", localId: job.id, ...data } });
}

// Apply a Monday item onto a local job (or create one). Returns the job.
async function pullOneJob(
  ctx: JobCtx,
  cfg: MondayConfigFull,
  item: MondayItem,
  existing: NonNullable<JobRow> | null,
  employees: { id: string; name: string }[]
) {
  const f = itemToJobFields(item, ctx.map, cfg.jobs.labels);
  const data: Record<string, unknown> = {};
  if (f.title !== undefined && f.title !== existing?.title) data.title = f.title || "(untitled)";
  if (f.description !== undefined) data.description = f.description;
  if (f.dueDate !== undefined) data.dueDate = fromDateKey(f.dueDate);
  if (f.priority !== undefined) data.priority = f.priority;
  if (f.status !== undefined) data.status = f.status;
  let unresolved: string | null = null;
  if (f.assigneeName !== undefined) {
    if (f.assigneeName === null) data.assignedEmployeeId = null;
    else {
      const id = resolveEmployeeName(f.assigneeName, employees);
      if (id) data.assignedEmployeeId = id;
      else if (existing?.assignedEmployee?.name !== f.assigneeName) unresolved = f.assigneeName;
    }
  }

  let job: NonNullable<JobRow>;
  let action: string;
  if (existing) {
    job = await prisma.job.update({
      where: { id: existing.id },
      data,
      include: { assignedEmployee: true },
    });
    action = "Updated on Monday";
  } else {
    const status =
      (data.status as JobStatus | undefined) ??
      (data.assignedEmployeeId ? "ASSIGNED" : "UNASSIGNED");
    job = await prisma.job.create({
      data: {
        title: (data.title as string) ?? (item.name.trim() || "(untitled)"),
        description: (data.description as string | null) ?? null,
        dueDate: (data.dueDate as Date | null) ?? null,
        priority: (data.priority as number | undefined) ?? 0,
        status,
        assignedEmployeeId: (data.assignedEmployeeId as string | null) ?? null,
      },
      include: { assignedEmployee: true },
    });
    action = "Created on Monday";
  }
  if (job.assignedEmployee) action += ` — ${job.assignedEmployee.name}`;
  if (unresolved) action += ` (couldn't match "${unresolved}" to one employee)`;
  await prisma.taskLog.create({
    data: { jobId: job.id, jobTitle: job.title, action, actorName: "Monday.com" },
  });

  const linkData = {
    itemId: item.id,
    remoteUpdatedAt: parseRemote(item.updated_at) ?? new Date(),
    localUpdatedAt: job.updatedAt,
    hash: jobFingerprint(itemToJobFields(item, ctx.map, cfg.jobs.labels), ctx.map),
  };
  const link = await prisma.mondayLink.findFirst({ where: { kind: "job", localId: job.id } });
  if (link) await prisma.mondayLink.update({ where: { id: link.id }, data: linkData });
  else await prisma.mondayLink.create({ data: { kind: "job", localId: job.id, ...linkData } });
  return job;
}

// Full two-way pass over the task board.
async function syncJobsInner(cfg: MondayConfigFull): Promise<string> {
  const ctx = await jobContext(cfg);
  const [items, jobs, links, employees] = await Promise.all([
    ctx.client.allItems(ctx.boardId),
    prisma.job.findMany({ include: { assignedEmployee: true } }),
    prisma.mondayLink.findMany({ where: { kind: "job" } }),
    prisma.employee.findMany({ where: { terminatedAt: null }, select: { id: true, name: true } }),
  ]);
  const itemById = new Map(items.map((i) => [i.id, i]));
  const jobById = new Map(jobs.map((j) => [j.id, j]));
  const linkedItems = new Set(links.map((l) => l.itemId));
  const linkedJobs = new Set(links.map((l) => l.localId));
  const n = { pushed: 0, pulled: 0, created: 0, imported: 0, deleted: 0, archived: 0 };
  const missing: typeof links = [];

  for (const link of links) {
    const job = jobById.get(link.localId);
    const item = itemById.get(link.itemId);
    if (!job) {
      // Deleted here, but the archive didn't reach Monday at the time.
      if (item) {
        await ctx.client.archiveItem(item.id);
        n.archived++;
      }
      await prisma.mondayLink.delete({ where: { id: link.id } });
      continue;
    }
    if (!item) {
      missing.push(link);
      continue;
    }
    const remoteUpdatedAt = parseRemote(item.updated_at);
    const remoteFp = jobFingerprint(itemToJobFields(item, ctx.map, cfg.jobs.labels), ctx.map);
    const dir = decideJobDirection({
      localChanged:
        !link.localUpdatedAt || job.updatedAt.getTime() > link.localUpdatedAt.getTime(),
      // Links written before fingerprints existed fall back to the timestamp.
      remoteChanged: link.hash
        ? remoteFp !== link.hash
        : !!remoteUpdatedAt &&
          (!link.remoteUpdatedAt ||
            remoteUpdatedAt.getTime() > link.remoteUpdatedAt.getTime() + 1000),
      localUpdatedAt: job.updatedAt,
      remoteUpdatedAt,
    });
    if (dir === "push") {
      await pushOneJob(ctx, cfg, job);
      n.pushed++;
    } else if (dir === "pull") {
      await pullOneJob(ctx, cfg, item, job, employees);
      n.pulled++;
    }
  }

  // Linked items no longer on the board: delete the task only when Monday
  // confirms the item was archived or deleted. Anything else (moved to another
  // board, a partial API answer) just drops the link.
  if (missing.length) {
    const states = await ctx.client.itemStates(missing.map((l) => l.itemId));
    for (const link of missing) {
      const state = states.get(link.itemId);
      const job = jobById.get(link.localId);
      if ((state === "archived" || state === "deleted") && job) {
        await prisma.job.delete({ where: { id: job.id } });
        await prisma.taskLog.create({
          data: { jobId: null, jobTitle: job.title, action: `Deleted (${state} on Monday)`, actorName: "Monday.com" },
        });
        n.deleted++;
      }
      await prisma.mondayLink.delete({ where: { id: link.id } });
    }
  }

  // New on Monday -> new side task here.
  for (const item of items) {
    if (linkedItems.has(item.id)) continue;
    await pullOneJob(ctx, cfg, item, null, employees);
    n.imported++;
  }
  // New here (or created before the board was connected) -> new Monday item.
  for (const job of jobs) {
    if (linkedJobs.has(job.id)) continue;
    await pushOneJob(ctx, cfg, job);
    n.created++;
  }

  const parts = [
    n.pushed && `${n.pushed} sent`,
    n.created && `${n.created} added to Monday`,
    n.pulled && `${n.pulled} updated from Monday`,
    n.imported && `${n.imported} new from Monday`,
    n.deleted && `${n.deleted} removed (archived on Monday)`,
    n.archived && `${n.archived} archived on Monday`,
  ].filter(Boolean);
  return `Side tasks: ${parts.length ? parts.join(", ") : "in sync"}`;
}

// Called by the jobs API after a create/update. Runs after the response is
// sent; failures are logged and picked up by the next background sync.
export async function queueJobPush(jobId: string) {
  await queue(async (cfg) => {
    if (!cfg.jobs.boardId) return;
    const job = await loadJob(jobId);
    if (!job) return;
    const ctx = await jobContext(cfg);
    await pushOneJob(ctx, cfg, job);
  });
}

// Called by the jobs API after a delete: archive the mirrored item.
export async function queueJobDelete(jobId: string) {
  await queue(async (cfg) => {
    const link = await prisma.mondayLink.findFirst({ where: { kind: "job", localId: jobId } });
    if (!link) return;
    if (cfg.jobs.boardId && cfg.token) {
      await new MondayClient(cfg.token).archiveItem(link.itemId);
    }
    await prisma.mondayLink.delete({ where: { id: link.id } });
  });
}

// ---- Attendance: dashboard -> Monday ---------------------------------------

async function syncAttendanceInner(cfg: MondayConfigFull, now = new Date()): Promise<string> {
  const client = clientFor(cfg);
  const boardId = cfg.attendance.boardId;
  const board = await boardInfo(client, boardId);
  const map = validColumnMap(cfg.attendance.map, board.columns, ATTENDANCE_FIELDS);
  const types = typesOf(board.columns);
  const shiftLabels = board.columns.find((c) => c.id === map.shift)?.labels ?? [];

  // Today and yesterday: yesterday's night shift and late corrections still
  // land after midnight.
  const today = easternDateKey(now);
  const yesterday = easternDateKey(new Date(now.getTime() - 24 * 3600_000));
  const rows = await prisma.attendanceHistory.findMany({
    where: { date: { in: [yesterday, today] } },
  });
  let sent = 0;
  for (const date of [yesterday, today]) {
    for (const s of summarizeAttendance(date, rows.filter((r) => r.date === date))) {
      const localId = `${s.date}|${s.shift}`;
      const values = {
        name: attendanceItemName(s),
        ...buildColumnValues(attendanceFields(s, shiftLabels), map, types),
      };
      const hash = hashOf(values);
      const link = await prisma.mondayLink.findFirst({ where: { kind: "attendance", localId } });
      if (link?.hash === hash) continue;
      let itemId: string;
      if (link) {
        try {
          itemId = (await client.updateItem(boardId, link.itemId, values)).id;
        } catch {
          // The item was removed on Monday: write a fresh one.
          const { name, ...cols } = values;
          itemId = (await client.createItem(boardId, String(name), cols)).id;
        }
      } else {
        const { name, ...cols } = values;
        itemId = (await client.createItem(boardId, String(name), cols)).id;
      }
      if (link) await prisma.mondayLink.update({ where: { id: link.id }, data: { itemId, hash } });
      else await prisma.mondayLink.create({ data: { kind: "attendance", localId, itemId, hash } });
      sent++;
    }
  }
  return `Attendance: ${sent ? `${sent} shift summar${sent === 1 ? "y" : "ies"} sent` : "in sync"}`;
}

// ---- Whole sync ------------------------------------------------------------

// One full pass: tasks, attendance, and employees when auto-apply is on. Each
// part fails on its own so one bad board doesn't block the others. Records
// the outcome for the settings page.
export async function runSync(): Promise<{ ok: boolean; lines: string[] }> {
  return withLock(async () => {
    const cfg = await readMondayConfig();
    const lines: string[] = [];
    let ok = true;
    const part = async (label: string, fn: () => Promise<string>) => {
      try {
        lines.push(await fn());
      } catch (e) {
        ok = false;
        lines.push(`${label}: ${errText(e)}`);
      }
    };
    if (!cfg.token) {
      return { ok: false, lines: ["Add a Monday API token first"] };
    }
    if (cfg.jobs.boardId) await part("Side tasks", () => syncJobsInner(cfg));
    if (cfg.attendance.boardId) await part("Attendance", () => syncAttendanceInner(cfg));
    if (cfg.employees.boardId && cfg.employees.auto)
      await part("Employees", async () => {
        const { plan } = await employeeContext(cfg);
        await applyEmployeePlan(plan);
        const c = [
          plan.create.length && `${plan.create.length} added`,
          plan.update.length && `${plan.update.length} updated`,
          plan.terminate.length && `${plan.terminate.length} terminated`,
          plan.reactivate.length && `${plan.reactivate.length} reactivated`,
        ].filter(Boolean);
        return `Employees: ${c.length ? c.join(", ") : "in sync"}`;
      });
    if (!lines.length) lines.push("Nothing to sync yet: connect a board below");
    await writeSyncStatus({ at: new Date().toISOString(), ok, lines });
    return { ok, lines };
  });
}

// Run `fn` with the current config after the response is sent, pinned to the
// current location, serialised with other Monday work. Silently skipped when
// the integration is off.
// Await this inside the request: it resolves the location now and hands the
// work to after(), which must be registered before the response is sent.
async function queue(fn: (cfg: MondayConfigFull) => Promise<void>) {
  try {
    const locationId = await getActiveLocationId();
    if (!locationId) return;
    const task = () =>
      runWithLocation(locationId, async () => {
        try {
          const cfg = await readMondayConfig();
          if (!cfg.enabled || !cfg.token) return;
          await withLock(() => fn(cfg));
        } catch (e) {
          console.error("[monday] background push failed:", errText(e));
        }
      });
    try {
      after(task);
    } catch {
      // Outside a request (scripts, tests): run it now.
      await task();
    }
  } catch {
    // Never let the integration break the request that triggered it.
  }
}

// Background cycle. Called from pages and APIs the board and admin panel hit
// anyway (every ~15s), so no separate scheduler is needed; the interval set on
// the settings page decides how often it actually reaches Monday.
const lastRun = new Map<string, number>();
const MIN_GAP_MS = 15_000;

export async function scheduleMondaySync(): Promise<void> {
  try {
    const locationId = await getActiveLocationId();
    if (!locationId) return;
    const now = Date.now();
    const last = lastRun.get(locationId) ?? 0;
    if (now - last < MIN_GAP_MS) return;
    const cfg = await readMondayConfig();
    if (!cfg.enabled || !cfg.token) return;
    const prev = cfg.lastSync ? Date.parse(cfg.lastSync.at) : 0;
    const due = Math.max(last, Number.isFinite(prev) ? prev : 0) + cfg.intervalSeconds * 1000;
    if (now < due) return;
    lastRun.set(locationId, now);
    after(() =>
      runWithLocation(locationId, async () => {
        try {
          await runSync();
        } catch (e) {
          console.error("[monday] sync failed:", errText(e));
        }
      })
    );
  } catch {
    // Never let the integration break the page that triggered it.
  }
}
