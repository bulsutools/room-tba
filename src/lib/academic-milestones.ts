import type { Milestone, MilestoneKind } from "./academic-calendar-pdf";

/**
 * Registrar milestones for the calendar screen.
 *
 * The JSON stores every row the registrar calendar prints; this module decides which
 * of them a student sees. Rows that only concern staff (faculty/UC/BOR
 * meetings, tentative-list submissions) stay in the data and out of the UI —
 * flipping one on is an edit to SURFACED, not a re-parse.
 */

export type { Milestone, MilestoneKind } from "./academic-calendar-pdf";

export type CalendarMilestone = {
  termId: number;
  /** Display name; the registrar's own wording, minus OCR wrapping. */
  label: string;
  kind: MilestoneKind;
  startsOn: string;
  endsOn: string;
};

/**
 * The student-planning subset, in the registrar's row order. First match wins,
 * so `display` also repairs labels the OCR split mid-sentence (GENERAL
 * REGISTRATION prints its dates on a wrapped continuation line).
 */
const SURFACED: { pattern: RegExp; display: string }[] = [
  { pattern: /completion\/removal/i, display: "Completion/removal exams" },
  {
    pattern: /^general registration|^registrants, non-degree/i,
    display: "General registration",
  },
  {
    pattern: /waiver of prerequisite/i,
    display: "Waiver of prerequisite deadline",
  },
  { pattern: /^start of classes/i, display: "Start of classes" },
  {
    pattern: /change of (?:matriculation|enrollment)/i,
    display: "Change of enrollment",
  },
  {
    pattern: /withdrawal of enlistment/i,
    display: "Withdrawal of enlistment deadline",
  },
  {
    pattern: /application,? for graduation/i,
    display: "Application for graduation deadline",
  },
  { pattern: /^midsemester/i, display: "Midsemester" },
  { pattern: /^reading break/i, display: "Reading break" },
  { pattern: /^lenten break/i, display: "Lenten break" },
  { pattern: /dropping of subjects/i, display: "Dropping deadline" },
  { pattern: /leave of absence/i, display: "Leave of absence deadline" },
  { pattern: /^end of classes/i, display: "End of classes" },
  { pattern: /^integration period/i, display: "Integration period" },
  { pattern: /^final examinations/i, display: "Final examinations" },
  { pattern: /grade submission/i, display: "Grade submission deadline" },
  { pattern: /^christmas vacation/i, display: "Christmas vacation" },
  {
    pattern: /^bulsu commencement/i,
    display: "BulSU commencement",
  },
  { pattern: /hooding ceremony/i, display: "Graduate hooding ceremony" },
  {
    pattern: /^bulsu foundation day/i,
    display: "BulSU Foundation Day",
  },
  { pattern: /^loyalty day/i, display: "Loyalty Day" },
];

export type AcademicCalendarData = {
  milestones: Milestone[];
  holidays: { label: string; startsOn: string }[];
};

// BulSU calendar data we can source officially today. Start of classes uses
// equal start/end dates; the 2nd-semester end date is not published yet.
const BULSU_AY_2026_2027_SEM2: AcademicCalendarData = {
  milestones: [
    {
      termId: 20262,
      label: "Start of Classes, 2nd Semester AY 2026-2027",
      kind: "milestone",
      startsOn: "2026-11-16",
      endsOn: "2026-11-16",
    },
    {
      termId: 20262,
      label: "Change of Matriculation, 2nd Semester AY 2026-2027",
      kind: "period",
      startsOn: "2026-11-16",
      endsOn: "2026-11-28",
    },
  ],
  holidays: [],
};

// Add more parsed BulSU calendars here (data shape: { milestones, holidays })
// as official sources are imported.
const CALENDARS: AcademicCalendarData[] = [BULSU_AY_2026_2027_SEM2];

let activeCalendars = CALENDARS;

/** Test hook: run milestone lookups against fixture calendars. */
export function setAcademicCalendarsForTests(
  fixture: AcademicCalendarData[] | null,
) {
  activeCalendars = fixture ?? CALENDARS;
}

/** A dateless milestone is never guessed onto the strip; the PDF had no date. */
function isDated(
  milestone: Milestone,
): milestone is Milestone & { startsOn: string; endsOn: string } {
  return Boolean(milestone.startsOn && milestone.endsOn);
}

/**
 * Milestones to show for the given term ids, chronological. Rows outside
 * SURFACED stay in the JSON and are skipped here.
 */
export function milestonesForTerms(termIds: number[]): CalendarMilestone[] {
  const wanted = new Set(termIds);
  const picked: CalendarMilestone[] = [];

  for (const calendar of activeCalendars) {
    for (const milestone of calendar.milestones as Milestone[]) {
      if (!wanted.has(milestone.termId) || !isDated(milestone)) continue;
      const match = SURFACED.find((entry) =>
        entry.pattern.test(milestone.label),
      );
      if (!match) continue;
      picked.push({
        termId: milestone.termId,
        label: match.display,
        kind: milestone.kind,
        startsOn: milestone.startsOn,
        endsOn: milestone.endsOn,
      });
    }
  }

  return picked.sort((a, b) => a.startsOn.localeCompare(b.startsOn));
}

/**
 * Official holidays inside a date range (the year strip's own span), as
 * milestones so they render through the same path.
 */
export function holidaysWithin(
  rangeStart: string,
  rangeEnd: string,
): CalendarMilestone[] {
  const holidays: CalendarMilestone[] = [];
  for (const calendar of activeCalendars) {
    for (const holiday of calendar.holidays) {
      if (holiday.startsOn < rangeStart || holiday.startsOn > rangeEnd)
        continue;
      holidays.push({
        termId: 0,
        label: holiday.label,
        kind: "holiday",
        startsOn: holiday.startsOn,
        endsOn: holiday.startsOn,
      });
    }
  }
  return holidays.sort((a, b) => a.startsOn.localeCompare(b.startsOn));
}
