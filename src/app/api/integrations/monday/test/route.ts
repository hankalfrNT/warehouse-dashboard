import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/rbac";
import { testConnection } from "@/lib/monday/sync";

export const dynamic = "force-dynamic";

// POST — check the saved token against Monday.
export async function POST() {
  if (!(await requireAdmin()))
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    return NextResponse.json({ ok: true, message: await testConnection() });
  } catch (e) {
    return NextResponse.json({ ok: false, message: e instanceof Error ? e.message : String(e) });
  }
}
