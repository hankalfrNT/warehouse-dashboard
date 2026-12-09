// Loads and renders the Assign page's "who's where" export as PDF or Excel.
// What goes on the sheet is decided in src/lib/assignmentSheet.ts.
import ExcelJS from "exceljs";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { prisma } from "@/lib/prisma";
import { getActiveLocation } from "@/lib/location";
import { getDashboardName, getShiftBounds } from "@/lib/settings";
import { getActiveLaborShare } from "@/lib/laborShareServer";
import { currentShift } from "@/lib/shift";
import { APP_TZ, easternDateKey } from "@/lib/time";
import {
  buildAssignmentSheet,
  type SheetScope,
  type SheetSection,
} from "@/lib/assignmentSheet";

export type AssignmentSheet = {
  title: string;
  subtitle: string;
  generated: string;
  dateKey: string;
  sections: SheetSection[];
};

// Brand colours (Nature's Touch): dark green header, cream banding.
const GREEN = { r: 0x00 / 255, g: 0x56 / 255, b: 0x41 / 255 };
const CREAM = { r: 0xfc / 255, g: 0xf3 / 255, b: 0xde / 255 };
const GREEN_HEX = "FF005641";
const CREAM_HEX = "FFFCF3DE";

export async function loadAssignmentSheet(
  scope: SheetScope,
  generatedBy: string | null,
  now = new Date()
): Promise<AssignmentSheet> {
  const bounds = await getShiftBounds();
  const shiftNow = currentShift(now, bounds);
  const [employees, jobs, laborShare, location, dashboardName] = await Promise.all([
    prisma.employee.findMany({
      where: { terminatedAt: null },
      select: {
        id: true,
        name: true,
        shift: true,
        attendance: true,
        comingInAt: true,
        coverUntil: true,
        lunchStart: true,
        lunchEnd: true,
        position: { select: { title: true, sortOrder: true } },
      },
    }),
    prisma.job.findMany({
      where: { status: { not: "DONE" }, assignedEmployeeId: { not: null } },
      select: { title: true, status: true, priority: true, dueDate: true, assignedEmployeeId: true },
    }),
    getActiveLaborShare(now),
    getActiveLocation(),
    getDashboardName(),
  ]);

  const positions = await prisma.position.findMany({ select: { id: true, title: true, sortOrder: true } });
  const posById = new Map(positions.map((p) => [p.id, p]));

  const sections = buildAssignmentSheet({
    employees,
    jobs,
    laborShare: laborShare.map((w) => ({
      name: w.name,
      shift: w.shift,
      position: w.positionId ? posById.get(w.positionId) ?? null : null,
    })),
    scope,
    now,
    bounds,
    currentShift: shiftNow,
  });

  const day = now.toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: APP_TZ,
  });
  const time = now.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: APP_TZ });
  const place = location?.name && location.name !== dashboardName ? `${dashboardName} · ${location.name}` : dashboardName;
  return {
    title: `Daily Assignments · ${place}`,
    subtitle: `${day} · ${scope === "all" ? "All shifts" : sections[0].label}`,
    generated: `Generated ${time}${generatedBy ? ` by ${generatedBy}` : ""}`,
    dateKey: easternDateKey(now),
    sections,
  };
}

// ---- Excel -----------------------------------------------------------------

export async function renderXlsx(sheet: AssignmentSheet): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.created = new Date();
  const ws = wb.addWorksheet("Assignments", {
    pageSetup: { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  ws.columns = [
    { key: "name", width: 28 },
    { key: "position", width: 24 },
    { key: "tasks", width: 60 },
    { key: "lunch", width: 22 },
  ];

  ws.addRow([sheet.title]).font = { bold: true, size: 14, color: { argb: GREEN_HEX } };
  ws.addRow([sheet.subtitle]).font = { size: 11 };
  ws.addRow([sheet.generated]).font = { size: 9, italic: true, color: { argb: "FF666666" } };

  const multi = sheet.sections.length > 1;
  for (const section of sheet.sections) {
    ws.addRow([]);
    if (multi) ws.addRow([`${section.label} (${section.rows.length})`]).font = { bold: true, size: 12 };
    const head = ws.addRow(["Employee", "Position", "Tasks", "Lunch"]);
    head.eachCell((c) => {
      c.font = { bold: true, color: { argb: "FFFFFFFF" } };
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: GREEN_HEX } };
    });
    if (!section.rows.length) ws.addRow(["Nobody assigned on this shift yet"]).font = { italic: true };
    section.rows.forEach((r, i) => {
      const row = ws.addRow([
        r.laborShare ? `${r.name} (labor share)` : r.name,
        r.position,
        r.tasks.join("\n"),
        r.lunch,
      ]);
      row.alignment = { vertical: "top", wrapText: true };
      if (i % 2 === 1)
        row.eachCell({ includeEmpty: true }, (c) => {
          c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: CREAM_HEX } };
        });
    });
  }
  // A single section's header sits on row 5: keep it visible when scrolling.
  if (!multi) ws.views = [{ state: "frozen", ySplit: 5 }];

  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ---- PDF -------------------------------------------------------------------

