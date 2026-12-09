/**
 * Comprehensive functional test suite for the warehouse dashboard.
 *
 * Run with the dev server up (localhost:3000):
 *   npx tsx scripts/test-suite.ts
 *
 * Covers: pure lib functions (time, shift, announcements, priority), then seeds
 * a realistic dataset (50 employees across shifts/positions/attendance, 8
 * positions, 5 equipment, 10 notices incl pinned/scheduled/expired) and asserts
 * the DB-query + grouping/sort logic and the public HTTP API against it.
 */
import "dotenv/config";
import bcrypt from "bcryptjs";
import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import {
  appMinutes,
  easternDateKey,
  easternDateTimeInput,
  easternInputToUtcISO,
} from "@/lib/time";
import {
  currentShift,
  shiftEndDate,
  SHIFTS,
  effectiveShift,
  comingInShift,
  DEFAULT_SHIFT_BOUNDS,
} from "@/lib/shift";
import {
  frameAncestors,
  frameAncestorsCsp,
  crossSiteCookies,
  crossSiteCookieOptions,
} from "@/lib/embed";
import {
  usableSpan,
  fitsInWindow,
  outsideWindow,
  windowProblem,
  windowFor,
  toClock,
} from "@/lib/lunchWindow";
import {
  lunchConflicts,
  slotsNeeded,
  cleanCapacity,
  lunchGroupKey,
} from "@/lib/lunchCapacity";
import {
  normalizeDate,
  normalizeBirthday,
  inferDateStyle,
  matchPosition,
  suggestPositions,
} from "@/lib/importValues";
import { splitNotices, MAX_VISIBLE_NOTICES } from "@/lib/announcements";
import { buildAssignmentSheet, lunchText, taskText } from "@/lib/assignmentSheet";
import {
  parseBoardId,
  parseShiftLabel,
  guessColumns,
  validColumnMap,
  encodeValue,
  colDate,
  planEmployeeSync,
  decideJobDirection,
  jobFingerprint,
  itemToJobFields,
  jobToFields,
  resolveEmployeeName,
  summarizeAttendance,
  shiftLabelFor,
  DEFAULT_JOB_STATUS_LABELS,
  EMPLOYEE_FIELDS,
  JOB_FIELDS,
  type MondayItem,
  type LocalEmployee,
} from "@/lib/monday/mapping";
import {
  priorityLabel,
  priorityBadgeClass,
  PRIORITY_LEVELS,
} from "@/lib/priority";
import {
  taskDueState,
  dueStateBadgeClass,
  DUE_STATE_LABEL,
} from "@/lib/tasks";
import {
  getDashboardName,
  setDashboardName,
  DEFAULT_DASHBOARD_NAME,
} from "@/lib/settings";
import { upcomingScheduleDates, isScheduleDate } from "@/lib/schedule";
import { applyDueSchedules } from "@/lib/scheduleServer";
import {
  anniversaryYears,
  anniversaryYearsThisMonth,
  isBirthday,
} from "@/lib/celebrations";

