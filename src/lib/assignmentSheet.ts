// The "who's where today" sheet behind the Assign page's PDF / Excel export:
// each person working the shift, their position, their open side tasks and
// their lunch. Pure (no database), so the selection and wording are tested in
// scripts/test-suite.ts; src/lib/assignmentExport.ts loads the data and
// renders the files.
import { effectiveShift, SHIFT_LABEL, type ShiftBounds, type ShiftKey } from "./shift";
import { LUNCH_MINUTES } from "./lunchCapacity";
import { toClock } from "./lunchWindow";
import { priorityLabel } from "./priority";

export type SheetScope = "current" | "all";

export type SheetEmployee = {
  id: string;
  name: string;
  shift: string | null;
  attendance: string;
  comingInAt: Date | null;
  coverUntil: Date | null;
  lunchStart: string | null;
  lunchEnd: string | null;
  position: { title: string; sortOrder: number } | null;
};

export type SheetJob = {
  title: string;
  status: string;
  priority: number;
  dueDate: Date | null;
  assignedEmployeeId: string | null;
};

export type SheetLaborShare = {
  name: string;
  shift: string;
  position: { title: string; sortOrder: number } | null;
};

export type SheetRow = {
  name: string;
  position: string;
  tasks: string[];
  lunch: string;
  laborShare?: boolean;
};

export type SheetSection = { shift: ShiftKey; label: string; rows: SheetRow[] };

export const SHIFT_ORDER: ShiftKey[] = ["FIRST", "SECOND", "THIRD"];

// "HH:MM" (24h) to minute-of-day, or null when blank or malformed.
function minutes(v: string | null): number | null {
  const m = v ? /^(\d{1,2}):(\d{2})$/.exec(v.trim()) : null;
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

// "11:30 AM – 12:00 PM". The end defaults to start + 30 minutes, the same rule
// the board uses when only a start time is set. Blank when no lunch is set.
export function lunchText(start: string | null, end: string | null): string {
  const s = minutes(start);
  if (s === null) return "";
  const e = minutes(end) ?? s + LUNCH_MINUTES;
  return `${toClock(s)} – ${toClock(e)}`;
}

// "Restock aisle 9 (Urgent, due Dec 10)". Normal priority and no due date add
// nothing, so ordinary tasks stay short.
export function taskText(job: SheetJob): string {
  const bits: string[] = [];
  if (job.priority > 0) bits.push(priorityLabel(job.priority));
  if (job.dueDate) {
    // Due dates are stored as UTC midnight of the chosen day.
    bits.push(
      `due ${job.dueDate.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}`
    );
  }
  if (job.status === "IN_PROGRESS") bits.push("in progress");
  return bits.length ? `${job.title} (${bits.join(", ")})` : job.title;
}

// Build the sheet. Someone is on it when they're marked present on the
// shift(s) in scope and have a position or at least one open task. The shift
// is the one they're actually working (effectiveShift), so a person covering
// another shift is listed there, as on the board.
export function buildAssignmentSheet(args: {
  employees: SheetEmployee[];
  jobs: SheetJob[];
  laborShare: SheetLaborShare[];
  scope: SheetScope;
  now: Date;
  bounds: ShiftBounds;
  currentShift: ShiftKey;
}): SheetSection[] {
  const { employees, jobs, laborShare, scope, now, bounds, currentShift } = args;
  const shifts = scope === "all" ? SHIFT_ORDER : [currentShift];

  const openByEmployee = new Map<string, SheetJob[]>();
  for (const j of jobs) {
    if (!j.assignedEmployeeId || j.status === "DONE") continue;
    const list = openByEmployee.get(j.assignedEmployeeId) ?? [];
    list.push(j);
    openByEmployee.set(j.assignedEmployeeId, list);
  }
  // Most urgent first, then soonest due, then title.
  const byUrgency = (a: SheetJob, b: SheetJob) =>
    b.priority - a.priority ||
    (a.dueDate?.getTime() ?? Infinity) - (b.dueDate?.getTime() ?? Infinity) ||
    a.title.localeCompare(b.title);

  const sections: SheetSection[] = [];
  for (const shift of shifts) {
    const rows: { sort: number; row: SheetRow }[] = [];
    for (const e of employees) {
      if (e.attendance !== "PRESENT") continue;
      if (effectiveShift(e, now, bounds) !== shift) continue;
      const open = (openByEmployee.get(e.id) ?? []).sort(byUrgency);
      if (!e.position && open.length === 0) continue;
      rows.push({
        // Unpositioned people (here only for their tasks) sort last.
        sort: e.position?.sortOrder ?? Number.MAX_SAFE_INTEGER,
        row: {
          name: e.name,
          position: e.position?.title ?? "Unassigned",
          tasks: open.map(taskText),
          lunch: lunchText(e.lunchStart, e.lunchEnd),
        },
      });
    }
    for (const w of laborShare) {
      if (w.shift !== shift || !w.position) continue;
      rows.push({
        sort: w.position.sortOrder,
        row: { name: w.name, position: w.position.title, tasks: [], lunch: "", laborShare: true },
      });
    }
    rows.sort(
      (a, b) =>
        a.sort - b.sort ||
        a.row.position.localeCompare(b.row.position) ||
        a.row.name.localeCompare(b.row.name)
    );
    sections.push({ shift, label: SHIFT_LABEL[shift], rows: rows.map((r) => r.row) });
  }
  return sections;
}
