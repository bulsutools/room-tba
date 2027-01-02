import { describe, expect, it } from "bun:test";
import { holidaysWithin, milestonesForTerms } from "./academic-milestones";

describe("milestonesForTerms", () => {
  it("returns the official BulSU AY 2026-2027 2nd-semester milestones", () => {
    expect(milestonesForTerms([20262])).toEqual([
      {
        termId: 20262,
        label: "Start of classes",
        kind: "milestone",
        startsOn: "2026-11-16",
        endsOn: "2026-11-16",
      },
      {
        termId: 20262,
        label: "Change of enrollment",
        kind: "period",
        startsOn: "2026-11-16",
        endsOn: "2026-11-28",
      },
    ]);
    expect(milestonesForTerms([1261])).toEqual([]);
    expect(milestonesForTerms([])).toEqual([]);
  });
});

describe("holidaysWithin", () => {
  it("returns nothing until a holiday source is imported", () => {
    expect(holidaysWithin("2026-08-01", "2026-12-31")).toEqual([]);
    expect(holidaysWithin("2030-01-01", "2030-12-31")).toEqual([]);
  });
});
