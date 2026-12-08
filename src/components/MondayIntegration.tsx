"use client";

import { useCallback, useEffect, useState } from "react";
import {
  ATTENDANCE_FIELDS,
  EMPLOYEE_FIELDS,
  JOB_FIELDS,
  type ColumnMap,
  type FieldSpec,
  type JobStatusLabels,
  type MondayColumn,
} from "@/lib/monday/mapping";

// ---- Types mirrored from the API -------------------------------------------

type Kind = "employees" | "jobs" | "attendance";

type Config = {
  enabled: boolean;
  hasToken: boolean;
  intervalSeconds: number;
  employees: {
    boardId: string;
    map: ColumnMap;
    activeLabels: string;
    termedLabels: string;
    auto: boolean;
  };
  jobs: { boardId: string; map: ColumnMap; labels: JobStatusLabels };
  attendance: { boardId: string; map: ColumnMap };
  lastSync: { at: string; ok: boolean; lines: string[] } | null;
};

type Board = { boardId: string; name: string; columns: MondayColumn[]; suggested: ColumnMap };

type Plan = {
  create: { itemId: string; fields: { name: string; employeeNumber: string | null; shift: string | null; hireDate: string | null } }[];
  update: { itemId: string; employeeId: string; name: string; changes: { field: string; from: string | null; to: string | null }[] }[];
  terminate: { itemId: string; employeeId: string; name: string }[];
  reactivate: { itemId: string; employeeId: string; name: string }[];
  link: { itemId: string; employeeId: string; name: string; by: "number" | "name" }[];
  skipped: { itemId: string; name: string; reason: string }[];
  notOnMonday: { employeeId: string; name: string }[];
  unchanged: number;
};

const FIELDS: Record<Kind, FieldSpec[]> = {
  employees: EMPLOYEE_FIELDS,
  jobs: JOB_FIELDS,
  attendance: ATTENDANCE_FIELDS,
};

const FIELD_LABEL: Record<string, string> = {
  name: "Name",
  employeeNumber: "Employee #",
  hireDate: "Hire date",
  shift: "Shift",
  misc1: "Misc 1",
  misc2: "Misc 2",
};

const STATUS_NAMES: [keyof JobStatusLabels, string][] = [
  ["UNASSIGNED", "Unassigned"],
  ["ASSIGNED", "Assigned"],
  ["IN_PROGRESS", "In progress"],
  ["DONE", "Done"],
];

const inputClass =
  "mt-1 block w-full rounded-md border border-zinc-700 bg-zinc-800 px-3 py-2 text-sm text-zinc-100 placeholder-zinc-500";
const smallBtn =
  "rounded-md border border-zinc-700 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-50";

function boardUrl(id: string) {
  return id ? `https://monday.com/boards/${id}` : "";
}

// ---- Component -------------------------------------------------------------

