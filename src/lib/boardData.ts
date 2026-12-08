import { auth } from "@/lib/auth";
import { scheduleMondaySync } from "@/lib/monday/sync";
import { prisma } from "@/lib/prisma";
import { splitNotices } from "@/lib/announcements";
import {
  getDashboardName,
  getRotationConfig,
  getScrollSpeed,
  getBranding,
  getShiftBounds,
} from "@/lib/settings";
import { applyDueSchedules } from "@/lib/scheduleServer";
import { getActiveLaborShare } from "@/lib/laborShareServer";
import {
  getEmployeeDockStatuses,
  getDockSchedule,
  normalizeName,
} from "@/lib/opendock";
import { APP_VERSION } from "@/lib/version";

// Fetch every prop the public board needs, scoped to the active location.
// Shared by the root board (/) and each fleet screen (/screen/[token]); a
// screen wraps this in runWithLocation() to pin it to that screen's location.
export async function fetchBoardProps() {
  const session = await auth();
  const now = new Date();
  // If a plan was scheduled for today, push it onto the live board (once/day).
  await applyDueSchedules(now);
  // Wall displays refresh all day, so they keep the Monday sync cycle turning
  // even when nobody has the admin panel open. Throttled; no-op when off.
  await scheduleMondaySync();

  const [positions, employees, jobs, activeNotices, dashboardName] =
    await Promise.all([
      prisma.position.findMany({
        orderBy: [{ sortOrder: "asc" }, { title: "asc" }],
      }),
      prisma.employee.findMany({
        where: { terminatedAt: null },
        // These props are serialized into the page a wall display renders, and
        // anyone with the screen URL can read them. Admin-only fields must not
        // ride along: omit them here rather than trusting every component
        // downstream not to render them. (passwordHash is omitted globally in
        // src/lib/prisma.ts.)
        omit: { employeeNumber: true, misc1: true, misc2: true },
        include: {
          position: true,
          roles: true,
          capabilities: { orderBy: [{ sortOrder: "asc" }, { name: "asc" }] },
        },
        orderBy: { name: "asc" },
      }),
      prisma.job.findMany({
        include: { assignedEmployee: { include: { position: true } } },
        orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
      }),
      // Notices live now — started and not expired — oldest first.
      prisma.announcement.findMany({
        where: {
          AND: [
            { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
            { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          ],
        },
        orderBy: { createdAt: "asc" },
      }),
      getDashboardName(),
    ]);

  // Handoff notes must come from the server render, not a browser fetch: a wall
  // display has no session or cookie, so an API call from the page would resolve
  // to the default location and show the wrong warehouse's note. Here we're
  // already inside the screen's pinned location.
  const shiftNotes = Object.fromEntries(
    (await prisma.shiftNote.findMany()).map((n) => [n.shift, n.message])
  );

  const rotation = await getRotationConfig();
  const scrollSpeed = await getScrollSpeed();
  const branding = await getBranding();
  const shiftBounds = await getShiftBounds();
  const laborShare = await getActiveLaborShare(now);

  // Live dock statuses from Opendock (empty unless the integration is on),
  // matched to each employee by the appointment tag that carries their name.
  const dockStatuses = await getEmployeeDockStatuses();
  const employeesWithDock = employees.map((e) => ({
    ...e,
    dockStatus: dockStatuses[normalizeName(e.name)] ?? null,
  }));

  // Today's dock schedule, only when the board is set to rotate through it.
  const dockSchedule = rotation.dock ? await getDockSchedule(now) : null;

  const { visible } = splitNotices(activeNotices);

  return {
    positions,
    employees: employeesWithDock,
    jobs,
    isAdmin: !!session?.user,
    announcements: visible.map((n) => n.message),
    renderedAt: now.toISOString(),
    title: dashboardName,
    shiftNotes,
    rotatingUrl: rotation.url,
    rotationSeconds: rotation.seconds,
    rotatingEnabled: rotation.enabled,
    dockSchedule,
    dockHidden: rotation.dockHidden,
    scrollSpeed,
    branding,
    laborShare,
    version: APP_VERSION,
    shiftBounds,
  };
}
