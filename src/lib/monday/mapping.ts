// ---------------------------------------------------------------------------
// Monday.com sync: the pure half. No database, no network: everything here
// takes plain data and returns plain data, so the matching rules, conflict
// rules and column encodings can be unit-tested (scripts/test-suite.ts) without
// a Monday account. src/lib/monday/sync.ts does the I/O around it.
// ---------------------------------------------------------------------------

export type ShiftKey = "FIRST" | "SECOND" | "THIRD";
export type JobStatus = "UNASSIGNED" | "ASSIGNED" | "IN_PROGRESS" | "DONE";

export type MondayColumn = {
  id: string;
  title: string;
  type: string;
  // Status / dropdown labels, when the API returned them.
  labels?: string[];
};

export type MondayColumnValue = {
  id: string;
  type?: string;
  text: string | null;
  value: string | null;
};

export type MondayItem = {
  id: string;
  name: string;
  state?: string;
  updated_at?: string | null;
  group?: { id: string; title: string } | null;
  column_values: MondayColumnValue[];
};

// ---- Board / column helpers ------------------------------------------------

// Accepts a bare id ("18418056116") or any Monday board URL
// (".../boards/18418056116", ".../boards/18418056116/views/123").
export function parseBoardId(input: string | null | undefined): string {
  const s = String(input ?? "").trim();
  if (!s) return "";
  const fromUrl = s.match(/\/boards\/(\d+)/);
  if (fromUrl) return fromUrl[1];
  return /^\d+$/.test(s) ? s : "";
}