export function MondayIntegration() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [token, setToken] = useState("");
  const [boardInput, setBoardInput] = useState<Record<Kind, string>>({
    employees: "",
    jobs: "",
    attendance: "",
  });
  const [boards, setBoards] = useState<Partial<Record<Kind, Board>>>({});
  const [boardErr, setBoardErr] = useState<Partial<Record<Kind, string>>>({});
  const [loadingBoard, setLoadingBoard] = useState<Kind | null>(null);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [planBoard, setPlanBoard] = useState("");
  const [planErr, setPlanErr] = useState<string | null>(null);

  const flash = (ok: boolean, text: string) => setMsg({ ok, text });

  const loadBoard = useCallback(
    async (kind: Kind, boardId: string, adoptSuggestions: boolean) => {
      if (!boardId.trim()) return;
      setLoadingBoard(kind);
      setBoardErr((e) => ({ ...e, [kind]: undefined }));
      const res = await fetch("/api/integrations/monday/board", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, boardId }),
      });
      const body = await res.json().catch(() => ({}));
      setLoadingBoard(null);
      if (!res.ok) {
        setBoardErr((e) => ({ ...e, [kind]: body.error ?? "Couldn't load that board" }));
        return;
      }
      setBoards((b) => ({ ...b, [kind]: body as Board }));
      setCfg((c) => {
        if (!c) return c;
        const section = c[kind];
        const map =
          adoptSuggestions || section.boardId !== body.boardId
            ? { ...body.suggested }
            : section.map;
        return { ...c, [kind]: { ...section, boardId: body.boardId, map } };
      });
    },
    []
  );

  useEffect(() => {
    fetch("/api/integrations/monday")
      .then((r) => r.json())
      .then((c: Config) => {
        setCfg(c);
        setBoardInput({
          employees: boardUrl(c.employees.boardId),
          jobs: boardUrl(c.jobs.boardId),
          attendance: boardUrl(c.attendance.boardId),
        });
        // Show column names for boards already connected.
        if (c.hasToken)
          (["employees", "jobs", "attendance"] as Kind[]).forEach((k) => {
            if (c[k].boardId) void loadBoard(k, c[k].boardId, false);
          });
      })
      .catch(() => {});
  }, [loadBoard]);

  const save = async (extra: Record<string, unknown> = {}) => {
    if (!cfg) return null;
    setSaving(true);
    const res = await fetch("/api/integrations/monday", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: cfg.enabled,
        intervalSeconds: cfg.intervalSeconds,
        token: token || undefined,
        employees: cfg.employees,
        jobs: cfg.jobs,
        attendance: cfg.attendance,
        ...extra,
      }),
    });
    setSaving(false);
    if (!res.ok) {
      flash(false, "Couldn't save");
      return null;
    }
    const next: Config = await res.json();
    setCfg(next);
    setToken("");
    return next;
  };

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setMsg(null);
    try {
      await fn();
    } finally {
      setBusy(null);
    }
  };

  const test = () =>
    run("test", async () => {
      if (!(await save())) return;
      const body = await (await fetch("/api/integrations/monday/test", { method: "POST" })).json();
      flash(!!body.ok, body.message);
    });

  const syncNow = () =>
    run("sync", async () => {
      if (!(await save())) return;
      const body = await (await fetch("/api/integrations/monday/sync", { method: "POST" })).json();
      flash(!!body.ok, body.ok ? "Sync finished" : "Sync finished with problems, details below");
      const c = await (await fetch("/api/integrations/monday")).json();
      setCfg(c);
    });

  const preview = () =>
    run("preview", async () => {
      setPlan(null);
      setPlanErr(null);
      if (!(await save())) return;
      const res = await fetch("/api/integrations/monday/employees");
      const body = await res.json();
      if (!res.ok) setPlanErr(body.error ?? "Preview failed");
      else {
        setPlan(body.plan);
        setPlanBoard(`${body.boardName} · ${body.itemCount} items`);
      }
    });

  const apply = () =>
    run("apply", async () => {
      const res = await fetch("/api/integrations/monday/employees", { method: "POST" });
      const body = await res.json();
      if (!res.ok) {
        setPlanErr(body.error ?? "Apply failed");
        return;
      }
      const p: Plan = body.plan;
      setPlan(null);
      flash(
        true,
        `Employees updated: ${p.create.length} added, ${p.update.length} updated, ${p.terminate.length} terminated, ${p.reactivate.length} reactivated`
      );
    });

  if (!cfg) return <p className="text-sm text-zinc-500">Loading Monday.com…</p>;

  const setSection = <K extends Kind>(kind: K, patch: Partial<Config[K]>) =>
    setCfg((c) => (c ? { ...c, [kind]: { ...c[kind], ...patch } } : c));

  const pendingChanges = plan
    ? plan.create.length + plan.update.length + plan.terminate.length + plan.reactivate.length + plan.link.length
    : 0;

  const boardPicker = (kind: Kind, title: string, blurb: React.ReactNode) => {
    const board = boards[kind];
    const map = cfg[kind].map;
    return (
      <div className="mt-4 rounded-md border border-zinc-800 bg-zinc-950 p-3">
        <div className="text-sm font-medium text-zinc-200">{title}</div>
        <p className="mt-0.5 text-xs text-zinc-500">{blurb}</p>
        <div className="mt-2 flex gap-2">
          <input
            className={`${inputClass} mt-0`}
            placeholder="Paste the board link, e.g. https://….monday.com/boards/123…"
            value={boardInput[kind]}
            onChange={(e) => setBoardInput((b) => ({ ...b, [kind]: e.target.value }))}
          />
          <button
            type="button"
            className={`${smallBtn} shrink-0`}
            disabled={loadingBoard === kind || !cfg.hasToken && !token}
            onClick={async () => {
              if (token) await save();
              await loadBoard(kind, boardInput[kind], true);
            }}
          >
            {loadingBoard === kind ? "Loading…" : "Load columns"}
          </button>
          {cfg[kind].boardId && (
            <button
              type="button"
              className={`${smallBtn} shrink-0`}
              onClick={() => {
                setSection(kind, { boardId: "", map: {} } as Partial<Config[typeof kind]>);
                setBoardInput((b) => ({ ...b, [kind]: "" }));
                setBoards((b) => ({ ...b, [kind]: undefined }));
              }}
            >
              Disconnect
            </button>
          )}
        </div>
        {!cfg.hasToken && !token && (
          <p className="mt-1 text-[11px] text-zinc-500">Add the API token above first.</p>
        )}
        {boardErr[kind] && <p className="mt-1 text-xs text-red-400">{boardErr[kind]}</p>}
        {board && (
          <>
            <p className="mt-2 text-xs text-green-400">
              Connected to <span className="font-medium">{board.name}</span>. Check the column
              matches below; unmapped fields are left alone.
            </p>
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
              {FIELDS[kind].map((f) => (
                <label key={f.key} className="text-xs text-zinc-400">
                  {f.label}
                  <select
                    className={inputClass}
                    value={map[f.key] ?? ""}
                    onChange={(e) =>
                      setSection(kind, {
                        map: { ...map, [f.key]: e.target.value },
                      } as Partial<Config[typeof kind]>)
                    }
                  >
                    <option value="">Not synced</option>
                    {board.columns
                      .filter((c) => f.types.includes(c.type))
                      .map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.title} ({c.type.replace("_", " ")})
                        </option>
                      ))}
                  </select>
                </label>
              ))}
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <div className="mt-6 max-w-xl rounded-lg border border-zinc-800 bg-zinc-900 p-4">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="font-medium text-white">Monday.com</h3>
          <p className="mt-0.5 text-xs text-zinc-400">
            Keep your roster, side tasks and attendance in step with your Monday boards.
            Connect only the boards you want; each one works on its own.
          </p>
        </div>
        <label className="flex shrink-0 items-center gap-2 text-sm text-zinc-300">
          <input
            type="checkbox"
            checked={cfg.enabled}
            onChange={(e) => setCfg({ ...cfg, enabled: e.target.checked })}
          />
          Enabled
        </label>
      </div>

      <div className="mt-4 flex flex-col gap-3">
        <label className="text-xs text-zinc-400">
          API token
          <input
            type="password"
            autoComplete="off"
            className={inputClass}
            placeholder={cfg.hasToken ? "•••••••• (leave blank to keep)" : "Paste your Monday API token"}
            value={token}
            onChange={(e) => setToken(e.target.value)}
          />
          <span className="mt-1 block text-[11px] text-zinc-500">
            In Monday: your avatar → Developers → My access tokens. The sync acts as that
            person, so it can only see and change boards they can.
          </span>
        </label>
        <label className="text-xs text-zinc-400">
          Sync every (seconds)
          <input
            type="number"
            min={60}
            max={3600}
            className={inputClass}
            value={cfg.intervalSeconds}
            onChange={(e) => setCfg({ ...cfg, intervalSeconds: Number(e.target.value) })}
          />
          <span className="mt-1 block text-[11px] text-zinc-500">
            How often Monday edits are pulled in and attendance is sent. Changes you make
            to side tasks here go to Monday straight away.
          </span>
        </label>
      </div>

      {boardPicker(
        "employees",
        "Employees · Monday → dashboard",
        "Your Monday roster is the source of truth. People are matched by Employee #, then by exact name; nobody is changed until you preview and apply."
      )}
      {boards.employees && (
        <div className="mt-2 flex flex-col gap-2 rounded-md border border-zinc-800 bg-zinc-950 p-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="text-xs text-zinc-400">
              Status labels that mean active
              <input
                className={inputClass}
                value={cfg.employees.activeLabels}
                onChange={(e) => setSection("employees", { activeLabels: e.target.value })}
              />
            </label>
            <label className="text-xs text-zinc-400">
              Status labels that mean termed
              <input
                className={inputClass}
                value={cfg.employees.termedLabels}
                onChange={(e) => setSection("employees", { termedLabels: e.target.value })}
              />
            </label>
          </div>
          <p className="text-[11px] text-zinc-500">
            Comma-separated. People in a &ldquo;Terminated&rdquo; group count as termed too.
            Any other label (e.g. a new hire still &ldquo;Working on it&rdquo;) is left alone.
            Blank cells on Monday never wipe what&apos;s filled in here.
          </p>
          <label className="flex items-center gap-2 text-xs text-zinc-300">
            <input
              type="checkbox"
              checked={cfg.employees.auto}
              onChange={(e) => setSection("employees", { auto: e.target.checked })}
            />
            Apply roster changes automatically on every sync (no preview)
          </label>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={smallBtn} disabled={!!busy} onClick={preview}>
              {busy === "preview" ? "Checking Monday…" : "Preview changes"}
            </button>
            {plan && pendingChanges > 0 && (
              <button
                type="button"
                className="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50"
                disabled={!!busy}
                onClick={apply}
              >
                {busy === "apply" ? "Applying…" : `Apply ${pendingChanges} change${pendingChanges === 1 ? "" : "s"}`}
              </button>
            )}
          </div>
          {planErr && <p className="text-xs text-red-400">{planErr}</p>}
          {plan && <PlanView plan={plan} board={planBoard} />}
        </div>
      )}

      {boardPicker(
        "jobs",
        "Side tasks · both ways",
        "Tasks added or edited on either side show up on the other. If both sides changed the same task between syncs, the most recent edit wins. Deleting a task here archives it on Monday (restorable for 30 days)."
      )}
      {boards.jobs && (
        <div className="mt-2 rounded-md border border-zinc-800 bg-zinc-950 p-3">
          <div className="mb-1 text-xs text-zinc-400">Monday status label for each task status</div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {STATUS_NAMES.map(([k, label]) => (
              <label key={k} className="text-[11px] text-zinc-500">
                {label}
                <input
                  className={inputClass}
                  value={cfg.jobs.labels[k]}
                  onChange={(e) =>
                    setSection("jobs", { labels: { ...cfg.jobs.labels, [k]: e.target.value } })
                  }
                />
              </label>
            ))}
          </div>
          <p className="mt-1 text-[11px] text-zinc-500">
            Missing labels are added to the Monday column automatically. A label not listed
            here (like &ldquo;Stuck&rdquo;) leaves the task&apos;s status as it is. &ldquo;Assigned
            to&rdquo; is a text column holding the employee&apos;s name.
          </p>
        </div>
      )}

      {boardPicker(
        "attendance",
        "Attendance · dashboard → Monday",
        "One item per day per shift: present, scheduled, absent, called out, PTO, and who was out. Built from the attendance recorded while the admin dashboard is open; today and yesterday are kept up to date."
      )}

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          onClick={async () => {
            if (await save()) flash(true, "Saved");
          }}
          disabled={saving}
          className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-500 disabled:opacity-50"
        >
          {saving ? "Saving…" : "Save"}
        </button>
        <button onClick={test} disabled={!!busy} className="rounded-md border border-zinc-700 px-4 py-2 text-sm text-zinc-200 hover:bg-zinc-800 disabled:opacity-50">
          {busy === "test" ? "Testing…" : "Test connection"}
        </button>
        <button onClick={syncNow} disabled={!!busy} className="rounded-md border border-zinc-700 px-4 py-2 text-sm text-zinc-200 hover:bg-zinc-800 disabled:opacity-50">
          {busy === "sync" ? "Syncing…" : "Sync now"}
        </button>
        {msg && <span className={`text-sm ${msg.ok ? "text-green-400" : "text-red-400"}`}>{msg.text}</span>}
      </div>

      {cfg.lastSync && (
        <div className="mt-3 rounded-md border border-zinc-800 bg-zinc-950 p-3 text-xs">
          <div className={cfg.lastSync.ok ? "text-zinc-400" : "text-amber-400"}>
            Last sync {new Date(cfg.lastSync.at).toLocaleString()}
            {cfg.lastSync.ok ? "" : " · needs attention"}
          </div>
          <ul className="mt-1 flex flex-col gap-0.5 text-zinc-300">
            {cfg.lastSync.lines.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function PlanView({ plan, board }: { plan: Plan; board: string }) {
  const section = (title: string, tone: string, rows: React.ReactNode[]) =>
    rows.length > 0 && (
      <div>
        <div className={`font-medium ${tone}`}>
          {title} ({rows.length})
        </div>
        <ul className="ml-3 mt-0.5 flex flex-col gap-0.5 text-zinc-300">{rows}</ul>
      </div>
    );
  const nothing =
    !plan.create.length && !plan.update.length && !plan.terminate.length &&
    !plan.reactivate.length && !plan.link.length;
  return (
    <div className="flex flex-col gap-2 rounded border border-zinc-800 bg-zinc-900 p-2 text-xs">
      <div className="text-zinc-500">
        {board} · {plan.unchanged} already in step
      </div>
      {nothing && <div className="text-green-400">Everything already matches Monday.</div>}
      {section("Add", "text-green-400", plan.create.map((c) => (
        <li key={c.itemId}>
          {c.fields.name}
          {c.fields.employeeNumber && <span className="text-zinc-500"> · #{c.fields.employeeNumber}</span>}
          {c.fields.shift && <span className="text-zinc-500"> · {c.fields.shift.toLowerCase()} shift</span>}
        </li>
      )))}
      {section("Match up", "text-sky-400", plan.link.map((l) => (
        <li key={l.itemId}>
          {l.name} <span className="text-zinc-500">by {l.by === "number" ? "Employee #" : "name"}</span>
        </li>
      )))}
      {section("Update", "text-sky-400", plan.update.map((u) => (
        <li key={u.itemId}>
          {u.name}:{" "}
          <span className="text-zinc-400">
            {u.changes
              .map((c) => `${FIELD_LABEL[c.field] ?? c.field} ${c.from ?? "—"} → ${c.to}`)
              .join("; ")}
          </span>
        </li>
      )))}
      {section("Reactivate", "text-green-400", plan.reactivate.map((r) => <li key={r.itemId}>{r.name}</li>))}
      {section("Terminate", "text-red-400", plan.terminate.map((t) => <li key={t.itemId}>{t.name}</li>))}
      {section("Skipped", "text-amber-400", plan.skipped.map((s) => (
        <li key={s.itemId}>
          {s.name}: <span className="text-zinc-400">{s.reason}</span>
        </li>
      )))}
      {plan.notOnMonday.length > 0 && (
        <details>
          <summary className="cursor-pointer text-zinc-400">
            On the dashboard but not on Monday ({plan.notOnMonday.length}), left as they are
          </summary>
          <ul className="ml-3 mt-0.5 flex flex-col gap-0.5 text-zinc-300">
            {plan.notOnMonday.map((n) => (
              <li key={n.employeeId}>{n.name}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
