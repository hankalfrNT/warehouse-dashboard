import { NextResponse } from "next/server";
import { requireStaff } from "@/lib/rbac";
import { getActorName } from "@/lib/activity";
import { loadAssignmentSheet, renderPdf, renderXlsx } from "@/lib/assignmentExport";

export const dynamic = "force-dynamic";

// GET ?format=pdf|xlsx&shift=current|all — the day's assignments (name,
// position, open side tasks, lunch) as a download. Same access as the Assign
// page: any panel user.
export async function GET(req: Request) {
  if (!(await requireStaff()))
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const url = new URL(req.url);
  const format = url.searchParams.get("format") === "xlsx" ? "xlsx" : "pdf";
  const scope = url.searchParams.get("shift") === "all" ? "all" : "current";

  const sheet = await loadAssignmentSheet(scope, await getActorName());
  const name = `assignments-${sheet.dateKey}${scope === "all" ? "-all-shifts" : ""}`;

  if (format === "xlsx") {
    const body = await renderXlsx(sheet);
    return new NextResponse(new Uint8Array(body), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${name}.xlsx"`,
        "Cache-Control": "no-store",
      },
    });
  }
  const body = await renderPdf(sheet);
  return new NextResponse(new Uint8Array(body), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${name}.pdf"`,
      "Cache-Control": "no-store",
    },
  });
}
