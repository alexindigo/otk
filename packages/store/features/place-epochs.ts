// SPDX-License-Identifier: LGPL-3.0-only
import type { OtkDb } from "../db.ts";
import type { FeatureMigrations } from "../migrations.ts";

export const placeEpochsMigrations: FeatureMigrations = {
  feature: "place-epochs",
  migrations: [{
    version: 1,
    sql: new URL("./migrations/place-epochs/001.sql", import.meta.url),
  }],
};

export class PlaceEpochsStore {
  constructor(readonly db: OtkDb) {}

  get(place: string): number | undefined {
    const row = this.db.connection.prepare(
      "SELECT epoch FROM place_epochs WHERE place=?",
    ).get(place);
    return row ? Number(row.epoch) : undefined;
  }

  record(place: string, marker: string): number {
    const db = this.db;
    return db.write(function recordDistinctStart() {
      const row = db.connection.prepare(
        "SELECT epoch, marker FROM place_epochs WHERE place=?",
      ).get(place);
      if (row?.marker === marker) return Number(row.epoch);
      const epoch = row ? Number(row.epoch) + 1 : 1;
      db.connection.prepare(
        "INSERT INTO place_epochs (place,epoch,marker,updated) VALUES (?,?,?,?) " +
          "ON CONFLICT(place) DO UPDATE SET epoch=excluded.epoch, marker=excluded.marker, updated=excluded.updated",
      ).run(place, epoch, marker, Date.now());
      return epoch;
    });
  }
}
