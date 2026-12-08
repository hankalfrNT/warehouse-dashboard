import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/rbac";
import { runSync } from "@/lib/monday/sync";

export const dynamic = "force-dynamic";

// POST — run a full sync now (side tasks, attendance, and employees when
// auto-apply is on) instead of waiting for the background cycle.
export async function POST() {
  if (!(await requireAdmin()))
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  return NextResponse.json(await runSync());
}
