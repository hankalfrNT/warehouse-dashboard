// Monday.com integration settings, per location, in LocationSetting under
// monday.* keys (the same store Opendock uses). The API token is read here but
// never returned by publicConfig(); the browser only learns whether one is set.
import { prisma, getActiveLocationId } from "@/lib/prisma";
import {
  DEFAULT_JOB_STATUS_LABELS,
  parseBoardId,
  type ColumnMap,
  type JobStatusLabels,
} from "./mapping";

const KEY = {
  enabled: "monday.enabled",
  token: "monday.token",
  intervalSeconds: "monday.intervalSeconds",
  empBoard: "monday.employees.boardId",
  empMap: "monday.employees.map",
  empActive: "monday.employees.activeLabels",
  empTermed: "monday.employees.termedLabels",
  empAuto: "monday.employees.auto",
  jobBoard: "monday.jobs.boardId",
  jobMap: "monday.jobs.map",
  jobLabels: "monday.jobs.labels",
  attBoard: "monday.attendance.boardId",
  attMap: "monday.attendance.map",
  lastSync: "monday.lastSync",
} as const;

export const DEFAULT_INTERVAL_SECONDS = 120;
export const MIN_INTERVAL_SECONDS = 60;
export const MAX_INTERVAL_SECONDS = 3600;

export function clampInterval(v: unknown): number {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_INTERVAL_SECONDS;
  return Math.min(MAX_INTERVAL_SECONDS, Math.max(MIN_INTERVAL_SECONDS, n));
}

export type SyncStatus = {
  at: string;
  ok: boolean;
  lines: string[];
};

export type MondayConfig = {
  enabled: boolean;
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
  lastSync: SyncStatus | null;
};

export type MondayConfigFull = MondayConfig & { token: string };
export type MondayConfigPublic = MondayConfig & { hasToken: boolean };

function json<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

export async function readMondayConfig(): Promise<MondayConfigFull> {
  const locationId = await getActiveLocationId();
  const rows = locationId
    ? await prisma.locationSetting.findMany({
        where: { locationId, key: { in: Object.values(KEY) } },
      })
    : [];
  const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    enabled: m[KEY.enabled] === "true",
    token: m[KEY.token] ?? "",
    intervalSeconds: clampInterval(m[KEY.intervalSeconds]),
    employees: {
      boardId: m[KEY.empBoard] ?? "",
      map: json<ColumnMap>(m[KEY.empMap], {}),
      activeLabels: m[KEY.empActive] ?? "Active",
      termedLabels: m[KEY.empTermed] ?? "Termed, Terminated",
      auto: m[KEY.empAuto] === "true",
    },
    jobs: {
      boardId: m[KEY.jobBoard] ?? "",
      map: json<ColumnMap>(m[KEY.jobMap], {}),
      labels: { ...DEFAULT_JOB_STATUS_LABELS, ...json<Partial<JobStatusLabels>>(m[KEY.jobLabels], {}) },
    },
    attendance: {
      boardId: m[KEY.attBoard] ?? "",
      map: json<ColumnMap>(m[KEY.attMap], {}),
    },
    lastSync: json<SyncStatus | null>(m[KEY.lastSync], null),
  };
}

export function publicConfig(c: MondayConfigFull): MondayConfigPublic {
  const { token, ...rest } = c;
  return { ...rest, hasToken: !!token };
}

async function set(key: string, value: string) {
  const locationId = await getActiveLocationId();
  if (!locationId) return;
  await prisma.locationSetting.upsert({
    where: { locationId_key: { locationId, key } },
    update: { value },
    create: { locationId, key, value },
  });
}

function cleanMap(v: unknown): ColumnMap {
  const out: ColumnMap = {};
  if (v && typeof v === "object")
    for (const [k, id] of Object.entries(v as Record<string, unknown>))
      if (typeof id === "string" && id.trim()) out[k] = id.trim();
  return out;
}

// Partial update from the settings form. A blank token is ignored so saving
// other fields never clears the stored secret; `clearToken` removes it.
export async function writeMondayConfig(body: Record<string, unknown>): Promise<void> {
  const obj = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : null);
  if (body.enabled !== undefined) await set(KEY.enabled, body.enabled ? "true" : "false");
  if (typeof body.token === "string" && body.token.trim()) await set(KEY.token, body.token.trim());
  if (body.clearToken === true) await set(KEY.token, "");
  if (body.intervalSeconds !== undefined)
    await set(KEY.intervalSeconds, String(clampInterval(body.intervalSeconds)));

  const emp = obj(body.employees);
  if (emp) {
    if (emp.boardId !== undefined) await set(KEY.empBoard, parseBoardId(String(emp.boardId)));
    if (emp.map !== undefined) await set(KEY.empMap, JSON.stringify(cleanMap(emp.map)));
    if (typeof emp.activeLabels === "string") await set(KEY.empActive, emp.activeLabels);
    if (typeof emp.termedLabels === "string") await set(KEY.empTermed, emp.termedLabels);
    if (emp.auto !== undefined) await set(KEY.empAuto, emp.auto ? "true" : "false");
  }
  const jobs = obj(body.jobs);
  if (jobs) {
    if (jobs.boardId !== undefined) await set(KEY.jobBoard, parseBoardId(String(jobs.boardId)));
    if (jobs.map !== undefined) await set(KEY.jobMap, JSON.stringify(cleanMap(jobs.map)));
    const labels = obj(jobs.labels);
    if (labels) {
      const clean: Partial<JobStatusLabels> = {};
      for (const k of Object.keys(DEFAULT_JOB_STATUS_LABELS) as (keyof JobStatusLabels)[])
        if (typeof labels[k] === "string" && (labels[k] as string).trim())
          clean[k] = (labels[k] as string).trim();
      await set(KEY.jobLabels, JSON.stringify(clean));
    }
  }
  const att = obj(body.attendance);
  if (att) {
    if (att.boardId !== undefined) await set(KEY.attBoard, parseBoardId(String(att.boardId)));
    if (att.map !== undefined) await set(KEY.attMap, JSON.stringify(cleanMap(att.map)));
  }
}

export async function writeSyncStatus(status: SyncStatus): Promise<void> {
  await set(KEY.lastSync, JSON.stringify(status));
}
