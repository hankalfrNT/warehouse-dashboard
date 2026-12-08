import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/rbac";
import { applyEmployees, previewEmployees } from "@/lib/monday/sync";

export const dynamic = "force-dynamic";

const fail = (e: unknown) =>
  NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });

// GET — what syncing the Monday employee board would change. Changes nothing.
export async function GET() {
  if (!(await requireAdmin()))
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    return NextResponse.json(await previewEmployees());
  } catch (e) {
    return fail(e);
  }
}

// POST — apply it. Re-plans from live data on the server; the signed-in admin
// is never terminated by a sync.
export async function POST() {
  const session = await requireAdmin();
  if (!session) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    return NextResponse.json({ plan: await applyEmployees(session.user.id) });
  } catch (e) {
    return fail(e);
  }
}
