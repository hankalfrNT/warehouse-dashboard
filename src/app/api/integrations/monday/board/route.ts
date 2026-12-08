import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/rbac";
import { describeBoard } from "@/lib/monday/sync";
import {
  ATTENDANCE_FIELDS,
  EMPLOYEE_FIELDS,
  JOB_FIELDS,
  guessColumns,
  parseBoardId,
} from "@/lib/monday/mapping";

export const dynamic = "force-dynamic";

const FIELDS = {
  employees: EMPLOYEE_FIELDS,
  jobs: JOB_FIELDS,
  attendance: ATTENDANCE_FIELDS,
} as const;

// POST { boardId, kind } — a board's columns plus a suggested mapping, for the
// column pickers on the settings page. boardId may be a full board URL.
export async function POST(req: Request) {
  if (!(await requireAdmin()))
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const body = await req.json().catch(() => ({}));
  const boardId = parseBoardId(body.boardId);
  const fields = FIELDS[body.kind as keyof typeof FIELDS];
  if (!boardId)
    return NextResponse.json({ error: "Paste the board's link or its number" }, { status: 400 });
  if (!fields) return NextResponse.json({ error: "Unknown board kind" }, { status: 400 });
  try {
    const board = await describeBoard(boardId);
    return NextResponse.json({
      boardId,
      name: board.name,
      columns: board.columns,
      groups: board.groups,
      suggested: guessColumns(board.columns, fields),
    });
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : String(e) },
      { status: 502 }
    );
  }
}
