import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/rbac";
import { logActivity } from "@/lib/activity";
import { publicConfig, readMondayConfig, writeMondayConfig } from "@/lib/monday/config";

export const dynamic = "force-dynamic";

// GET — Monday settings for the active location. Never includes the token,
// only whether one is saved.
export async function GET() {
  if (!(await requireAdmin()))
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  return NextResponse.json(publicConfig(await readMondayConfig()));
}

// PUT — partial save. A blank token keeps the stored one.
export async function PUT(req: Request) {
  if (!(await requireAdmin()))
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object")
    return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  await writeMondayConfig(body);
  await logActivity("Integration", "Updated Monday.com settings");
  return NextResponse.json(publicConfig(await readMondayConfig()));
}