// Lower-case, accent-free, punctuation-free, single-spaced. "José  Barrera-Ruiz."
// and "jose barrera ruiz" compare equal.
export function normName(s: string | null | undefined): string {
  return String(s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Badge / payroll numbers: case- and space-insensitive. Leading zeros are kept
// on purpose; "0042" and "42" are different badges at some sites.
export function normNumber(s: string | null | undefined): string {
  return String(s ?? "").replace(/\s+/g, "").toUpperCase();
}

function cell(item: MondayItem, columnId: string | undefined | null) {
  if (!columnId) return undefined;
  return item.column_values.find((c) => c.id === columnId);
}

// A column's display text, trimmed; null when empty or unmapped.
export function colText(
  item: MondayItem,
  columnId: string | undefined | null
): string | null {
  if (columnId === "name") return item.name?.trim() || null;
  const c = cell(item, columnId);
  const t = c?.text?.trim();
  return t ? t : null;
}

// A date column as "YYYY-MM-DD" (read from the stored JSON when present, which
// is timezone-free, else from the text).
export function colDate(
  item: MondayItem,
  columnId: string | undefined | null
): string | null {
  const c = cell(item, columnId);
  if (!c) return null;
  if (c.value) {
    try {
      const v = JSON.parse(c.value);
      if (v && typeof v.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.date))
        return v.date;
    } catch {
      /* fall through to text */
    }
  }
  const m = c.text?.match(/\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : null;
}

export function colNumber(
  item: MondayItem,
  columnId: string | undefined | null
): number | null {
  const t = colText(item, columnId);
  if (t === null) return null;
  const n = Number(t.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

// "1st Shift (6-2)" -> FIRST, "2nd" -> SECOND, "Third" -> THIRD, "3" -> THIRD.
// Looks at the ordinal only, so the hours in brackets ("10 -6") never confuse it.
export function parseShiftLabel(label: string | null | undefined): ShiftKey | null {
  const s = String(label ?? "").trim().toLowerCase();
  if (!s) return null;
  if (/\b(1st|first)\b/.test(s) || /^1\b/.test(s)) return "FIRST";
  if (/\b(2nd|second)\b/.test(s) || /^2\b/.test(s)) return "SECOND";
  if (/\b(3rd|third)\b/.test(s) || /^3\b/.test(s)) return "THIRD";
  return null;
}

// "Active, Working on it" -> ["active", "working on it"]
export function parseLabelList(raw: string | null | undefined): string[] {
  return String(raw ?? "")
    .split(/[,\n]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

// ---- Column auto-detection -------------------------------------------------

export type FieldSpec = {
  key: string;
  label: string;
  // Title keywords, most specific first. Matched against the normalised title.
  keywords: string[];
  // Column types this field can be read from / written to.
  types: string[];
};

export const EMPLOYEE_FIELDS: FieldSpec[] = [
  { key: "number", label: "Employee #", keywords: ["employee #", "employee number", "employee no", "badge", "emp #", "emp"], types: ["text", "numbers"] },
  { key: "startDate", label: "Hire / start date", keywords: ["starting date", "start date", "hire date", "hired", "start"], types: ["date"] },
  { key: "status", label: "Active / termed status", keywords: ["employment status", "status", "active"], types: ["status", "dropdown", "text"] },
  { key: "shift", label: "Shift", keywords: ["shift"], types: ["status", "dropdown", "text"] },
  { key: "misc1", label: "Misc field 1", keywords: ["locker"], types: ["text", "numbers", "status", "dropdown"] },
  { key: "misc2", label: "Misc field 2", keywords: [], types: ["text", "numbers", "status", "dropdown"] },
];

export const JOB_FIELDS: FieldSpec[] = [
  { key: "status", label: "Status", keywords: ["status"], types: ["status", "dropdown", "text"] },
  { key: "assignee", label: "Assigned to", keywords: ["assigned to", "assignee", "assigned", "employee", "owner"], types: ["text"] },
  { key: "dueDate", label: "Due date", keywords: ["due date", "due", "date"], types: ["date"] },
  { key: "priority", label: "Priority", keywords: ["priority"], types: ["status", "dropdown", "numbers", "text"] },
  { key: "description", label: "Description", keywords: ["description", "details", "notes"], types: ["long_text", "text"] },
];

export const ATTENDANCE_FIELDS: FieldSpec[] = [
  { key: "date", label: "Date", keywords: ["date", "day"], types: ["date"] },
  { key: "shift", label: "Shift", keywords: ["shift"], types: ["status", "dropdown", "text"] },
  { key: "present", label: "Present", keywords: ["present", "headcount"], types: ["numbers"] },
  { key: "total", label: "Scheduled (total)", keywords: ["total", "scheduled", "roster"], types: ["numbers"] },
  { key: "absent", label: "Absent", keywords: ["absent"], types: ["numbers"] },
  { key: "calledOut", label: "Called out", keywords: ["called out", "call out", "callout"], types: ["numbers"] },
  { key: "pto", label: "PTO", keywords: ["pto", "vacation", "time off"], types: ["numbers"] },
  { key: "names", label: "Who was out", keywords: ["who was out", "names", "out", "notes", "details"], types: ["long_text", "text"] },
];

export type ColumnMap = Record<string, string>;

// Best-guess column for each field by title and type. A column is used at most
// once, and fields are filled in order, so "Status" lands on the status field
// rather than being grabbed by something vaguer first.
export function guessColumns(
  columns: MondayColumn[],
  fields: FieldSpec[]
): ColumnMap {
  const out: ColumnMap = {};
  const used = new Set<string>();
  for (const f of fields) {
    let best: { id: string; score: number } | null = null;
    for (const c of columns) {
      if (used.has(c.id) || !f.types.includes(c.type)) continue;
      const title = normName(c.title);
      f.keywords.forEach((kw, i) => {
        const k = normName(kw);
        if (!k) return;
        const score =
          title === k ? 1000 - i : title.includes(k) ? 500 - i : -1;
        if (score > 0 && (!best || score > best.score)) best = { id: c.id, score };
      });
    }
    if (best) {
      out[f.key] = (best as { id: string }).id;
      used.add((best as { id: string }).id);
    }
  }
  return out;
}

// Keep only mappings that still point at a column of an allowed type, so a
// renamed or deleted Monday column degrades to "not mapped" instead of failing
// every write.
export function validColumnMap(
  map: ColumnMap,
  columns: MondayColumn[],
  fields: FieldSpec[]
): ColumnMap {
  const byId = new Map(columns.map((c) => [c.id, c]));
  const out: ColumnMap = {};
  for (const f of fields) {
    const id = map[f.key];
    const c = id ? byId.get(id) : undefined;
    if (c && f.types.includes(c.type)) out[f.key] = id;
  }
  return out;
}

// ---- Writing column values -------------------------------------------------

// Encode one value for change_multiple_column_values / create_item, by column
// type. null clears the cell. Returns undefined for types we don't write
// (people, mirror, formula…), which callers skip.
export function encodeValue(
  type: string,
  value: string | number | null
): unknown {
  const empty = value === null || value === "";
  switch (type) {
    case "text":
    case "name":
      return empty ? "" : String(value);
    case "numbers":
      return empty ? "" : String(value);
    case "long_text":
      return empty ? {} : { text: String(value) };
    case "date":
      return empty ? {} : { date: String(value).slice(0, 10) };
    case "status":
      return empty ? {} : { label: String(value) };
    case "dropdown":
      return empty ? {} : { labels: [String(value)] };
    default:
      return undefined;
  }
}

// Build a column_values object from field -> value pairs, skipping fields that
// aren't mapped or whose column type can't be written.
export function buildColumnValues(
  values: Record<string, string | number | null>,
  map: ColumnMap,
  types: Record<string, string>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [field, v] of Object.entries(values)) {
    const colId = map[field];
    if (!colId) continue;
    const enc = encodeValue(types[colId] ?? "text", v);
    if (enc !== undefined) out[colId] = enc;
  }
  return out;
}

// Small stable digest so unchanged records aren't re-sent. Not security
// relevant; FNV-1a over the JSON.
export function hashOf(value: unknown): string {
  const s = JSON.stringify(value);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

// ---- Employees: Monday -> dashboard ----------------------------------------

export type LocalEmployee = {
  id: string;
  name: string;
  employeeNumber: string | null;
  hireDate: string | null;
  shift: string | null;
  misc1: string | null;
  misc2: string | null;
  terminated: boolean;
  // Accounts the sync must never terminate (the built-in superadmin).
  protected?: boolean;
};

export type EmployeeFields = {
  name: string;
  employeeNumber: string | null;
  hireDate: string | null;
  shift: ShiftKey | null;
  misc1: string | null;
  misc2: string | null;
};

export type EmployeeChange = {
  field: keyof EmployeeFields;
  from: string | null;
  to: string | null;
};

export type EmployeePlan = {
  create: { itemId: string; fields: EmployeeFields }[];
  update: {
    itemId: string;
    employeeId: string;
    name: string;
    changes: EmployeeChange[];
  }[];
  terminate: { itemId: string; employeeId: string; name: string }[];
  reactivate: { itemId: string; employeeId: string; name: string }[];
  // New item <-> employee links to record (matched for the first time).
  link: { itemId: string; employeeId: string; name: string; by: "number" | "name" }[];
  // Monday items that were not acted on, with the reason.
  skipped: { itemId: string; name: string; reason: string }[];
  // Active dashboard employees that no Monday item matched. Reported, never
  // terminated automatically.
  notOnMonday: { employeeId: string; name: string }[];
  unchanged: number;
};

export type EmployeeSyncOptions = {
  map: ColumnMap;
  // Status labels meaning "works here" / "has left". Anything else is left
  // alone for existing people and not imported for new ones.
  activeLabels: string[];
  termedLabels: string[];
  // Group titles that also mean "has left" (e.g. a "Terminated" group).
  termedGroups?: string[];
};

export function readEmployeeItem(
  item: MondayItem,
  map: ColumnMap
): EmployeeFields {
  return {
    name: item.name.trim(),
    employeeNumber: colText(item, map.number),
    hireDate: colDate(item, map.startDate),
    shift: parseShiftLabel(colText(item, map.shift)),
    misc1: colText(item, map.misc1),
    misc2: colText(item, map.misc2),
  };
}

// "active" | "termed" | "other" for one Monday item.
export function employeeItemState(
  item: MondayItem,
  opts: EmployeeSyncOptions
): "active" | "termed" | "other" {
  const group = normName(item.group?.title);
  const termedGroups = (opts.termedGroups ?? ["terminated", "termed"]).map(normName);
  if (group && termedGroups.some((g) => g && group.includes(g))) return "termed";
  // With no status column mapped, every item outside a termed group counts as
  // active: the board itself is the roster.
  if (!opts.map.status) return "active";
  const label = (colText(item, opts.map.status) ?? "").toLowerCase();
  if (opts.termedLabels.includes(label)) return "termed";
  if (opts.activeLabels.includes(label)) return "active";
  return "other";
}

// Work out what a sync would do, without doing it. Matching order for an item
// with no existing link: employee number, then exact (normalised) full name.
// A name two people share is never guessed; it is reported as skipped.
export function planEmployeeSync(
  items: MondayItem[],
  employees: LocalEmployee[],
  links: { itemId: string; employeeId: string }[],
  opts: EmployeeSyncOptions
): EmployeePlan {
  const plan: EmployeePlan = {
    create: [],
    update: [],
    terminate: [],
    reactivate: [],
    link: [],
    skipped: [],
    notOnMonday: [],
    unchanged: 0,
  };
  const byId = new Map(employees.map((e) => [e.id, e]));
  const linkByItem = new Map<string, string>();
  const linkedEmployees = new Set<string>();
  for (const l of links) {
    // Drop links whose employee was deleted from the dashboard.
    if (!byId.has(l.employeeId)) continue;
    linkByItem.set(l.itemId, l.employeeId);
    linkedEmployees.add(l.employeeId);
  }
  // Employees claimed during this run, so two Monday rows can't both grab one.
  const claimed = new Set<string>(linkedEmployees);

  const byNumber = new Map<string, LocalEmployee[]>();
  const byName = new Map<string, LocalEmployee[]>();
  for (const e of employees) {
    const n = normNumber(e.employeeNumber);
    if (n) byNumber.set(n, [...(byNumber.get(n) ?? []), e]);
    const k = normName(e.name);
    if (k) byName.set(k, [...(byName.get(k) ?? []), e]);
  }
  const matchedEmployees = new Set<string>();

  for (const item of items) {
    const fields = readEmployeeItem(item, opts.map);
    if (!fields.name) {
      plan.skipped.push({ itemId: item.id, name: "(no name)", reason: "Item has no name" });
      continue;
    }
    const state = employeeItemState(item, opts);

    let emp: LocalEmployee | undefined;
    let by: "number" | "name" | null = null;
    const linkedId = linkByItem.get(item.id);
    if (linkedId) {
      emp = byId.get(linkedId);
    } else {
      const num = normNumber(fields.employeeNumber);
      const numHits = num
        ? (byNumber.get(num) ?? []).filter((e) => !claimed.has(e.id))
        : [];
      if (numHits.length === 1) {
        emp = numHits[0];
        by = "number";
      } else if (numHits.length > 1) {
        plan.skipped.push({
          itemId: item.id,
          name: fields.name,
          reason: `Employee # ${fields.employeeNumber} is on ${numHits.length} dashboard employees`,
        });
        continue;
      } else {
        const nameHits = (byName.get(normName(fields.name)) ?? []).filter(
          (e) => !claimed.has(e.id)
        );
        if (nameHits.length === 1) {
          emp = nameHits[0];
          by = "name";
        } else if (nameHits.length > 1) {
          plan.skipped.push({
            itemId: item.id,
            name: fields.name,
            reason: `${nameHits.length} dashboard employees share this name. Add the Employee # on both sides to match them`,
          });
          continue;
        }
      }
    }

    if (!emp) {
      if (state === "active") plan.create.push({ itemId: item.id, fields });
      else if (state === "other")
        plan.skipped.push({
          itemId: item.id,
          name: fields.name,
          reason: `Not imported: status "${colText(item, opts.map.status) ?? "blank"}" is neither active nor termed`,
        });
      // A termed person who was never on the dashboard: nothing to do.
      continue;
    }

    claimed.add(emp.id);
    matchedEmployees.add(emp.id);
    if (by) plan.link.push({ itemId: item.id, employeeId: emp.id, name: emp.name, by });

    if (state === "termed") {
      if (!emp.terminated) {
        if (emp.protected)
          plan.skipped.push({
            itemId: item.id,
            name: emp.name,
            reason: "Termed on Monday, but this account is protected and can't be terminated",
          });
        else plan.terminate.push({ itemId: item.id, employeeId: emp.id, name: emp.name });
      } else plan.unchanged++;
      continue;
    }
    if (state === "active" && emp.terminated) {
      plan.reactivate.push({ itemId: item.id, employeeId: emp.id, name: emp.name });
    }

    // Monday is the roster's source of truth, but a blank cell on Monday never
    // wipes a value someone typed into the dashboard.
    const changes: EmployeeChange[] = [];
    const cmp = (field: keyof EmployeeFields, from: string | null, to: string | null) => {
      if (to === null || to === "") return;
      if ((from ?? "") !== to) changes.push({ field, from, to });
    };
    cmp("name", emp.name, fields.name);
    if (opts.map.number) cmp("employeeNumber", emp.employeeNumber, fields.employeeNumber);
    if (opts.map.startDate) cmp("hireDate", emp.hireDate, fields.hireDate);
    if (opts.map.shift) cmp("shift", emp.shift, fields.shift);
    if (opts.map.misc1) cmp("misc1", emp.misc1, fields.misc1);
    if (opts.map.misc2) cmp("misc2", emp.misc2, fields.misc2);
    if (changes.length)
      plan.update.push({ itemId: item.id, employeeId: emp.id, name: emp.name, changes });
    else if (!(state === "active" && emp.terminated) && !by) plan.unchanged++;
  }

  for (const e of employees) {
    if (!e.terminated && !e.protected && !matchedEmployees.has(e.id))
      plan.notOnMonday.push({ employeeId: e.id, name: e.name });
  }
  return plan;
}

// ---- Side tasks (Jobs): both ways ------------------------------------------

export type JobStatusLabels = Record<JobStatus, string>;

export const DEFAULT_JOB_STATUS_LABELS: JobStatusLabels = {
  UNASSIGNED: "Not started",
  ASSIGNED: "Assigned",
  IN_PROGRESS: "Working on it",
  DONE: "Done",
};

export const PRIORITY_NAMES = ["Normal", "High", "Urgent"] as const;

export type LocalJob = {
  id: string;
  title: string;
  description: string | null;
  status: JobStatus;
  assigneeName: string | null;
  dueDate: string | null; // "YYYY-MM-DD"
  priority: number;
};

// What a job looks like on Monday, as field -> value (before column encoding).
export function jobToFields(
  job: LocalJob,
  labels: JobStatusLabels,
  priorityType: string | undefined
): Record<string, string | number | null> {
  const p = Math.max(0, Math.min(2, job.priority | 0));
  return {
    status: labels[job.status] || null,
    assignee: job.assigneeName,
    dueDate: job.dueDate,
    priority: priorityType === "numbers" ? p : PRIORITY_NAMES[p],
    description: job.description,
  };
}

// Read a Monday task item back into job fields. Only fields whose column is
// mapped are returned, so an unmapped column never overwrites local data.
// assigneeName is the raw text; the caller resolves it to an employee.
export function itemToJobFields(
  item: MondayItem,
  map: ColumnMap,
  labels: JobStatusLabels
): Partial<Omit<LocalJob, "id">> {
  const out: Partial<Omit<LocalJob, "id">> = { title: item.name.trim() };
  if (map.status) {
    const label = (colText(item, map.status) ?? "").toLowerCase();
    const hit = (Object.keys(labels) as JobStatus[]).find(
      (s) => labels[s].trim().toLowerCase() === label
    );
    if (hit) out.status = hit;
    // Unknown labels ("Stuck", blank) leave the local status as it is.
  }
  if (map.assignee) out.assigneeName = colText(item, map.assignee);
  if (map.dueDate) out.dueDate = colDate(item, map.dueDate);
  if (map.priority) {
    const t = colText(item, map.priority);
    const n = Number(t);
    if (t === null) out.priority = 0;
    else if (Number.isFinite(n)) out.priority = Math.max(0, Math.min(2, Math.round(n)));
    else {
      const i = PRIORITY_NAMES.findIndex((p) => p.toLowerCase() === t.toLowerCase());
      if (i >= 0) out.priority = i;
    }
  }
  if (map.description) out.description = colText(item, map.description);
  return out;
}

// A fingerprint of a task as Monday would show it, limited to mapped columns.
// Used to tell whether the Monday side changed since the last sync: Monday's
// updated_at is only accurate to the second, and also moves for things we
// don't sync (comments, unmapped columns), so content is the better signal.
export function jobFingerprint(
  fields: Partial<Omit<LocalJob, "id">>,
  map: ColumnMap
): string {
  const keep: [keyof Omit<LocalJob, "id">, string | null][] = [
    ["title", "name"],
    ["status", map.status ?? null],
    ["assigneeName", map.assignee ?? null],
    ["dueDate", map.dueDate ?? null],
    ["priority", map.priority ?? null],
    ["description", map.description ?? null],
  ];
  const snap: Record<string, unknown> = {};
  for (const [k, col] of keep) if (col) snap[k] = fields[k] ?? null;
  return hashOf(snap);
}

// Which way one linked side task should flow. localChanged / remoteChanged
// mean "differs from what we recorded at the last sync". When both changed,
// the more recent edit wins.
export function decideJobDirection(args: {
  localChanged: boolean;
  remoteChanged: boolean;
  localUpdatedAt: Date;
  remoteUpdatedAt: Date | null;
}): "push" | "pull" | "none" {
  const { localChanged, remoteChanged, localUpdatedAt, remoteUpdatedAt } = args;
  if (localChanged && remoteChanged)
    return remoteUpdatedAt && remoteUpdatedAt.getTime() > localUpdatedAt.getTime()
      ? "pull"
      : "push";
  if (localChanged) return "push";
  if (remoteChanged) return "pull";
  return "none";
}

// Resolve a typed name to one active employee, or null when there is no single
// clear match (never guesses between two people).
export function resolveEmployeeName(
  name: string | null | undefined,
  employees: { id: string; name: string }[]
): string | null {
  const k = normName(name);
  if (!k) return null;
  const exact = employees.filter((e) => normName(e.name) === k);
  if (exact.length === 1) return exact[0].id;
  if (exact.length > 1) return null;
  // "Dennis R." -> the one Dennis whose surname starts with R.
  const parts = k.split(" ");
  const loose = employees.filter((e) => {
    const en = normName(e.name).split(" ");
    if (en[0] !== parts[0]) return false;
    if (parts.length === 1) return true;
    const last = parts[parts.length - 1];
    return en.slice(1).some((w) => w.startsWith(last));
  });
  return loose.length === 1 ? loose[0].id : null;
}

// ---- Attendance: dashboard -> Monday ---------------------------------------

export type AttendanceRow = {
  employeeName: string;
  shift: string | null;
  status: string; // PRESENT | ABSENT | CALLED_OUT | PTO
};

export type AttendanceSummary = {
  date: string;
  shift: ShiftKey;
  present: number;
  total: number;
  absent: number;
  calledOut: number;
  pto: number;
  names: string;
};

export const SHIFT_NAMES: Record<ShiftKey, string> = {
  FIRST: "1st Shift",
  SECOND: "2nd Shift",
  THIRD: "3rd Shift",
};

// One summary per shift that has any rows for the day. Rows with no shift are
// left out: they can't be attributed to a shift's headcount.
export function summarizeAttendance(
  date: string,
  rows: AttendanceRow[]
): AttendanceSummary[] {
  const out: AttendanceSummary[] = [];
  for (const shift of ["FIRST", "SECOND", "THIRD"] as ShiftKey[]) {
    const mine = rows.filter((r) => r.shift === shift);
    if (!mine.length) continue;
    const who = (status: string) =>
      mine
        .filter((r) => r.status === status)
        .map((r) => r.employeeName)
        .sort((a, b) => a.localeCompare(b));
    const absent = who("ABSENT");
    const calledOut = who("CALLED_OUT");
    const pto = who("PTO");
    const lines = [
      absent.length ? `Absent: ${absent.join(", ")}` : "",
      calledOut.length ? `Called out: ${calledOut.join(", ")}` : "",
      pto.length ? `PTO: ${pto.join(", ")}` : "",
    ].filter(Boolean);
    out.push({
      date,
      shift,
      present: mine.filter((r) => r.status === "PRESENT").length,
      total: mine.length,
      absent: absent.length,
      calledOut: calledOut.length,
      pto: pto.length,
      names: lines.join("\n"),
    });
  }
  return out;
}

export function attendanceItemName(s: AttendanceSummary): string {
  return `${s.date} · ${SHIFT_NAMES[s.shift]}`;
}

// The label to write for a shift: an existing label that reads as that shift
// ("1st Shift (6-2)") when the column has one, so Monday doesn't grow a second,
// near-duplicate label; otherwise the plain name.
export function shiftLabelFor(shift: ShiftKey, existingLabels: string[] = []): string {
  return existingLabels.find((l) => parseShiftLabel(l) === shift) ?? SHIFT_NAMES[shift];
}

export function attendanceFields(
  s: AttendanceSummary,
  shiftLabels: string[] = []
): Record<string, string | number | null> {
  return {
    date: s.date,
    shift: shiftLabelFor(s.shift, shiftLabels),
    present: s.present,
    total: s.total,
    absent: s.absent,
    calledOut: s.calledOut,
    pto: s.pto,
    names: s.names || null,
  };
}