// Standard PDF fonts only cover Windows-1252. Swap anything else for a close
// ASCII form (accents dropped) or "?" so an unusual name can't fail the export.
function safe(text: string, font: PDFFont): string {
  try {
    font.encodeText(text);
    return text;
  } catch {
    return [...text]
      .map((ch) => {
        try {
          font.encodeText(ch);
          return ch;
        } catch {
          const plain = ch.normalize("NFD").replace(/[̀-ͯ]/g, "");
          try {
            font.encodeText(plain);
            return plain;
          } catch {
            return "?";
          }
        }
      })
      .join("");
  }
}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width) line = next;
      else {
        if (line) out.push(line);
        // A single word wider than the column is cut to fit.
        let w = word;
        while (font.widthOfTextAtSize(w, size) > width && w.length > 1) w = w.slice(0, -1);
        line = w;
      }
    }
    out.push(line);
  }
  return out;
}

export async function renderPdf(sheet: AssignmentSheet): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(sheet.title);
  doc.setCreator("Warehouse Dashboard");
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const W = 792; // US Letter, landscape
  const H = 612;
  const M = 36;
  const SIZE = 10;
  const LINE = 13;
  const PAD = 5;
  const colW = [165, 145, 270, 140];
  const colX = colW.reduce<number[]>((xs, _w, i) => [...xs, i ? xs[i - 1] + colW[i - 1] : M], []);
  const tableW = colW.reduce((a, b) => a + b, 0);

  let page: PDFPage = doc.addPage([W, H]);
  let y = H - M;

  const text = (s: string, x: number, yy: number, f = font, size = SIZE, color = rgb(0.1, 0.1, 0.1)) =>
    page.drawText(safe(s, f), { x, y: yy, font: f, size, color });

  const header = () => {
    page.drawRectangle({ x: M, y: y - LINE - PAD, width: tableW, height: LINE + PAD * 2 - 2, color: rgb(GREEN.r, GREEN.g, GREEN.b) });
    ["Employee", "Position", "Tasks", "Lunch"].forEach((h, i) =>
      text(h, colX[i] + PAD, y - LINE + 2, bold, SIZE, rgb(1, 1, 1))
    );
    y -= LINE + PAD * 2;
  };
  const newPage = (withHeader: boolean) => {
    page = doc.addPage([W, H]);
    y = H - M;
    if (withHeader) header();
  };

  // Title block (first page only).
  text(sheet.title, M, y - 16, bold, 16, rgb(GREEN.r, GREEN.g, GREEN.b));
  y -= 34;
  text(sheet.subtitle, M, y, font, 11);
  y -= 15;
  text(sheet.generated, M, y, font, 8, rgb(0.45, 0.45, 0.45));
  y -= 20;

  const multi = sheet.sections.length > 1;
  for (const section of sheet.sections) {
    if (y < M + 80) newPage(false);
    if (multi) {
      text(`${section.label} (${section.rows.length})`, M, y - 12, bold, 12);
      y -= 22;
    }
    header();
    if (!section.rows.length) {
      text("Nobody assigned on this shift yet.", M + PAD, y - LINE + 2, font, SIZE, rgb(0.4, 0.4, 0.4));
      y -= LINE + PAD * 2;
    }
    section.rows.forEach((r, i) => {
      const cells = [
        wrap(safe(r.laborShare ? `${r.name} (labor share)` : r.name, font), font, SIZE, colW[0] - PAD * 2),
        wrap(safe(r.position, font), font, SIZE, colW[1] - PAD * 2),
        r.tasks.length
          ? r.tasks.flatMap((t) => wrap(safe(`• ${t}`, font), font, SIZE, colW[2] - PAD * 2))
          : [""],
        wrap(safe(r.lunch, font), font, SIZE, colW[3] - PAD * 2),
      ];
      const h = Math.max(...cells.map((c) => c.length)) * LINE + PAD * 2;
      if (y - h < M + 20) newPage(true);
      if (i % 2 === 1)
        page.drawRectangle({ x: M, y: y - h, width: tableW, height: h, color: rgb(CREAM.r, CREAM.g, CREAM.b) });
      cells.forEach((lines, c) =>
        lines.forEach((ln, k) => ln && text(ln, colX[c] + PAD, y - PAD - LINE * (k + 1) + 3))
      );
      page.drawLine({
        start: { x: M, y: y - h },
        end: { x: M + tableW, y: y - h },
        thickness: 0.5,
        color: rgb(0.85, 0.85, 0.85),
      });
      y -= h;
    });
    y -= 16;
  }

  const pages = doc.getPages();
  pages.forEach((p, i) =>
    p.drawText(`Page ${i + 1} of ${pages.length}`, {
      x: W - M - 60,
      y: M / 2,
      size: 8,
      font,
      color: rgb(0.5, 0.5, 0.5),
    })
  );
  return doc.save();
}
