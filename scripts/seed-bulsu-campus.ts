/**
 * Seed BulSU Malolos Campus 1 + Campus 2 data from data/bulsu-seed.json:
 * colleges, buildings, places, terms, rooms, and the captured class sections.
 * Idempotent by natural key (name / code / term+course+section+type).
 *
 * Usage:
 *   bun run seed:bulsu
 *   bun run scripts/seed-bulsu-campus.ts [--dry-run]
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import {
  buildingsTable,
  classesTable,
  collegesTable,
  placesTable,
  roomsTable,
  termsTable,
  updateTable,
} from "@drizzle/schema";
import {
  buildRoomLookup,
  classNaturalKey,
  matchRoomId,
  summarizeImportChanges,
} from "@lib/class-import/import-classes";
import { normalizeAlias } from "../src/lib/site";
import { loadEnv } from "./load-env";

loadEnv();

const SEED_PATH = join(import.meta.dir, "..", "data", "bulsu-seed.json");
const dryRun = process.argv.includes("--dry-run");

type Seed = {
  meta: { campus: string; note?: string };
  colleges: { collegeName: string; websiteLink?: string | null }[];
  buildings: {
    buildingName: string;
    lat: number;
    lon: number;
    buildingType?: string;
    directions?: string;
  }[];
  places: {
    name: string;
    category: string;
    lat: number;
    lon: number;
    description?: string | null;
  }[];
  terms?: {
    id: number;
    label: string;
    schoolYear?: string;
    semester?: string;
    startsOn?: string | null;
    endsOn?: string | null;
    isDefault?: boolean;
    sortOrder?: number;
  }[];
  rooms?: {
    code: string;
    fullName?: string | null;
    buildingName: string;
    category?: string | null;
    directions?: string | null;
  }[];
  classes?: {
    termId: number;
    courseCode: string;
    section: string;
    type: string;
    schedule: string[];
    roomCode?: string | null;
    courseTitle?: string | null;
  }[];
};

const seed = JSON.parse(readFileSync(SEED_PATH, "utf8")) as Seed;

function validate() {
  const errors: string[] = [];
  const buildingNames = new Set(seed.buildings.map((b) => normalizeAlias(b.buildingName)));
  const roomCodes = new Set((seed.rooms ?? []).map((r) => r.code));
  const termIds = new Set((seed.terms ?? []).map((t) => t.id));
  const seenRooms = new Set<string>();
  for (const room of seed.rooms ?? []) {
    if (seenRooms.has(room.code)) errors.push(`duplicate room code "${room.code}"`);
    seenRooms.add(room.code);
    if (!buildingNames.has(normalizeAlias(room.buildingName))) {
      errors.push(`room "${room.code}" references unknown building "${room.buildingName}"`);
    }
  }
  for (const row of seed.classes ?? []) {
    if (!termIds.has(row.termId)) {
      errors.push(`class ${row.courseCode} ${row.section} references unknown term ${row.termId}`);
    }
    if (row.roomCode && !roomCodes.has(row.roomCode)) {
      errors.push(`class ${row.courseCode} ${row.section} references unknown room "${row.roomCode}"`);
    }
    if (!row.schedule?.length) errors.push(`class ${row.courseCode} ${row.section} has no schedule`);
  }
  return errors;
}

const errors = validate();
if (errors.length > 0) {
  console.error("data/bulsu-seed.json has broken references:");
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

if (dryRun) {
  console.log(
    JSON.stringify(
      {
        ok: true,
        dryRun: true,
        campus: seed.meta.campus,
        colleges: seed.colleges.length,
        buildings: seed.buildings.length,
        places: seed.places.length,
        terms: seed.terms?.length ?? 0,
        rooms: seed.rooms?.length ?? 0,
        classes: seed.classes?.length ?? 0,
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is required (or pass --dry-run)");
  process.exit(1);
}

const pool = new pg.Pool({ connectionString, max: 2 });
const db = drizzle(pool);

const SYNC_TABLES = [
  "announcements",
  "buildings",
  "colleges",
  "divisions",
  "dorms",
  "rooms",
  "classes",
  "final_exams",
  "events",
  "organizations",
  "places",
  "event_locations",
  "event_routes",
  "event_route_stops",
  "jeepney_routes",
] as const;

function nameKey(name: string) {
  return normalizeAlias(name);
}

try {
  const counts: Record<string, { inserted: number; updated: number }> = {};
  const bump = (entity: string, kind: "inserted" | "updated") => {
    counts[entity] ??= { inserted: 0, updated: 0 };
    counts[entity][kind] += 1;
  };

  await db.transaction(async (tx) => {
    // Colleges (matched by normalized name).
    const existingColleges = await tx
      .select({ name: collegesTable.collegeName })
      .from(collegesTable);
    const haveColleges = new Set(existingColleges.map((r) => nameKey(r.name)).filter(Boolean));
    for (const row of seed.colleges) {
      const key = nameKey(row.collegeName);
      if (!key || haveColleges.has(key)) continue;
      await tx.insert(collegesTable).values({
        collegeName: row.collegeName.trim(),
        websiteLink: row.websiteLink ?? null,
      });
      haveColleges.add(key);
      bump("colleges", "inserted");
    }

    // Buildings (matched by normalized name; update existing rows so seed fixes land).
    const existingBuildings = await tx
      .select({ id: buildingsTable.id, name: buildingsTable.buildingName })
      .from(buildingsTable);
    const buildingIdByName = new Map(existingBuildings.map((b) => [nameKey(b.name), b.id]));
    for (const row of seed.buildings) {
      const key = nameKey(row.buildingName);
      const values = {
        buildingName: row.buildingName.trim(),
        lat: row.lat,
        lon: row.lon,
        buildingType: row.buildingType === "admin" ? ("admin" as const) : ("non-admin" as const),
        directions: row.directions?.trim() ?? "",
      };
      const existingId = buildingIdByName.get(key);
      if (existingId != null) {
        await tx.update(buildingsTable).set(values).where(eq(buildingsTable.id, existingId));
        bump("buildings", "updated");
      } else {
        const [inserted] = await tx
          .insert(buildingsTable)
          .values(values)
          .returning({ id: buildingsTable.id });
        buildingIdByName.set(key, inserted.id);
        bump("buildings", "inserted");
      }
    }

    // Places (matched by normalized name).
    const existingPlaces = await tx
      .select({ id: placesTable.id, name: placesTable.name })
      .from(placesTable);
    const placeIdByName = new Map(existingPlaces.map((p) => [nameKey(p.name), p.id]));
    for (const row of seed.places) {
      const key = nameKey(row.name);
      const values = {
        name: row.name.trim(),
        category: row.category,
        lat: row.lat,
        lon: row.lon,
        description: row.description ?? null,
      };
      const existingId = placeIdByName.get(key);
      if (existingId != null) {
        await tx.update(placesTable).set(values).where(eq(placesTable.id, existingId));
        bump("places", "updated");
      } else {
        const [inserted] = await tx
          .insert(placesTable)
          .values(values)
          .returning({ id: placesTable.id });
        placeIdByName.set(key, inserted.id);
        bump("places", "inserted");
      }
    }

    // Terms (upsert by id). Keep another existing default term if one exists.
    const terms = seed.terms ?? [];
    if (terms.length) {
      const existingDefaults = await tx
        .select({ id: termsTable.id })
        .from(termsTable)
        .where(eq(termsTable.isDefault, true));
      const seedTermIds = new Set(terms.map((t) => t.id));
      const foreignDefault = existingDefaults.some((t) => !seedTermIds.has(t.id));
      const existingTermIds = new Set(
        (
          await tx
            .select({ id: termsTable.id })
            .from(termsTable)
            .where(inArray(termsTable.id, terms.map((t) => t.id)))
        ).map((t) => t.id),
      );
      for (const term of terms) {
        const values = {
          label: term.label,
          schoolYear: term.schoolYear ?? null,
          semester: term.semester ?? null,
          startsOn: term.startsOn ?? null,
          endsOn: term.endsOn ?? null,
          isDefault: (term.isDefault ?? false) && !foreignDefault,
          isActive: true,
          sortOrder: term.sortOrder ?? 0,
        };
        await tx
          .insert(termsTable)
          .values({ id: term.id, ...values })
          .onConflictDoUpdate({ target: termsTable.id, set: values });
        bump("terms", existingTermIds.has(term.id) ? "updated" : "inserted");
      }
    }

    // Rooms (matched by room code).
    const roomRows = await tx
      .select({ id: roomsTable.id, code: roomsTable.roomCode })
      .from(roomsTable);
    const roomIdByCode = new Map(roomRows.map((r) => [r.code, r.id]));
    for (const room of seed.rooms ?? []) {
      const values = {
        roomCode: room.code,
        fullName: room.fullName ?? null,
        buildingId: buildingIdByName.get(nameKey(room.buildingName)) ?? null,
        category: room.category ?? null,
        directions: room.directions ?? null,
      };
      const existingId = roomIdByCode.get(room.code);
      if (existingId != null) {
        await tx.update(roomsTable).set(values).where(eq(roomsTable.id, existingId));
        bump("rooms", "updated");
      } else {
        const [inserted] = await tx
          .insert(roomsTable)
          .values(values)
          .returning({ id: roomsTable.id });
        roomIdByCode.set(room.code, inserted.id);
        bump("rooms", "inserted");
      }
    }

    // Classes — same natural-key upsert as the generic importer.
    const classes = seed.classes ?? [];
    if (classes.length) {
      const lookup = buildRoomLookup(
        [...roomIdByCode.entries()].map(([code, id]) => ({ id, code })),
        [],
      );
      const incomingRows = classes.map((row) => {
        let roomId: number | null = null;
        if (row.roomCode) {
          const match = matchRoomId(lookup, row.roomCode);
          if (match) roomId = match.roomId;
        }
        return {
          courseCode: row.courseCode,
          section: row.section,
          type: row.type,
          courseTitle: row.courseTitle ?? null,
          schedule: row.schedule,
          roomId,
          termId: row.termId,
        };
      });
      const termIds = [...new Set(classes.map((c) => c.termId))];
      const existingClasses = await tx
        .select({
          id: classesTable.id,
          courseCode: classesTable.courseCode,
          section: classesTable.section,
          type: classesTable.type,
          courseTitle: classesTable.courseTitle,
          schedule: classesTable.schedule,
          roomId: classesTable.roomId,
          termId: classesTable.termId,
        })
        .from(classesTable)
        .where(inArray(classesTable.termId, termIds));
      const existingByKey = new Map<string, (typeof existingClasses)[number]>();
      for (const row of existingClasses) {
        if (row.termId == null) continue;
        existingByKey.set(
          classNaturalKey({
            termId: row.termId,
            courseCode: row.courseCode ?? "",
            section: row.section,
            type: row.type,
          }),
          row,
        );
      }
      const { summary, inserts, updates } = summarizeImportChanges({
        replaceTerm: false,
        existingKeys: new Set(existingByKey.keys()),
        existingByKey,
        incomingRows,
      });
      for (const { id, row } of updates) {
        await tx.update(classesTable).set(row).where(eq(classesTable.id, id));
      }
      if (inserts.length > 0) await tx.insert(classesTable).values(inserts);
      counts.classes = { inserted: summary.inserted, updated: summary.updated };
      await tx
        .update(termsTable)
        .set({ classesImportedAt: new Date().toISOString() })
        .where(inArray(termsTable.id, termIds));
    }

    for (const tableName of SYNC_TABLES) {
      await tx
        .insert(updateTable)
        .values({ tableName, syncKey: randomUUID() })
        .onConflictDoUpdate({
          target: updateTable.tableName,
          set: { syncKey: randomUUID() },
        });
    }
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        dryRun: false,
        campus: seed.meta.campus,
        counts,
      },
      null,
      2,
    ),
  );
} finally {
  await pool.end();
}
