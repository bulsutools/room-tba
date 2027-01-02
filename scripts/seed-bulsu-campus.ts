/**
 * Seed BulSU Malolos Campus 1 + Campus 2 data from data/bulsu-seed.json:
 * colleges, buildings, places, terms, rooms, and the captured class sections.
 * Idempotent by natural key (name / code / term+course+section+type).
 *
 * Usage:
 *   bun run seed:bulsu
 *   bun run scripts/seed-bulsu-campus.ts [--dry-run] [--overwrite]
 *
 * Existing buildings, places, rooms and classes are left untouched by default
 * so editor corrections and later imports survive a rerun; pass --overwrite to
 * replace them with the seed values.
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
  editorHistoryTable,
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
import { normalizeRoomCode } from "../src/lib/normalize-room-code";
import { loadEnv } from "./load-env";

loadEnv();

const SEED_PATH = join(import.meta.dir, "..", "data", "bulsu-seed.json");
const dryRun = process.argv.includes("--dry-run");
const overwrite = process.argv.includes("--overwrite");
const runKey = `seed-bulsu-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}`;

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

type HistoryTx = {
  insert: typeof db.insert;
};

async function recordSeedHistory(
  tx: HistoryTx,
  entry: {
    entityType: string;
    entityId: number;
    before: unknown;
    after: unknown;
    versionBefore?: number | null;
    versionAfter?: number | null;
    reason: string;
  },
) {
  await tx.insert(editorHistoryTable).values({
    entityType: entry.entityType,
    entityId: entry.entityId,
    action: "bulk-update",
    before: entry.before,
    after: entry.after,
    versionBefore: entry.versionBefore ?? null,
    versionAfter: entry.versionAfter ?? null,
    editedBy: "maintenance-script",
    summary: `[bulk:${runKey}] ${entry.reason}`,
  });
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

    // Buildings (matched by normalized name). Existing rows are preserved by
    // default so editor-corrected pins survive; --overwrite applies seed values.
    const existingBuildings = await tx
      .select({
        id: buildingsTable.id,
        name: buildingsTable.buildingName,
        lat: buildingsTable.lat,
        lon: buildingsTable.lon,
        buildingType: buildingsTable.buildingType,
        directions: buildingsTable.directions,
        version: buildingsTable.version,
      })
      .from(buildingsTable);
    const buildingByKey = new Map(existingBuildings.map((b) => [nameKey(b.name), b]));
    for (const row of seed.buildings) {
      const key = nameKey(row.buildingName);
      const values = {
        buildingName: row.buildingName.trim(),
        lat: row.lat,
        lon: row.lon,
        buildingType: row.buildingType === "admin" ? ("admin" as const) : ("non-admin" as const),
        directions: row.directions?.trim() ?? "",
      };
      const existing = buildingByKey.get(key);
      if (existing) {
        if (!overwrite) continue;
        const changed =
          existing.name !== values.buildingName ||
          existing.lat !== values.lat ||
          existing.lon !== values.lon ||
          existing.buildingType !== values.buildingType ||
          existing.directions !== values.directions;
        if (!changed) continue;
        const nextVersion = existing.version + 1;
        await tx
          .update(buildingsTable)
          .set({ ...values, version: nextVersion, updatedAt: new Date().toISOString() })
          .where(eq(buildingsTable.id, existing.id));
        await recordSeedHistory(tx, {
          entityType: "building",
          entityId: existing.id,
          before: existing,
          after: { ...values, version: nextVersion },
          versionBefore: existing.version,
          versionAfter: nextVersion,
          reason: "seed:bulsu --overwrite building update",
        });
        bump("buildings", "updated");
      } else {
        const [inserted] = await tx
          .insert(buildingsTable)
          .values(values)
          .returning({ id: buildingsTable.id, name: buildingsTable.buildingName });
        buildingByKey.set(key, {
          id: inserted.id,
          name: inserted.name,
          lat: values.lat,
          lon: values.lon,
          buildingType: values.buildingType,
          directions: values.directions,
          version: 1,
        });
        bump("buildings", "inserted");
      }
    }

    // Places (matched by normalized name). Existing rows are preserved by
    // default; --overwrite applies seed values.
    const existingPlaces = await tx
      .select({
        id: placesTable.id,
        name: placesTable.name,
        category: placesTable.category,
        lat: placesTable.lat,
        lon: placesTable.lon,
        description: placesTable.description,
        version: placesTable.version,
      })
      .from(placesTable);
    const placeByKey = new Map(existingPlaces.map((p) => [nameKey(p.name), p]));
    for (const row of seed.places) {
      const key = nameKey(row.name);
      const values = {
        name: row.name.trim(),
        category: row.category,
        lat: row.lat,
        lon: row.lon,
        description: row.description ?? null,
      };
      const existing = placeByKey.get(key);
      if (existing) {
        if (!overwrite) continue;
        const changed =
          existing.name !== values.name ||
          existing.category !== values.category ||
          existing.lat !== values.lat ||
          existing.lon !== values.lon ||
          existing.description !== values.description;
        if (!changed) continue;
        const nextVersion = existing.version + 1;
        await tx
          .update(placesTable)
          .set({ ...values, version: nextVersion, updatedAt: new Date().toISOString() })
          .where(eq(placesTable.id, existing.id));
        await recordSeedHistory(tx, {
          entityType: "place",
          entityId: existing.id,
          before: existing,
          after: { ...values, version: nextVersion },
          versionBefore: existing.version,
          versionAfter: nextVersion,
          reason: "seed:bulsu --overwrite place update",
        });
        bump("places", "updated");
      } else {
        const [inserted] = await tx
          .insert(placesTable)
          .values(values)
          .returning({ id: placesTable.id, name: placesTable.name });
        placeByKey.set(key, {
          id: inserted.id,
          name: inserted.name,
          category: values.category,
          lat: values.lat,
          lon: values.lon,
          description: values.description,
          version: 1,
        });
        bump("places", "inserted");
      }
    }

    // Terms (upsert by id). Keep another existing default term if one exists;
    // for existing rows preserve omitted fields such as endsOn/isActive.
    const terms = seed.terms ?? [];
    const insertedTermIds = new Set<number>();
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
        const insertValues = {
          label: term.label,
          schoolYear: term.schoolYear ?? null,
          semester: term.semester ?? null,
          startsOn: term.startsOn ?? null,
          endsOn: term.endsOn ?? null,
          isDefault: (term.isDefault ?? false) && !foreignDefault,
          isActive: true,
          sortOrder: term.sortOrder ?? 0,
        };
        if (existingTermIds.has(term.id)) {
          const updateValues: Record<string, unknown> = { label: term.label };
          if (term.schoolYear !== undefined) updateValues.schoolYear = term.schoolYear;
          if (term.semester !== undefined) updateValues.semester = term.semester;
          if (term.startsOn != null) updateValues.startsOn = term.startsOn;
          if (term.endsOn != null) updateValues.endsOn = term.endsOn;
          if (term.sortOrder !== undefined) updateValues.sortOrder = term.sortOrder;
          if (term.isDefault !== undefined && !foreignDefault) updateValues.isDefault = term.isDefault;
          await tx.update(termsTable).set(updateValues).where(eq(termsTable.id, term.id));
          bump("terms", "updated");
        } else {
          await tx.insert(termsTable).values({ id: term.id, ...insertValues });
          insertedTermIds.add(term.id);
          bump("terms", "inserted");
        }
      }
    }

    // Rooms (matched by normalized room code so spacing variants reuse a row).
    const roomRows = await tx
      .select({
        id: roomsTable.id,
        code: roomsTable.roomCode,
        fullName: roomsTable.fullName,
        buildingId: roomsTable.buildingId,
        category: roomsTable.category,
        directions: roomsTable.directions,
        version: roomsTable.version,
      })
      .from(roomsTable);
    const roomsByNorm = new Map<string, typeof roomRows>();
    for (const row of roomRows) {
      const key = normalizeRoomCode(row.code);
      const list = roomsByNorm.get(key) ?? [];
      list.push(row);
      roomsByNorm.set(key, list);
    }
    const roomIdBySeedCode = new Map<string, number>();
    for (const room of seed.rooms ?? []) {
      const norm = normalizeRoomCode(room.code);
      const matches = roomsByNorm.get(norm) ?? [];
      if (matches.length > 1) {
        throw new Error(
          `Multiple rooms match normalized code "${norm}": ${matches.map((m) => `${m.id}:${m.code}`).join(", ")}`,
        );
      }
      const buildingId = buildingByKey.get(nameKey(room.buildingName))?.id ?? null;
      const existing = matches[0];
      if (existing) {
        roomIdBySeedCode.set(room.code, existing.id);
        if (!overwrite) continue;
        const updateValues: Record<string, unknown> = {
          fullName: room.fullName ?? existing.fullName,
          buildingId: buildingId ?? existing.buildingId,
          category: room.category ?? existing.category,
        };
        if (room.directions !== undefined) updateValues.directions = room.directions;
        const changed =
          (updateValues.fullName ?? null) !== existing.fullName ||
          (updateValues.buildingId ?? null) !== existing.buildingId ||
          (updateValues.category ?? null) !== existing.category ||
          (room.directions !== undefined && room.directions !== existing.directions);
        if (changed) {
          const nextVersion = existing.version + 1;
          await tx
            .update(roomsTable)
            .set({ ...updateValues, version: nextVersion, updatedAt: new Date().toISOString() })
            .where(eq(roomsTable.id, existing.id));
          await recordSeedHistory(tx, {
            entityType: "room",
            entityId: existing.id,
            before: existing,
            after: { ...updateValues, version: nextVersion },
            versionBefore: existing.version,
            versionAfter: nextVersion,
            reason: "seed:bulsu --overwrite room update",
          });
          bump("rooms", "updated");
        }
      } else {
        const [inserted] = await tx
          .insert(roomsTable)
          .values({
            roomCode: room.code,
            fullName: room.fullName ?? null,
            buildingId,
            category: room.category ?? null,
            directions: room.directions ?? null,
          })
          .returning({ id: roomsTable.id });
        roomIdBySeedCode.set(room.code, inserted.id);
        roomsByNorm.set(norm, [
          {
            id: inserted.id,
            code: room.code,
            fullName: room.fullName ?? null,
            buildingId,
            category: room.category ?? null,
            directions: room.directions ?? null,
            version: 1,
          },
        ]);
        bump("rooms", "inserted");
      }
    }

    // Classes — same natural-key upsert as the generic importer.
    const classes = seed.classes ?? [];
    if (classes.length) {
      const lookup = buildRoomLookup(
        [...roomsByNorm.values()].flat().map((r) => ({ id: r.id, code: r.code })),
        [],
      );
      const incomingRows = classes.map((row) => {
        let roomId: number | null = null;
        if (row.roomCode) {
          roomId = roomIdBySeedCode.get(row.roomCode) ?? null;
          if (roomId == null) {
            const match = matchRoomId(lookup, row.roomCode);
            if (match) roomId = match.roomId;
          }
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
      if (overwrite) {
        for (const { id, row } of updates) {
          const before = existingByKey.get(classNaturalKey(row));
          await tx.update(classesTable).set(row).where(eq(classesTable.id, id));
          await recordSeedHistory(tx, {
            entityType: "class",
            entityId: id,
            before: before ?? null,
            after: row,
            reason: "seed:bulsu --overwrite class update",
          });
        }
      }
      if (inserts.length > 0) await tx.insert(classesTable).values(inserts);
      counts.classes = {
        inserted: summary.inserted,
        updated: overwrite ? summary.updated : 0,
      };
      if (insertedTermIds.size > 0) {
        await tx
          .update(termsTable)
          .set({ classesImportedAt: new Date().toISOString() })
          .where(inArray(termsTable.id, [...insertedTermIds]));
      }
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
        overwrite,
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
