/**
 * RelationMetadataResolver caches relation lookups per merged metadata view.
 * The cache must stay invisible: a tenant layer gets its own answer, and a
 * metadata change (a layer write, or an in-place edit register() reports
 * through noteMetadataChanged()) is seen by the next lookup.
 */
import "reflect-metadata";
import { Column, Entity, ManyToOne, PrimaryGeneratedColumn } from "../../src/decorators";
import { COLUMN_TOKEN } from "../../src/decorators/Column";
import { ManyToOneMetadata } from "../../src/decorators/ManyToOne";
import { RelationMetadataResolver } from "../../src/core/RelationMetadataResolver";
import { MetadataContext } from "../../src/metadata/MetadataContext";
import { ColumnMetadata, ManyToOneScanner, MetadataLayerRegistry } from "../../src/scanner";
import { getScannerInstance } from "../../src/scanner/ScannerContainer";

@Entity()
class RmcTeam {
  @PrimaryGeneratedColumn()
  id!: number;
}

@Entity()
class RmcPlayer {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: "int" })
  teamId!: number;

  @ManyToOne(() => RmcTeam, (t: RmcTeam) => t.id)
  team!: RmcTeam;
}

const TENANT = "rmc-tenant";

function teamIdColumn(): ColumnMetadata {
  const columns = Reflect.getMetadata(COLUMN_TOKEN, RmcPlayer.prototype) as ColumnMetadata[];
  return columns.find((col) => col.propertyKey === "teamId")!;
}

describe("RelationMetadataResolver relation cache", () => {
  const resolver = new RelationMetadataResolver();

  afterEach(() => {
    MetadataLayerRegistry.getInstance().removeLayer(TENANT);
  });

  it("returns the same frozen result for repeated lookups", () => {
    const first = resolver.resolveManyToOneMetadata(RmcPlayer);
    const second = resolver.resolveManyToOneMetadata(RmcPlayer);

    expect(second).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(first.map((rel) => rel.columnName)).toEqual(["team"]);
  });

  it("answers a tenant layer from that layer, not from the public lookup", () => {
    const publicRelations = resolver.resolveManyToOneMetadata(RmcPlayer);

    MetadataContext.run(TENANT, () => {
      // A tenant-only relation, written the way a Copy-on-Write delta is.
      const scanner = getScannerInstance(ManyToOneScanner);
      scanner.set<ManyToOneMetadata<unknown>>(scanner.createUniqueKey(), {
        ...publicRelations[0],
        columnName: "coach",
        joinColumn: "coach_id",
      } as ManyToOneMetadata<unknown>);

      const tenantRelations = resolver.resolveManyToOneMetadata(RmcPlayer);
      expect(tenantRelations.map((rel) => rel.columnName).sort()).toEqual(["coach", "team"]);
    });

    expect(resolver.resolveManyToOneMetadata(RmcPlayer).map((rel) => rel.columnName)).toEqual([
      "team",
    ]);
  });

  it("sees an in-place column rename once it is reported", () => {
    const column = teamIdColumn();
    const original = column.name;
    try {
      expect(resolver.resolveManyToOneMetadata(RmcPlayer)[0].joinColumn).toBe(original);

      // What the naming strategy does at register(): rename in place.
      column.name = "team_ref";
      MetadataLayerRegistry.getInstance().noteMetadataChanged();

      expect(resolver.resolveManyToOneMetadata(RmcPlayer)[0].joinColumn).toBe("team_ref");
    } finally {
      column.name = original;
      MetadataLayerRegistry.getInstance().noteMetadataChanged();
    }
  });
});