// ---- tiny test harness -----------------------------------------------------
let currentGroup = "";
const groups: Record<string, { pass: number; fail: number }> = {};
const failures: string[] = [];
function group(name: string) {
  currentGroup = name;
  groups[name] ??= { pass: 0, fail: 0 };
}
function ok(name: string, cond: boolean, detail?: string) {
  const g = (groups[currentGroup] ??= { pass: 0, fail: 0 });
  if (cond) g.pass++;
  else {
    g.fail++;
    failures.push(`[${currentGroup}] ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
function eq(name: string, actual: unknown, expected: unknown) {
  ok(
    name,
    JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
  );
}

// A Date at a given Eastern wall-clock time ("YYYY-MM-DDTHH:mm").
const easternAt = (input: string) => new Date(easternInputToUtcISO(input));

// ===========================================================================
// UNIT TESTS — pure functions
// ===========================================================================
function unitTests() {
  group("time.appMinutes");
  eq("14:30 EDT", appMinutes(easternAt("2026-07-04T14:30")), 870);
  eq("09:05 EST", appMinutes(easternAt("2026-01-15T09:05")), 545);
  eq("00:00 EDT", appMinutes(easternAt("2026-07-04T00:00")), 0);

  group("time.easternDateKey");
  eq("late evening", easternDateKey(easternAt("2026-07-04T23:30")), "2026-07-04");
  eq(
    "UTC next-day but ET same-day",
    easternDateKey(new Date("2026-07-05T03:00:00Z")),
    "2026-07-04"
  );

  group("time.easternDateTimeInput");
  eq(
    "formats ET wall time",
    easternDateTimeInput(easternAt("2026-07-04T14:30")),
    "2026-07-04T14:30"
  );

  group("time.easternInputToUtcISO");
  eq("EDT (-4)", easternInputToUtcISO("2026-07-04T12:00"), "2026-07-04T16:00:00.000Z");
  eq("EST (-5)", easternInputToUtcISO("2026-01-15T12:00"), "2026-01-15T17:00:00.000Z");
  eq(
    "round-trips through input",
    easternDateTimeInput(easternAt("2026-03-10T08:00")),
    "2026-03-10T08:00"
  );

  group("shift.currentShift");
  eq("06:00 → FIRST", currentShift(easternAt("2026-07-04T06:00")), "FIRST");
  eq("13:59 → FIRST", currentShift(easternAt("2026-07-04T13:59")), "FIRST");
  eq("14:00 → SECOND", currentShift(easternAt("2026-07-04T14:00")), "SECOND");
  eq("21:59 → SECOND", currentShift(easternAt("2026-07-04T21:59")), "SECOND");
  eq("22:00 → THIRD", currentShift(easternAt("2026-07-04T22:00")), "THIRD");
  eq("05:59 → THIRD", currentShift(easternAt("2026-07-04T05:59")), "THIRD");

  group("shift.shiftEndDate");
  eq(
    "FIRST ends 14:00",
    shiftEndDate("FIRST", easternAt("2026-07-04T09:00")).toISOString(),
    easternInputToUtcISO("2026-07-04T14:00")
  );
  eq(
    "SECOND ends 22:00",
    shiftEndDate("SECOND", easternAt("2026-07-04T18:00")).toISOString(),
    easternInputToUtcISO("2026-07-04T22:00")
  );
  eq(
    "THIRD before 10pm → today 06:00",
    shiftEndDate("THIRD", easternAt("2026-07-04T08:00")).toISOString(),
    easternInputToUtcISO("2026-07-04T06:00")
  );
  eq(
    "THIRD at/after 10pm → next day 06:00",
    shiftEndDate("THIRD", easternAt("2026-07-04T23:00")).toISOString(),
    easternInputToUtcISO("2026-07-05T06:00")
  );
  eq(
    "THIRD early morning (02:00) → today 06:00",
    shiftEndDate("THIRD", easternAt("2026-07-04T02:00")).toISOString(),
    easternInputToUtcISO("2026-07-04T06:00")
  );

  group("shift.SHIFTS labels");
  eq("FIRST label", SHIFTS.FIRST.label, "1st Shift");
  eq("SECOND label", SHIFTS.SECOND.label, "2nd Shift");
  eq("THIRD label", SHIFTS.THIRD.label, "3rd Shift");

  group("announcements.splitNotices");
  const mk = (n: number, pinned = false) =>
    Array.from({ length: n }, (_, i) => ({ id: `${pinned ? "p" : "u"}${i}`, pinned }));
  eq("cap constant", MAX_VISIBLE_NOTICES, 3);
  {
    const r = splitNotices(mk(8));
    eq("8 unpinned → 3 visible", r.visible.length, 3);
    eq("8 unpinned → 5 queued", r.queued.length, 5);
    eq("visible are oldest-first", r.visible.map((x) => x.id), ["u0", "u1", "u2"]);
  }
  {
    const r = splitNotices([...mk(2, true), ...mk(6)]);
    eq("2 pinned + 6 → 3 visible", r.visible.length, 3);
    eq("2 pinned + 6 → 5 queued", r.queued.length, 5);
    ok("pinned listed first", r.visible[0].pinned && r.visible[1].pinned);
  }
  {
    const r = splitNotices([...mk(3, true), ...mk(6)]);
    eq("3 pinned + 6 → 3 visible", r.visible.length, 3);
    eq("3 pinned + 6 → 6 queued", r.queued.length, 6);
  }
  {
    const r = splitNotices([...mk(7, true), ...mk(2)]);
    eq("7 pinned override cap → 7 visible", r.visible.length, 7);
    eq("7 pinned → all unpinned queued", r.queued.length, 2);
  }
  {
    const r = splitNotices(mk(2));
    eq("2 (< cap) → all visible", r.visible.length, 2);
    eq("2 (< cap) → none queued", r.queued.length, 0);
  }
  {
    const r = splitNotices([]);
    eq("empty visible", r.visible.length, 0);
    eq("empty queued", r.queued.length, 0);
  }
  {
    // pinned mixed into the middle still sort to the front
    const mixed = [
      { id: "a", pinned: false },
      { id: "b", pinned: true },
      { id: "c", pinned: false },
    ];
    ok("pinned floats to front", splitNotices(mixed).visible[0].id === "b");
  }

  group("priority");
  eq("label 0", priorityLabel(0), "Normal");
  eq("label 1", priorityLabel(1), "High");
  eq("label 2", priorityLabel(2), "Urgent");
  eq("label 3 clamps to Urgent", priorityLabel(3), "Urgent");
  ok("badge 0 is null", priorityBadgeClass(0) === null);
  ok("badge 1 amber", (priorityBadgeClass(1) ?? "").includes("amber"));
  ok("badge 2 red", (priorityBadgeClass(2) ?? "").includes("red"));
  eq("3 priority levels", PRIORITY_LEVELS.length, 3);

  group("tasks.taskDueState");
  // Anchor "now" at noon UTC on 2026-07-08 — comfortably inside the Eastern day
  // 2026-07-08 (08:00 EDT), so the Eastern calendar day is 2026-07-08.
  const dsNow = new Date("2026-07-08T12:00:00Z");
  eq("no due date → none", taskDueState(null, "ASSIGNED", dsNow), "none");
  eq(
    "yesterday, open → overdue",
    taskDueState("2026-07-07", "IN_PROGRESS", dsNow),
    "overdue"
  );
  eq(
    "today, open → due-today",
    taskDueState("2026-07-08", "ASSIGNED", dsNow),
    "due-today"
  );
  eq(
    "tomorrow, open → none",
    taskDueState("2026-07-09", "ASSIGNED", dsNow),
    "none"
  );
  eq("past but DONE → none", taskDueState("2026-07-01", "DONE", dsNow), "none");
  eq(
    "accepts a Date instance",
    taskDueState(new Date("2026-07-07T00:00:00Z"), "UNASSIGNED", dsNow),
    "overdue"
  );
  ok("overdue badge is red", (dueStateBadgeClass("overdue") ?? "").includes("red"));
  ok(
    "due-today badge is amber",
    (dueStateBadgeClass("due-today") ?? "").includes("amber")
  );
  ok("none badge is null", dueStateBadgeClass("none") === null);
  eq("overdue label", DUE_STATE_LABEL["overdue"], "Overdue");
  eq("due-today label", DUE_STATE_LABEL["due-today"], "Due today");

  group("schedule.upcomingScheduleDates");
  {
    const wed = easternAt("2026-07-08T12:00"); // a Wednesday
    const days = upcomingScheduleDates(wed);
    eq("7 upcoming days", days.length, 7);
    eq("dates in order", days.map((d) => d.date), [
      "2026-07-09",
      "2026-07-10",
      "2026-07-11",
      "2026-07-12",
      "2026-07-13",
      "2026-07-14",
      "2026-07-15",
    ]);
    ok("includes the weekend", days.some((d) => d.date === "2026-07-11") && days.some((d) => d.date === "2026-07-12"));
    ok("excludes today", days.every((d) => d.date !== "2026-07-08"));
    ok("isScheduleDate accepts in-window weekday", isScheduleDate("2026-07-09", wed));
    ok("isScheduleDate accepts in-window weekend", isScheduleDate("2026-07-11", wed));
    ok("isScheduleDate rejects today", !isScheduleDate("2026-07-08", wed));
    ok("isScheduleDate rejects beyond 7 days", !isScheduleDate("2026-07-16", wed));
  }

  group("celebrations");
  // Birthdays: only on the exact day. Anniversaries: the whole month.
  ok("birthday true on the day", isBirthday("1990-07-08", "2026-07-08"));
  ok("birthday false other days", !isBirthday("1990-07-09", "2026-07-08"));
  eq("anniversary (day) on the day", anniversaryYears("2020-07-08", "2026-07-08"), 6);
  eq("anniversary (day) null off the day", anniversaryYears("2020-07-09", "2026-07-08"), null);
  eq("anniversary (month) any day in month", anniversaryYearsThisMonth("2020-07-25", "2026-07-08"), 6);
  eq("anniversary (month) null other months", anniversaryYearsThisMonth("2020-06-25", "2026-07-08"), null);
  eq("anniversary (month) null under 1 year", anniversaryYearsThisMonth("2026-07-25", "2026-07-08"), null);

  // ---- spreadsheet import: date normalization ----------------------------
  group("importValues.normalizeDate");
  eq("already ISO", normalizeDate("2021-03-15"), "2021-03-15");
  eq("ISO with a time part", normalizeDate("2021-03-15T00:00:00Z"), "2021-03-15");
  eq("US slashes", normalizeDate("3/15/2021"), "2021-03-15");
  eq("US zero-padded", normalizeDate("03/15/2021"), "2021-03-15");
  eq("dashes", normalizeDate("3-15-2021"), "2021-03-15");
  eq("dots", normalizeDate("3.15.2021"), "2021-03-15");
  eq("two-digit year 21 -> 2021", normalizeDate("3/15/21"), "2021-03-15");
  eq("two-digit year 98 -> 1998", normalizeDate("3/15/98"), "1998-03-15");
  eq("leading 4-digit year", normalizeDate("2021/03/15"), "2021-03-15");
  eq("day over 12 forces DMY", normalizeDate("25/12/2021"), "2021-12-25");
  eq("explicit DMY style", normalizeDate("3/4/2021", "DMY"), "2021-04-03");
  eq("explicit MDY style", normalizeDate("3/4/2021", "MDY"), "2021-03-04");
  eq("named month, day first", normalizeDate("15-Mar-2021"), "2021-03-15");
  eq("named month, month first", normalizeDate("Mar 15 2021"), "2021-03-15");
  eq("named month with ordinal", normalizeDate("March 15th, 2021"), "2021-03-15");
  eq("a real Date cell", normalizeDate(new Date("2021-03-15T00:00:00Z")), "2021-03-15");
  eq("Excel serial number", normalizeDate(44270), "2021-03-15");
  eq("blank is null", normalizeDate(""), null);
  eq("nonsense is null", normalizeDate("not a date"), null);
  eq("impossible day is null", normalizeDate("2/30/2021"), null);
  eq("a bare year is not a date", normalizeDate(2021), null);

  group("importValues.inferDateStyle");
  eq("day over 12 anywhere -> DMY", inferDateStyle(["3/4/2021", "25/12/2021"]), "DMY");
  eq("month over 12 -> MDY", inferDateStyle(["3/25/2021", "3/4/2021"]), "MDY");
  eq("ambiguous defaults to MDY", inferDateStyle(["3/4/2021"]), "MDY");

  group("importValues.normalizeBirthday");
  eq("full date drops the year", normalizeBirthday("1992-07-08"), "0000-07-08");
  eq("US slashes", normalizeBirthday("7/8/1992"), "0000-07-08");
  eq("month/day only", normalizeBirthday("7/8"), "0000-07-08");
  eq("day over 12, no year", normalizeBirthday("25/12"), "0000-12-25");
  eq("Feb 29 is allowed", normalizeBirthday("2/29"), "0000-02-29");
  eq("blank is null", normalizeBirthday(""), null);

  // ---- spreadsheet import: position matching -----------------------------
  const POS = [
    { id: "p1", title: "Forklift Operator" },
    { id: "p2", title: "Receiving Clerk" },
    { id: "p3", title: "Shipping" },
  ];
  group("importValues.matchPosition");
  eq("exact", matchPosition("Forklift Operator", POS)?.id, "p1");
  eq("case-insensitive", matchPosition("forklift operator", POS)?.id, "p1");
  eq("ignores punctuation/spacing", matchPosition("Fork-Lift  Operator", POS)?.id, "p1");
  eq("no match returns null", matchPosition("Fokrlift Operator", POS), null);
  eq("blank returns null", matchPosition("", POS), null);

  group("importValues.suggestPositions");
  eq(
    "transposed letters",
    suggestPositions("Fokrlift Operator", POS)[0]?.id,
    "p1"
  );
  eq("dropped letter", suggestPositions("Shiping", POS)[0]?.id, "p3");
  eq("partial entry", suggestPositions("fork", POS)[0]?.id, "p1");
  eq("unrelated gets nothing", suggestPositions("Accounting Manager", POS).length, 0);

  // ---- per-position lunch capacity ---------------------------------------
  group("lunchCapacity.cleanCapacity");
  eq("default when blank", cleanCapacity(undefined), 1);
  eq("zero floors to 1 (nobody could ever eat)", cleanCapacity(0), 1);
  eq("negative floors to 1", cleanCapacity(-4), 1);
  eq("passes a real value", cleanCapacity(3), 3);
  eq("numeric string", cleanCapacity("2"), 2);
  eq("caps at 99", cleanCapacity(500), 99);
  eq("junk falls back to 1", cleanCapacity("abc"), 1);

  group("lunchCapacity.slotsNeeded");
  eq("4 people, 1 at a time", slotsNeeded(4, 1), 4);
  eq("4 people, 2 at a time", slotsNeeded(4, 2), 2);
  eq("5 people, 2 at a time", slotsNeeded(5, 2), 3);
  eq("nobody still needs a slot", slotsNeeded(0, 1), 1);

  group("lunchCapacity.lunchGroupKey");
  ok(
    "same position, different shift are separate groups",
    lunchGroupKey("p1", "FIRST") !== lunchGroupKey("p1", "SECOND")
  );
  eq(
    "no position groups together",
    lunchGroupKey(null, "FIRST"),
    lunchGroupKey(undefined, "FIRST")
  );

  group("lunchCapacity.lunchConflicts");
  const cap1 = () => 1;
  const row = (id: string, lunchStart: string | null, positionId = "p1", shift = "FIRST") =>
    ({ id, lunchStart, positionId, shift });

  const staggered = lunchConflicts(
    [row("a", "11:00"), row("b", "11:30"), row("c", "12:00")],
    cap1
  );
  eq("back-to-back lunches do not clash", staggered.get("a")?.over, false);
  eq("nor the middle one", staggered.get("b")?.over, false);
  eq("alone means concurrent 1", staggered.get("a")?.concurrent, 1);

  const overlapping = lunchConflicts([row("a", "11:00"), row("b", "11:15")], cap1);
  eq("overlap at capacity 1 is flagged", overlapping.get("a")?.over, true);
  eq("both sides flagged", overlapping.get("b")?.over, true);
  eq("concurrent counts both", overlapping.get("a")?.concurrent, 2);

  const allowed = lunchConflicts([row("a", "11:00"), row("b", "11:15")], () => 2);
  eq("same overlap is fine at capacity 2", allowed.get("a")?.over, false);

  const three = lunchConflicts(
    [row("a", "11:00"), row("b", "11:10"), row("c", "11:20")],
    () => 2
  );
  eq("three overlapping exceeds capacity 2", three.get("a")?.over, true);

  const crossPosition = lunchConflicts(
    [row("a", "11:00", "p1"), row("b", "11:00", "p2")],
    cap1
  );
  eq("different positions never clash", crossPosition.get("a")?.over, false);

  const crossShift = lunchConflicts(
    [row("a", "11:00", "p1", "FIRST"), row("b", "11:00", "p1", "THIRD")],
    cap1
  );
  eq("same position on different shifts never clash", crossShift.get("a")?.over, false);

  const unscheduled = lunchConflicts([row("a", null), row("b", "11:00")], cap1);
  eq("rows without a lunch are ignored", unscheduled.has("a"), false);
  eq("and do not inflate the count", unscheduled.get("b")?.concurrent, 1);

  // ---- embedding (iframe cookies + frame-ancestors) -----------------------
  group("embed.frameAncestors");
  // These read process.env, so each case sets it and the original is put back.
  const withEnv = <T,>(value: string | undefined, fn: () => T): T => {
    const had = Object.prototype.hasOwnProperty.call(
      process.env,
      "EMBED_FRAME_ANCESTORS"
    );
    const prev = process.env.EMBED_FRAME_ANCESTORS;
    if (value === undefined) delete process.env.EMBED_FRAME_ANCESTORS;
    else process.env.EMBED_FRAME_ANCESTORS = value;
    try {
      return fn();
    } finally {
      if (had) process.env.EMBED_FRAME_ANCESTORS = prev;
      else delete process.env.EMBED_FRAME_ANCESTORS;
    }
  };

  eq(
    "defaults to both Monday hosts",
    withEnv(undefined, frameAncestors),
    ["https://*.monday.com", "https://*.monday.app"]
  );
  eq("splits on spaces", withEnv("https://a.com https://b.com", frameAncestors), [
    "https://a.com",
    "https://b.com",
  ]);
  eq("splits on commas", withEnv("https://a.com,https://b.com", frameAncestors), [
    "https://a.com",
    "https://b.com",
  ]);
  eq('"none" disables embedding', withEnv("none", frameAncestors), []);
  eq('"NONE" too', withEnv("NONE", frameAncestors), []);
  eq("blank disables embedding", withEnv("   ", frameAncestors), []);
  eq("keeps a wildcard subdomain", withEnv("https://*.monday.app", frameAncestors), [
    "https://*.monday.app",
  ]);
  eq("keeps a port", withEnv("http://localhost:3000", frameAncestors), [
    "http://localhost:3000",
  ]);
  eq("keeps 'self'", withEnv("'self'", frameAncestors), ["'self'"]);
  // A malformed source makes a browser drop the whole directive, so junk is
  // filtered out rather than passed through.
  eq(
    "drops junk but keeps the good ones",
    withEnv("javascript:alert(1) https://ok.com not a host", frameAncestors),
    ["https://ok.com"]
  );
  eq("drops a bare hostname with no scheme", withEnv("monday.com", frameAncestors), []);
  eq("drops a path", withEnv("https://a.com/x", frameAncestors), []);

  group("embed.frameAncestorsCsp");
  eq(
    "adds 'self' ahead of the configured hosts",
    withEnv("https://*.monday.com", frameAncestorsCsp),
    "frame-ancestors 'self' https://*.monday.com"
  );
  eq(
    "does not add 'self' twice",
    withEnv("'self' https://a.com", frameAncestorsCsp),
    "frame-ancestors 'self' https://a.com"
  );
  eq("no header at all when disabled", withEnv("none", frameAncestorsCsp), null);

  group("embed.crossSiteCookies");
  // NODE_ENV is "development" under the test runner, so cross-site attributes
  // must stay off: SameSite=None without Secure is invalid, and Secure cookies
  // are dropped over plain HTTP, which would break signing in at localhost.
  eq("off in development even with hosts set", withEnv(undefined, crossSiteCookies), false);
  eq(
    "and the options are empty, leaving defaults alone",
    withEnv(undefined, crossSiteCookieOptions),
    {}
  );
  eq("off when embedding is disabled", withEnv("none", crossSiteCookies), false);

  // ---- lunch windows ------------------------------------------------------
  // The real configuration asked for: 1st 11:30am-12:15pm, 2nd 7-8:15pm.
  const FIRST_WINDOW = { start: 11 * 60 + 30, end: 12 * 60 + 15 };
  const SECOND_WINDOW = { start: 19 * 60, end: 20 * 60 + 15 };
  const WINDOWS = { FIRST: FIRST_WINDOW, SECOND: SECOND_WINDOW };

  group("lunchWindow.usableSpan");
  eq("last start is 30 min before the end", usableSpan(FIRST_WINDOW).latest, 11 * 60 + 45);
  eq("first start is the opening", usableSpan(FIRST_WINDOW).earliest, 11 * 60 + 30);

  group("lunchWindow.fitsInWindow");
  ok("opening fits", fitsInWindow(11 * 60 + 30, FIRST_WINDOW));
  ok("11:45 finishes exactly at 12:15", fitsInWindow(11 * 60 + 45, FIRST_WINDOW));
  ok("12:00 would end at 12:30, too late", !fitsInWindow(12 * 60, FIRST_WINDOW));
  ok("before the opening does not fit", !fitsInWindow(11 * 60, FIRST_WINDOW));
  ok("2nd shift 19:45 finishes at 20:15", fitsInWindow(19 * 60 + 45, SECOND_WINDOW));
  ok("2nd shift 20:00 would run over", !fitsInWindow(20 * 60, SECOND_WINDOW));

  group("lunchWindow.outsideWindow");
  ok("in-window lunch is fine", !outsideWindow("11:30", "FIRST", WINDOWS));
  ok("late lunch is flagged", outsideWindow("12:00", "FIRST", WINDOWS));
  ok("shift with no window is never flagged", !outsideWindow("03:00", "THIRD", WINDOWS));
  ok("no lunch time is never flagged", !outsideWindow(null, "FIRST", WINDOWS));
  ok(
    "a time valid on one shift can be wrong on another",
    outsideWindow("19:00", "FIRST", WINDOWS) && !outsideWindow("19:00", "SECOND", WINDOWS)
  );

  group("lunchWindow.windowFor");
  eq("known shift", windowFor("FIRST", WINDOWS)?.start, 11 * 60 + 30);
  eq("unset shift", windowFor("THIRD", WINDOWS), null);
  eq("no shift at all", windowFor(null, WINDOWS), null);

  group("lunchWindow.windowProblem");
  eq("a good window", windowProblem(11 * 60 + 30, 12 * 60 + 15), null);
  eq("exactly one lunch long is allowed", windowProblem(11 * 60, 11 * 60 + 30), null);
  eq("backwards", windowProblem(12 * 60, 11 * 60), "backwards");
  eq("equal start and end", windowProblem(12 * 60, 12 * 60), "backwards");
  eq("shorter than a lunch", windowProblem(11 * 60, 11 * 60 + 20), "tooShort");
  eq("missing a side", windowProblem(null, 12 * 60), "malformed");

  group("lunchWindow.toClock");
  eq("morning", toClock(11 * 60 + 30), "11:30 AM");
  eq("noon", toClock(12 * 60), "12:00 PM");
  eq("evening", toClock(20 * 60 + 15), "8:15 PM");
  eq("midnight", toClock(0), "12:00 AM");

  // ---- "Coming In" on another shift moves them off their own shift -------
  group("shift.comingInShift");
  const b = DEFAULT_SHIFT_BOUNDS;
  eq("8am is 1st", comingInShift(easternAt("2026-07-04T08:00"), b), "FIRST");
  eq("3pm is 2nd", comingInShift(easternAt("2026-07-04T15:00"), b), "SECOND");
  eq("11pm is 3rd", comingInShift(easternAt("2026-07-04T23:00"), b), "THIRD");
  eq("none is null", comingInShift(null, b), null);

  group("shift.effectiveShift");
  const noon = easternAt("2026-07-04T12:00");
  eq(
    "no coming-in time keeps their own shift",
    effectiveShift({ shift: "FIRST", comingInAt: null, coverUntil: null }, noon, b),
    "FIRST"
  );
  eq(
    "coming in on another shift moves them to it",
    effectiveShift(
      {
        shift: "FIRST",
        comingInAt: easternAt("2026-07-04T15:00"),
        coverUntil: easternAt("2026-07-05T06:00"),
      },
      noon,
      b
    ),
    "SECOND"
  );
  eq(
    "coming in on their own shift changes nothing",
    effectiveShift(
      {
        shift: "FIRST",
        comingInAt: easternAt("2026-07-04T08:00"),
        coverUntil: easternAt("2026-07-05T06:00"),
      },
      noon,
      b
    ),
    "FIRST"
  );
  eq(
    "an expired cover window reverts them",
    effectiveShift(
      {
        shift: "FIRST",
        comingInAt: easternAt("2026-07-03T15:00"),
        coverUntil: easternAt("2026-07-04T06:00"),
      },
      noon,
      b
    ),
    "FIRST"
  );
  eq(
    "no shift on record stays no shift",
    effectiveShift(
      {
        shift: null,
        comingInAt: easternAt("2026-07-04T15:00"),
        coverUntil: easternAt("2026-07-05T06:00"),
      },
      noon,
      b
    ),
    null
  );
}

// ===========================================================================
// DATASET
// ===========================================================================
const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const db = new PrismaClient({ adapter });

// The single location every seeded record belongs to (multi-tenant scoping).
const LOCATION_ID = "loc_test";

const EQUIPMENT = ["Forklift", "Pallet Jack", "Scanner", "Hard Hat", "Box Cutter"];
// "Roles" = job functions (Capability model), distinct from Equipment.
const ROLES = ["Receive", "Ship", "Pick", "Putaway", "DAX"];
const POSITIONS = [
  "Receiving",
  "Put-Away",
  "Picking",
  "Packing",
  "Shipping",
  "Loading",
  "Replenishment",
  "Returns",
];
type ShiftVal = "FIRST" | "SECOND" | "THIRD" | null;
type AttVal = "PRESENT" | "ABSENT" | "CALLED_OUT" | "PTO";

type Spec = {
  name: string;
  shift: ShiftVal;
  positionIdx: number | null;
  attendance: AttVal;
  isLead: boolean;
  lunchStart: string | null;
  breakStart: string | null;
  stayOver: boolean;
  equipmentIdx: number[];
  capabilityIdx: number[];
};

function buildEmployeeSpecs(): Spec[] {
  const cycle: ShiftVal[] = ["FIRST", "SECOND", "THIRD"];
  const att: AttVal[] = ["ABSENT", "CALLED_OUT", "PTO"];
  const specs: Spec[] = [];
  for (let i = 0; i < 48; i++) {
    const shift: ShiftVal = i < 45 ? cycle[i % 3] : null; // 15/15/15 + 3 no-shift
    const attendance: AttVal = i % 10 < 3 ? att[i % 10] : "PRESENT"; // some out
    specs.push({
      name: `Worker ${String(i + 1).padStart(2, "0")}`,
      shift,
      positionIdx: i % POSITIONS.length,
      attendance,
      isLead: i % 8 === 0,
      lunchStart: i % 2 === 0 ? "12:00" : null,
      breakStart: i % 3 === 0 ? "10:15" : null,
      stayOver: i === 5 || i === 12,
      equipmentIdx: i % 7 === 0 ? [i % 5, (i + 1) % 5] : [i % 5],
      // Every worker can perform 1-2 roles (distinct indices).
      capabilityIdx: [...new Set([i % 5, (i + 2) % 5])],
    });
  }
  return specs;
}

async function seed(now: Date) {
  // Single-location test world: ensure exactly one location so the app's
  // default-location resolution (oldest location) is deterministic across runs.
  await db.location.upsert({
    where: { slug: "test" },
    update: {},
    create: { id: LOCATION_ID, name: "Test Warehouse", slug: "test" },
  });
  // Drop any other locations (cascades their tenant rows), leaving just ours.
  await db.location.deleteMany({ where: { id: { not: LOCATION_ID } } });

  // Clear in FK-safe order: jobs → employees → positions → roles → notices.
  await db.job.deleteMany();
  await db.employee.deleteMany();
  await db.position.deleteMany();
  await db.role.deleteMany();
  await db.capability.deleteMany();
  await db.announcement.deleteMany();

  const roles: { id: string }[] = [];
  for (const name of EQUIPMENT)
    roles.push(await db.role.create({ data: { name, locationId: LOCATION_ID } }));

  const caps: { id: string }[] = [];
  for (const name of ROLES)
    caps.push(
      await db.capability.create({ data: { name, locationId: LOCATION_ID } })
    );

  const positions: { id: string }[] = [];
  for (let i = 0; i < POSITIONS.length; i++) {
    positions.push(
      await db.position.create({
        data: {
          title: POSITIONS[i],
          sortOrder: i,
          locationId: LOCATION_ID,
          // Two positions require equipment (assign-warning feature).
          requiredRoleId:
            i === 0 ? roles[0].id : i === 5 ? roles[1].id : null,
        },
      })
    );
  }

  const specs = buildEmployeeSpecs();
  for (const s of specs) {
    await db.employee.create({
      data: {
        name: s.name,
        locationId: LOCATION_ID,
        shift: s.shift ?? undefined,
        positionId: s.positionIdx === null ? null : positions[s.positionIdx].id,
        attendance: s.attendance,
        isLead: s.isLead,
        lunchStart: s.lunchStart,
        breakStart: s.breakStart,
        stayOverUntil: s.stayOver ? new Date(now.getTime() + 2 * 3600 * 1000) : null,
        roles: { connect: s.equipmentIdx.map((idx) => ({ id: roles[idx].id })) },
        capabilities: {
          connect: s.capabilityIdx.map((idx) => ({ id: caps[idx].id })),
        },
      },
    });
  }

  // Admin + supervisor logins (recreated so the panel stays usable).
  const adminHash = await bcrypt.hash("admin123", 10);
  const supHash = await bcrypt.hash("sup12345", 10);
  await db.employee.create({
    data: { name: "Admin", username: "admin", passwordHash: adminHash, accessLevel: "ADMIN", locationId: LOCATION_ID },
  });
  await db.employee.create({
    data: { name: "Sue Supervisor", username: "sup", passwordHash: supHash, accessLevel: "SUPERVISOR", locationId: LOCATION_ID },
  });

  // Notices: 2 pinned active, 6 unpinned active, 1 scheduled (future), 1 expired.
  const base = now.getTime() - 100_000;
  const notice = (
    message: string,
    pinned: boolean,
    order: number,
    extra: { startsAt?: Date; expiresAt?: Date } = {}
  ) =>
    db.announcement.create({
      data: { message, pinned, locationId: LOCATION_ID, createdAt: new Date(base + order * 1000), ...extra },
    });
  await notice("PINNED-ALPHA", true, 0);
  await notice("PINNED-BETA", true, 1);
  for (let i = 1; i <= 6; i++) await notice(`NOTICE-${i}`, false, 1 + i);
  await notice("SCHEDULED-FUTURE", false, 20, {
    startsAt: new Date(now.getTime() + 3 * 3600 * 1000),
  });
  await notice("EXPIRED-ZED", false, 21, {
    expiresAt: new Date(now.getTime() - 3600 * 1000),
  });

  return { specs };
}

// ===========================================================================
// DB-LOGIC TESTS
// ===========================================================================
async function dbTests(now: Date, specs: Spec[]) {
  group("db: equipment");
  const equipment = await db.role.findMany({ orderBy: { name: "asc" } });
  eq("count", equipment.length, 5);
  eq(
    "sorted ascending",
    equipment.map((e) => e.name),
    [...EQUIPMENT].sort()
  );

  group("db: roles (capabilities)");
  const caps = await db.capability.findMany({ orderBy: { name: "asc" } });
  eq("count", caps.length, 5);
  eq("sorted ascending", caps.map((c) => c.name), [...ROLES].sort());

  group("db: positions");
  const positions = await db.position.findMany({
    orderBy: [{ sortOrder: "asc" }, { title: "asc" }],
    include: { requiredRole: true },
  });
  eq("count", positions.length, 8);
  ok(
    "ordered by sortOrder asc",
    positions.every((p, i) => i === 0 || positions[i - 1].sortOrder <= p.sortOrder)
  );
  eq("two positions require equipment", positions.filter((p) => p.requiredRoleId).length, 2);

  group("db: employees roster");
  const roster = await db.employee.findMany({
    where: { terminatedAt: null },
    include: { position: true, roles: true, capabilities: true },
    orderBy: { name: "asc" },
  });
  eq("roster count (48 workers + admin + supervisor)", roster.length, 50);
  ok("at least 30 employees", roster.length >= 30);
  ok("every employee has ≥1 equipment or is admin/sup", roster.every((e) => e.roles.length >= 1 || e.username));
  ok("every worker has ≥1 role (capability)", roster.filter((e) => !e.username).every((e) => e.capabilities.length >= 1));
  ok("some workers have multiple roles", roster.some((e) => e.capabilities.length >= 2));
  ok("seeded admin has a hashed password", !!(roster.find((e) => e.username === "admin") as Record<string, unknown> | undefined)?.passwordHash);

  // shared grouping helpers (mirror DashboardSections)
  const stayingOver = (e: { stayOverUntil: Date | null }) =>
    !!e.stayOverUntil && new Date(e.stayOverUntil).getTime() > now.getTime();
  const onShift = (e: { shift: string | null; stayOverUntil: Date | null }, key: string) =>
    !key || e.shift === null || e.shift === key || stayingOver(e);
  const present = (e: { attendance: string }) => e.attendance === "PRESENT";
  const activeNow = (e: { shift: string | null; attendance: string; stayOverUntil: Date | null }, key: string) =>
    present(e) && onShift(e, key);

  group("db: dashboard grouping (shiftKey=FIRST)");
  const key = "FIRST";
  const onShiftList = roster.filter((e) => onShift(e, key));
  ok("no SECOND/THIRD crew unless staying over", onShiftList.every((e) => e.shift === null || e.shift === key || stayingOver(e)));
  ok("every active card is present + on shift", onShiftList.filter((e) => activeNow(e, key)).every((e) => present(e) && onShift(e, key)));
  const cols = positions.map((p) => {
    const members = onShiftList.filter((e) => e.positionId === p.id);
    return { title: p.title, members: members.length, present: members.filter(present).length };
  });
  ok("present count ≤ members for every position", cols.every((c) => c.present <= c.members));
  // FIRST-shift present count matches the spec source of truth
  const specFirstPresent = specs.filter((s) => s.shift === "FIRST" && s.attendance === "PRESENT").length;
  const dbFirstPresent = roster.filter((e) => e.shift === "FIRST" && present(e)).length;
  eq("FIRST present matches specs", dbFirstPresent, specFirstPresent);
  ok("stay-over employees included though off-shift", roster.filter(stayingOver).every((e) => onShift(e, key)));

  group("db: admin employees shift columns + sort");
  const positionKey = (e: { position: { title: string } | null }) =>
    e.position?.title.toLowerCase() ?? "￿";
  const byShift: Record<string, typeof roster> = { FIRST: [], SECOND: [], THIRD: [], NONE: [] };
  for (const e of roster) byShift[e.shift ?? "NONE"].push(e);
  eq(
    "columns partition the roster",
    byShift.FIRST.length + byShift.SECOND.length + byShift.THIRD.length + byShift.NONE.length,
    roster.length
  );
  eq("FIRST column count matches specs", byShift.FIRST.length, specs.filter((s) => s.shift === "FIRST").length);
  eq("no-shift column has admin+supervisor+3 no-shift workers", byShift.NONE.length, specs.filter((s) => s.shift === null).length + 2);
  for (const col of ["FIRST", "SECOND", "THIRD", "NONE"]) {
    const sorted = [...byShift[col]].sort((a, b) => {
      const pd = positionKey(a).localeCompare(positionKey(b));
      return pd !== 0 ? pd : a.name.localeCompare(b.name);
    });
    ok(
      `${col}: position-then-name order is monotonic`,
      sorted.every((e, i) => {
        if (i === 0) return true;
        const prev = sorted[i - 1];
        const pk = positionKey(prev).localeCompare(positionKey(e));
        return pk < 0 || (pk === 0 && prev.name.localeCompare(e.name) <= 0);
      })
    );
  }
  ok("no-position employees sort last within a column", (() => {
    const none = [...byShift.NONE].sort((a, b) => {
      const pd = positionKey(a).localeCompare(positionKey(b));
      return pd !== 0 ? pd : a.name.localeCompare(b.name);
    });
    const firstNoPos = none.findIndex((e) => !e.position);
    return none.slice(firstNoPos).every((e) => !e.position);
  })());

  group("db: notices (scheduling + splitNotices)");
  const active = await db.announcement.findMany({
    where: {
      AND: [
        { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
      ],
    },
    orderBy: { createdAt: "asc" },
  });
  eq("active excludes scheduled + expired", active.length, 8);
  ok("scheduled notice not active", active.every((a) => a.message !== "SCHEDULED-FUTURE"));
  ok("expired notice not active", active.every((a) => a.message !== "EXPIRED-ZED"));
  const { visible, queued } = splitNotices(active);
  eq("visible respects cap", visible.length, 3);
  eq("queued overflow", queued.length, 5);
  eq("both pinned are visible", visible.filter((v) => v.pinned).length, 2);
  ok("pinned shown first", visible[0].pinned && visible[1].pinned);
  eq(
    "visible set",
    visible.map((v) => v.message),
    ["PINNED-ALPHA", "PINNED-BETA", "NOTICE-1"]
  );

  group("db: settings round-trip");
  await setDashboardName("Acme Test Center");
  eq("reads back what was set", await getDashboardName(), "Acme Test Center");
  await setDashboardName("   "); // blank falls back to default
  eq("blank falls back to default", await getDashboardName(), DEFAULT_DASHBOARD_NAME);

  group("db: schedule apply-on-arrival");
  {
    const emp = await db.employee.findFirst({ where: { accessLevel: "NONE" } });
    const posA = positions[0];
    const posB = positions[1];
    const today = easternDateKey(new Date());
    const yesterday = easternDateKey(new Date(Date.now() - 24 * 3600 * 1000));

    await db.scheduledAssignment.deleteMany({});
    await db.setting.deleteMany({ where: { key: `scheduleAppliedDate:${LOCATION_ID}` } });
    // Employee starts at posB live; plan them to posA for "today".
    await db.employee.update({ where: { id: emp!.id }, data: { positionId: posB.id } });
    await db.scheduledAssignment.create({
      data: { employeeId: emp!.id, date: today, positionId: posA.id, locationId: LOCATION_ID },
    });

    await applyDueSchedules(new Date());
    const applied1 = await db.employee.findUnique({ where: { id: emp!.id } });
    eq("today's plan lands on the live board", applied1!.positionId, posA.id);
    const guard = await db.setting.findUnique({ where: { key: `scheduleAppliedDate:${LOCATION_ID}` } });
    eq("apply guard set to today", guard?.value, today);

    // A same-day live change must not be re-overwritten on the next load.
    await db.employee.update({ where: { id: emp!.id }, data: { positionId: posB.id } });
    await applyDueSchedules(new Date());
    const applied2 = await db.employee.findUnique({ where: { id: emp!.id } });
    eq("second apply is a guarded no-op", applied2!.positionId, posB.id);

    // Past-date plans are purged.
    await db.scheduledAssignment.create({
      data: { employeeId: emp!.id, date: yesterday, positionId: posA.id, locationId: LOCATION_ID },
    });
    await applyDueSchedules(new Date());
    eq(
      "past-date plans purged",
      await db.scheduledAssignment.count({ where: { date: yesterday } }),
      0
    );

    await db.scheduledAssignment.deleteMany({});
    await db.setting.deleteMany({ where: { key: `scheduleAppliedDate:${LOCATION_ID}` } });
  }

  return { roster, positions };
}

// ===========================================================================
// SHIFT ROTATION — how the main dashboard board changes across shifts
// ===========================================================================
// The public board's "Team by Position" section filters to the crew whose
// shift is active now (plus no-shift crew and anyone staying over), and hides
// positions with nobody on. We anchor `now` into each shift and assert the
// resulting board — deterministically, from the seeded specs.
function rotationTests(specs: Spec[]) {
  const nowRef = easternAt("2026-07-06T12:00");
  const stayOverAt = new Date(nowRef.getTime() + 2 * 3600 * 1000); // 14:00 ET
  const roster = specs.map((s) => ({
    shift: s.shift as string | null,
    positionIdx: s.positionIdx,
    attendance: s.attendance as string,
    stayOverUntil: s.stayOver ? stayOverAt : null,
  }));
  const anchors: Record<string, string> = {
    FIRST: "2026-07-06T10:00",
    SECOND: "2026-07-06T18:00",
    THIRD: "2026-07-06T02:00",
  };

  console.log("\n=== MAIN DASHBOARD — SHIFT ROTATION ===");
  for (const shift of ["FIRST", "SECOND", "THIRD"] as const) {
    group(`rotation: ${SHIFTS[shift].label}`);
    const now = easternAt(anchors[shift]);
    eq("currentShift matches anchor", currentShift(now), shift);

    const stayingOver = (e: { stayOverUntil: Date | null }) =>
      !!e.stayOverUntil && e.stayOverUntil.getTime() > now.getTime();
    const onShift = (e: { shift: string | null; stayOverUntil: Date | null }) =>
      e.shift === null || e.shift === shift || stayingOver(e);
    const present = (e: { attendance: string }) => e.attendance === "PRESENT";

    // Board shows only positioned crew who are on this shift.
    const visible = roster.filter((e) => e.positionIdx !== null && onShift(e));
    ok(
      "no foreign-shift crew unless no-shift or staying over",
      visible.every((e) => e.shift === null || e.shift === shift || stayingOver(e))
    );
    ok(
      "every active card is present + on shift",
      visible.filter((e) => present(e) && onShift(e)).every((e) => present(e) && onShift(e))
    );
    // Cross-check the visible count against the spec source of truth.
    const expected = specs.filter((s) => {
      const so = s.stayOver ? stayOverAt.getTime() > now.getTime() : false;
      return s.positionIdx !== null && (s.shift === null || s.shift === shift || so);
    }).length;
    eq("visible positioned count matches specs", visible.length, expected);

    const posShown = new Set(visible.map((e) => e.positionIdx)).size;
    const presentCount = visible.filter(present).length;
    const stayCount = visible.filter((e) => stayingOver(e) && e.shift !== shift).length;
    console.log(
      `  ${SHIFTS[shift].label}: positions shown ${posShown}, on-board ${visible.length}, present ${presentCount}, staying-over ${stayCount}`
    );
  }

  // The three shifts + no-shift together account for every worker exactly once.
  group("rotation: coverage");
  const counts = { FIRST: 0, SECOND: 0, THIRD: 0, NONE: 0 };
  for (const s of specs) counts[s.shift ?? "NONE"]++;
  eq("shifts partition the workforce", counts.FIRST + counts.SECOND + counts.THIRD + counts.NONE, specs.length);
  ok("each real shift has crew", counts.FIRST > 0 && counts.SECOND > 0 && counts.THIRD > 0);
}

// ===========================================================================
// HTTP API TESTS (against the running dev server)
// ===========================================================================
const BASE = "http://localhost:3000";

// Log in through the Auth.js Credentials flow and return a Cookie header
// carrying the session token (empty string if login failed).
async function login(username: string, password: string): Promise<string> {
  const jar = new Map<string, string>();
  const store = (res: Response) => {
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv.indexOf("=");
      if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1));
    }
  };
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

  const csrfRes = await fetch(BASE + "/api/auth/csrf", { headers: { cookie: cookie() } });
  store(csrfRes);
  const { csrfToken } = await csrfRes.json();

  const res = await fetch(BASE + "/api/auth/callback/credentials", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookie() },
    body: new URLSearchParams({ csrfToken, username, password, callbackUrl: BASE + "/admin" }).toString(),
    redirect: "manual",
  });
  store(res);
  const hasSession = [...jar.keys()].some((k) => k.includes("session-token"));
  return hasSession ? cookie() : "";
}

async function httpTests(roster: { length: number }) {
  const j = async (path: string, cookie = "") => {
    const res = await fetch(BASE + path, cookie ? { headers: { cookie } } : undefined);
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  group("http: public GETs");
  eq("/api/health 200", (await fetch(BASE + "/api/health")).status, 200);
  {
    const r = await j("/api/settings");
    eq("/api/settings 200", r.status, 200);
    eq("settings default name", r.body?.dashboardName, DEFAULT_DASHBOARD_NAME);
  }
  {
    const r = await j("/api/positions");
    eq("/api/positions 200", r.status, 200);
    eq("returns 8 positions", r.body?.length, 8);
    ok(
      "sortOrder ascending",
      Array.isArray(r.body) &&
        r.body.every((p: { sortOrder: number }, i: number) => i === 0 || r.body[i - 1].sortOrder <= p.sortOrder)
    );
  }
  {
    const r = await j("/api/equipment");
    eq("/api/equipment 200", r.status, 200);
    eq("returns 5 equipment", r.body?.length, 5);
  }
  {
    const r = await j("/api/roles");
    eq("/api/roles 200", r.status, 200);
    eq("returns 5 roles", r.body?.length, 5);
  }

  group("http: public dashboard HTML");
  {
    const res = await fetch(BASE + "/");
    const html = await res.text();
    eq("/ 200", res.status, 200);
    ok("shows a pinned notice", html.includes("PINNED-ALPHA"));
    ok("hides expired notice", !html.includes("EXPIRED-ZED"));
    ok("hides scheduled notice", !html.includes("SCHEDULED-FUTURE"));
    ok("shows dashboard name", html.includes(DEFAULT_DASHBOARD_NAME));
  }

  group("http: RBAC (unauthenticated rejected)");
  eq("GET /api/employees no auth → 403", (await j("/api/employees")).status, 403);
  eq(
    "reorder no auth → 403",
    (await fetch(BASE + "/api/positions/reorder", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status,
    403
  );
  eq(
    "settings PATCH no auth → 403",
    (await fetch(BASE + "/api/settings", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ dashboardName: "hacked" }) })).status,
    403
  );
  eq(
    "equipment POST no auth → 403",
    (await fetch(BASE + "/api/equipment", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "x" }) })).status,
    403
  );
  eq(
    "roles POST no auth → 403",
    (await fetch(BASE + "/api/roles", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "x" }) })).status,
    403
  );
  eq(
    "roles reorder no auth → 403",
    (await fetch(BASE + "/api/roles/reorder", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status,
    403
  );

  group("http: admin session");
  const admin = await login("admin", "admin123");
  ok("admin login succeeded", admin !== "");
  if (admin) {
    const r = await j("/api/employees", admin);
    eq("GET /api/employees 200", r.status, 200);
    eq("returns full roster", r.body?.length, roster.length);
    ok("includes position + roles relations", Array.isArray(r.body) && r.body.every((e: Record<string, unknown>) => "position" in e && Array.isArray(e.roles)));
    ok("passwordHash omitted from API", Array.isArray(r.body) && r.body.every((e: Record<string, unknown>) => e.passwordHash === undefined));

    // Authorized mutation: rename via API, confirm, then reset.
    const patch = await fetch(BASE + "/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: admin },
      body: JSON.stringify({ dashboardName: "Renamed By Test" }),
    });
    eq("admin PATCH /api/settings → 200", patch.status, 200);
    eq("name persisted", (await j("/api/settings")).body?.dashboardName, "Renamed By Test");
    await fetch(BASE + "/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: admin },
      body: JSON.stringify({ dashboardName: DEFAULT_DASHBOARD_NAME }),
    });
    eq("name reset to default", (await j("/api/settings")).body?.dashboardName, DEFAULT_DASHBOARD_NAME);
  }

  group("http: supervisor session (limited)");
  const sup = await login("sup", "sup12345");
  ok("supervisor login succeeded", sup !== "");
  if (sup) {
    eq("supervisor GET /api/employees 200 (needs roster)", (await j("/api/employees", sup)).status, 200);
    const patch = await fetch(BASE + "/api/settings", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: sup },
      body: JSON.stringify({ dashboardName: "sup-should-not" }),
    });
    eq("supervisor PATCH /api/settings → 403 (admin only)", patch.status, 403);
    eq("supervisor name unchanged", (await j("/api/settings")).body?.dashboardName, DEFAULT_DASHBOARD_NAME);
  }
}

// ===========================================================================
// Monday.com sync rules (src/lib/monday/mapping.ts). Columns mirror the real
// "Warehouse Employees" board the integration was built against.
function mondayTests() {
  group("monday.parseBoardId");
  eq("bare id", parseBoardId("18418056116"), "18418056116");
  eq("board url", parseBoardId("https://x.monday.com/boards/18418056116"), "18418056116");
  eq("view url", parseBoardId("https://x.monday.com/boards/42/views/7"), "42");
  eq("junk", parseBoardId("hello"), "");

  group("monday.parseShiftLabel");
  eq("1st Shift (6-2)", parseShiftLabel("1st Shift (6-2)"), "FIRST");
  eq("2nd Shift (2-10)", parseShiftLabel("2nd Shift (2-10)"), "SECOND");
  eq("hours don't confuse it", parseShiftLabel("3rd Shift (10 -6)"), "THIRD");
  eq("words", parseShiftLabel("Second"), "SECOND");
  eq("blank", parseShiftLabel(""), null);
  eq("reuses an existing label", shiftLabelFor("THIRD", ["1st Shift (6-2)", "3rd Shift (10 -6)"]), "3rd Shift (10 -6)");
  eq("falls back to plain name", shiftLabelFor("FIRST", []), "1st Shift");

  const empColumns = [
    { id: "name", title: "Name", type: "name" },
    { id: "text_mm9584aq", title: "Employee #", type: "text" },
    { id: "date4", title: "Starting Date", type: "date" },
    { id: "status", title: "Status", type: "status" },
    { id: "color_mm4can06", title: "Shift", type: "status" },
    { id: "status_1", title: "Position", type: "status" },
    { id: "text1", title: "Locker #", type: "text" },
    { id: "text_mm957fqf", title: "RFGen #", type: "text" },
  ];
  group("monday.guessColumns");
  const empMap = guessColumns(empColumns, EMPLOYEE_FIELDS);
  eq("employee board", empMap, {
    number: "text_mm9584aq",
    startDate: "date4",
    status: "status",
    shift: "color_mm4can06",
    misc1: "text1",
  });
  eq(
    "task board",
    guessColumns(
      [
        { id: "s", title: "Status", type: "status" },
        { id: "a", title: "Assigned To", type: "text" },
        { id: "d", title: "Due date", type: "date" },
        { id: "p", title: "Priority", type: "status" },
      ],
      JOB_FIELDS
    ),
    { status: "s", assignee: "a", dueDate: "d", priority: "p" }
  );
  eq(
    "drops a mapping whose column is gone or the wrong type",
    validColumnMap({ number: "gone", status: "status", shift: "date4" }, empColumns, EMPLOYEE_FIELDS),
    { status: "status" }
  );

  group("monday.encodeValue");
  eq("status", encodeValue("status", "Done"), { label: "Done" });
  eq("date", encodeValue("date", "2026-12-08"), { date: "2026-12-08" });
  eq("numbers", encodeValue("numbers", 7), "7");
  eq("clear date", encodeValue("date", null), {});
  eq("people not written", encodeValue("people", "x"), undefined);

  const item = (
    id: string,
    name: string,
    cols: Record<string, string | null>,
    group = "Active Employees"
  ): MondayItem => ({
    id,
    name,
    group: { id: "g", title: group },
    updated_at: "2026-12-08T12:00:00Z",
    column_values: Object.entries(cols).map(([cid, text]) => ({
      id: cid,
      text,
      value: cid === "date4" && text ? JSON.stringify({ date: text }) : null,
    })),
  });
  group("monday.colDate");
  eq("reads the stored date", colDate(item("1", "x", { date4: "2025-03-01" }), "date4"), "2025-03-01");

  group("monday.planEmployeeSync");
  const emp = (id: string, name: string, extra: Partial<LocalEmployee> = {}): LocalEmployee => ({
    id, name, employeeNumber: null, hireDate: null, shift: null, misc1: null, misc2: null, terminated: false, ...extra,
  });
  const opts = { map: empMap, activeLabels: ["active"], termedLabels: ["termed", "terminated"] };
  const local = [
    emp("e1", "Dennis Rivera", { employeeNumber: "0042", shift: "FIRST" }),
    emp("e2", "Ana Lopez"),
    emp("e3", "Jose Barrera"),
    emp("e4", "Jose Barrera"),
    emp("e5", "Sam Old"),
    emp("e6", "Kim Gone", { terminated: true }),
    emp("e7", "Boss", { protected: true }),
  ];
  const plan = planEmployeeSync(
    [
      // matched by number despite a different spelling; shift + locker change
      item("m1", "Dennis R Rivera", { text_mm9584aq: "0042", status: "Active", color_mm4can06: "2nd Shift (2-10)", text1: "L-12" }),
      // matched by name (accents/case ignored); blank shift must not wipe
      item("m2", "ana  LÓPEZ", { status: "Active", date4: "2025-03-01" }),
      // two Jose Barreras here: not guessed
      item("m3", "Jose Barrera", { status: "Active" }),
      // new active hire -> create
      item("m4", "New Person", { text_mm9584aq: "77", status: "Active", color_mm4can06: "3rd Shift (10 -6)" }),
      // new hire still being onboarded -> skipped, not created
      item("m5", "Pending Hire", { status: "Working on it" }, "New Hires / OPEN"),
      // termed by group even with a stale label
      item("m6", "Sam Old", { status: "Active" }, "Terminated"),
      // active again on Monday -> reactivate
      item("m7", "Kim Gone", { status: "Active" }),
      // protected account is never terminated
      item("m8", "Boss", { status: "Termed" }),
    ],
    local,
    [],
    opts
  );
  eq("creates the new active hire only", plan.create.map((c) => [c.fields.name, c.fields.employeeNumber, c.fields.shift]), [["New Person", "77", "THIRD"]]);
  eq("links by number then name", plan.link.map((l) => [l.employeeId, l.by]), [["e1", "number"], ["e2", "name"], ["e5", "name"], ["e6", "name"], ["e7", "name"]]);
  eq(
    "updates from Monday, never blanks",
    plan.update.map((u) => [u.employeeId, u.changes.map((c) => `${c.field}=${c.to}`)]),
    [["e1", ["name=Dennis R Rivera", "shift=SECOND", "misc1=L-12"]], ["e2", ["name=ana  LÓPEZ", "hireDate=2025-03-01"]]]
  );
  eq("terminates by Terminated group", plan.terminate.map((t) => t.employeeId), ["e5"]);
  eq("reactivates", plan.reactivate.map((r) => r.employeeId), ["e6"]);
  ok("shared name is skipped, not guessed", plan.skipped.some((s) => s.itemId === "m3" && /share this name/.test(s.reason)));
  ok("onboarding hire is skipped", plan.skipped.some((s) => s.itemId === "m5"));
  ok("protected account is skipped", plan.skipped.some((s) => s.itemId === "m8" && /protected/.test(s.reason)));
  eq("not on Monday is reported, not terminated", plan.notOnMonday.map((n) => n.employeeId), ["e3", "e4"]);

  const relinked = planEmployeeSync(
    [item("m1", "Dennis Rivera", { text_mm9584aq: "0042", status: "Active", color_mm4can06: "1st Shift (6-2)" })],
    local,
    [{ itemId: "m1", employeeId: "e1" }],
    opts
  );
  eq("an existing link is used and nothing changes", [relinked.link.length, relinked.update.length, relinked.unchanged], [0, 0, 1]);

  group("monday.decideJobDirection");
  const t = (sec: number) => new Date(Date.UTC(2026, 11, 8, 12, 0, sec));
  const dir = (localChanged: boolean, remoteChanged: boolean, l = 0, r = 0) =>
    decideJobDirection({ localChanged, remoteChanged, localUpdatedAt: t(l), remoteUpdatedAt: t(r) });
  eq("nothing changed", dir(false, false), "none");
  eq("local edit pushes", dir(true, false), "push");
  eq("Monday edit pulls", dir(false, true), "pull");
  eq("both: newer Monday wins", dir(true, true, 10, 40), "pull");
  eq("both: newer local wins", dir(true, true, 50, 40), "push");
  eq("both, same second: local wins", dir(true, true, 40, 40), "push");

  group("monday.jobFingerprint");
  const fpMap = { status: "s", assignee: "a" };
  const base = { title: "Sweep", status: "DONE" as const, assigneeName: "Ana", dueDate: "2026-12-09", priority: 1, description: null };
  eq("unmapped fields don't count", jobFingerprint(base, fpMap), jobFingerprint({ ...base, dueDate: null, priority: 0 }, fpMap));
  ok("a mapped field does", jobFingerprint(base, fpMap) !== jobFingerprint({ ...base, status: "IN_PROGRESS" }, fpMap));
  eq(
    "Monday read-back matches the pushed task",
    jobFingerprint(
      itemToJobFields(
        { id: "1", name: "Sweep", column_values: [{ id: "s", text: "Done", value: null }, { id: "a", text: "Ana", value: null }] },
        fpMap,
        DEFAULT_JOB_STATUS_LABELS
      ),
      fpMap
    ),
    jobFingerprint(base, fpMap)
  );

  group("monday.job fields");
  const jobMap = { status: "s", assignee: "a", dueDate: "d", priority: "p" };
  eq(
    "job -> Monday",
    jobToFields({ id: "j", title: "Sweep dock 4", description: null, status: "IN_PROGRESS", assigneeName: "Ana Lopez", dueDate: "2026-12-09", priority: 2 }, DEFAULT_JOB_STATUS_LABELS, "status"),
    { status: "Working on it", assignee: "Ana Lopez", dueDate: "2026-12-09", priority: "Urgent", description: null }
  );
  const back = itemToJobFields(
    { id: "1", name: "Sweep dock 4", column_values: [
      { id: "s", text: "done", value: null },
      { id: "a", text: "Ana Lopez", value: null },
      { id: "d", text: "2026-12-09", value: JSON.stringify({ date: "2026-12-09" }) },
      { id: "p", text: "High", value: null },
    ] },
    jobMap,
    DEFAULT_JOB_STATUS_LABELS
  );
  eq("Monday -> job", back, { title: "Sweep dock 4", status: "DONE", assigneeName: "Ana Lopez", dueDate: "2026-12-09", priority: 1 });
  const stuck = itemToJobFields({ id: "1", name: "x", column_values: [{ id: "s", text: "Stuck", value: null }] }, { status: "s" }, DEFAULT_JOB_STATUS_LABELS);
  ok("unknown status label leaves status alone", !("status" in stuck));

  group("monday.resolveEmployeeName");
  const people = [{ id: "1", name: "Dennis Rivera" }, { id: "2", name: "Dennis Smith" }, { id: "3", name: "Ana López" }];
  eq("exact, accent-insensitive", resolveEmployeeName("ana lopez", people), "3");
  eq("first name + initial", resolveEmployeeName("Dennis R.", people), "1");
  eq("ambiguous first name", resolveEmployeeName("Dennis", people), null);
  eq("unknown", resolveEmployeeName("Nobody", people), null);

  group("monday.summarizeAttendance");
  const sum = summarizeAttendance("2026-12-08", [
    { employeeName: "B", shift: "FIRST", status: "PRESENT" },
    { employeeName: "A", shift: "FIRST", status: "ABSENT" },
    { employeeName: "C", shift: "FIRST", status: "PTO" },
    { employeeName: "D", shift: "SECOND", status: "CALLED_OUT" },
    { employeeName: "E", shift: null, status: "ABSENT" },
  ]);
  eq("per shift counts", sum.map((s) => [s.shift, s.present, s.total, s.absent, s.calledOut, s.pto]), [["FIRST", 1, 3, 1, 0, 1], ["SECOND", 0, 1, 0, 1, 0]]);
  eq("who was out", sum[0].names, "Absent: A\nPTO: C");
}

// The Assign page's PDF / Excel export (src/lib/assignmentSheet.ts).
function assignmentSheetTests() {
  group("assignmentSheet.lunchText");
  eq("start only adds 30 min", lunchText("11:30", null), "11:30 AM – 12:00 PM");
  eq("explicit end", lunchText("23:45", "00:15"), "11:45 PM – 12:15 AM");
  eq("no lunch", lunchText(null, null), "");
  eq("malformed", lunchText("noon", null), "");

  group("assignmentSheet.taskText");
  const job = (o: Partial<Parameters<typeof taskText>[0]> = {}) => ({
    title: "Sweep dock 4", status: "ASSIGNED", priority: 0, dueDate: null, assignedEmployeeId: "e1", ...o,
  });
  eq("plain task stays short", taskText(job()), "Sweep dock 4");
  eq(
    "priority, due date, progress",
    taskText(job({ priority: 2, dueDate: new Date("2026-12-10T00:00:00Z"), status: "IN_PROGRESS" })),
    "Sweep dock 4 (Urgent, due Dec 10, in progress)"
  );

  group("assignmentSheet.buildAssignmentSheet");
  const noon = new Date("2026-12-09T17:00:00Z"); // 12:00 PM Eastern, 1st shift
  const pos = (title: string, sortOrder: number) => ({ title, sortOrder });
  const emp = (id: string, name: string, o: Record<string, unknown> = {}) => ({
    id, name, shift: "FIRST", attendance: "PRESENT", comingInAt: null, coverUntil: null,
    lunchStart: null, lunchEnd: null, position: null, ...o,
  }) as Parameters<typeof buildAssignmentSheet>[0]["employees"][number];
  const employees = [
    emp("a", "Ana", { position: pos("Receiving", 2), lunchStart: "11:00" }),
    emp("b", "Ben", { position: pos("Shipping", 1) }),
    emp("c", "Cal", { position: pos("Receiving", 2) }),
    emp("d", "Dee"), // no position, but has a task
    emp("e", "Eve"), // no position, no task: left off
    emp("f", "Fay", { position: pos("Shipping", 1), attendance: "ABSENT" }),
    emp("g", "Gus", { position: pos("Putaway", 3), shift: "SECOND" }),
    // 2nd-shift person covering 1st today
    emp("h", "Hal", {
      position: pos("Putaway", 3), shift: "SECOND",
      comingInAt: new Date("2026-12-09T12:00:00Z"), coverUntil: new Date("2026-12-09T19:00:00Z"),
    }),
  ];
  const jobs = [
    { title: "Label pallets", status: "ASSIGNED", priority: 0, dueDate: null, assignedEmployeeId: "d" },
    { title: "Old task", status: "DONE", priority: 2, dueDate: null, assignedEmployeeId: "a" },
    { title: "Count aisle 9", status: "ASSIGNED", priority: 0, dueDate: null, assignedEmployeeId: "a" },
    { title: "Fix wrap", status: "ASSIGNED", priority: 2, dueDate: null, assignedEmployeeId: "a" },
  ];
  const laborShare = [{ name: "Loaner", shift: "FIRST", position: pos("Shipping", 1) }];
  const args = { employees, jobs, laborShare, now: noon, bounds: DEFAULT_SHIFT_BOUNDS, currentShift: "FIRST" as const };
  const cur = buildAssignmentSheet({ ...args, scope: "current" });
  eq("current shift only", cur.map((s) => s.shift), ["FIRST"]);
  eq(
    "who's on it, in board order",
    cur[0].rows.map((r) => `${r.name}:${r.position}`),
    ["Ben:Shipping", "Loaner:Shipping", "Ana:Receiving", "Cal:Receiving", "Hal:Putaway", "Dee:Unassigned"]
  );
  eq("open tasks, most urgent first; done left off", cur[0].rows.find((r) => r.name === "Ana")?.tasks, ["Fix wrap (Urgent)", "Count aisle 9"]);
  eq("lunch shown", cur[0].rows.find((r) => r.name === "Ana")?.lunch, "11:00 AM – 11:30 AM");
  ok("labor share flagged", !!cur[0].rows.find((r) => r.name === "Loaner")?.laborShare);
  const all = buildAssignmentSheet({ ...args, scope: "all" });
  eq("all shifts, in order", all.map((s) => [s.shift, s.rows.map((r) => r.name)]), [
    ["FIRST", ["Ben", "Loaner", "Ana", "Cal", "Hal", "Dee"]],
    ["SECOND", ["Gus"]],
    ["THIRD", []],
  ]);
}

async function main() {
  const now = new Date();
  unitTests();
  mondayTests();
  assignmentSheetTests();
  const { specs } = await seed(now);
  const { roster } = await dbTests(now, specs);
  rotationTests(specs);
  try {
    await httpTests(roster);
  } catch (err) {
    group("http");
    ok("dev server reachable on :3000", false, String(err));
  }

  // ---- report ----
  console.log("\n=== TEST RESULTS ===");
  let totalPass = 0;
  let totalFail = 0;
  for (const [name, g] of Object.entries(groups)) {
    totalPass += g.pass;
    totalFail += g.fail;
    const mark = g.fail === 0 ? "PASS" : "FAIL";
    console.log(`  ${mark}  ${name}  (${g.pass}/${g.pass + g.fail})`);
  }
  if (failures.length) {
    console.log("\n--- FAILURES ---");
    for (const f of failures) console.log("  ✗ " + f);
  }
  console.log(`\nTOTAL: ${totalPass} passed, ${totalFail} failed`);
  console.log(
    `Dataset: ${roster.length} employees, ${POSITIONS.length} positions, ${EQUIPMENT.length} equipment, 10 notices`
  );
  process.exitCode = totalFail === 0 ? 0 : 1;
}

main().finally(async () => {
  await db.$disconnect();
});
