"use client";

import { useState } from "react";

// Assign page: download today's assignments (name, position, open side tasks,
// lunch) as a PDF or Excel file, for the current shift or all shifts.
export function AssignmentExport() {
  const [scope, setScope] = useState<"current" | "all">("current");
  const href = (format: "pdf" | "xlsx") =>
    `/api/assignments/export?format=${format}&shift=${scope}`;
  const btn =
    "rounded-md border border-zinc-700 px-3 py-1.5 text-sm text-zinc-300 hover:border-emerald-500 hover:text-emerald-400";
  return (
    <div className="flex items-center gap-2">
      <select
        aria-label="Shifts to export"
        value={scope}
        onChange={(e) => setScope(e.target.value as "current" | "all")}
        className="rounded-md border border-zinc-700 bg-zinc-800 px-2 py-1.5 text-sm text-zinc-200"
      >
        <option value="current">Current shift</option>
        <option value="all">All shifts</option>
      </select>
      <a href={href("pdf")} download className={btn}>
        Export PDF
      </a>
      <a href={href("xlsx")} download className={btn}>
        Export Excel
      </a>
    </div>
  );
}
