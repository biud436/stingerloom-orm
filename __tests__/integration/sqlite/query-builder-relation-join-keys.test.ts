/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The query builder's relation joins and relation subqueries match on the
 * columns the relation actually holds (SQLite :memory:).
 *
 * - A `@OneToMany` whose `@ManyToOne` references a column other than the
 *   primary key joined the children on the parent's primary key, so
 *   `leftJoinRelationAndSelect`, `whereHas` and `withCount` matched the
 *   wrong children or none.
 * - The inverse side of a `@OneToOne` was joined on a `<property>_id`
 *   column of the source table that does not exist.
 *
 * Ids and referenced values are arranged so a match on the wrong column
 * finds a different row.
 *
 * Runs only under INTEGRATION_TEST=true (see jest.config.js).
 */
import "reflect-metadata";
import {
  Column,
  Entity,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryGeneratedColumn,
  RelationColumn,
  UniqueIndex,
} from "../../../src";
import type { Relation } from "../../../src";
import { EntityManager } from "../../../src/core/EntityManager";

@Entity({ name: "qbrk_country" })
@UniqueIndex(["iso_code"])
class Country {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 4, name: "iso_code" }) isoCode!: string;
  @Column({ type: "varchar", length: 20 }) name!: string;
  @OneToMany(() => City, { mappedBy: "country" }) cities?: Relation<City>[];
}

@Entity({ name: "qbrk_city" })
class City {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 20 }) name!: string;
  @ManyToOne(() => Country, (c: Country) => c.cities)
  @RelationColumn({ name: "country_code", type: "varchar", referencedColumn: "isoCode" } as any)
  country?: Relation<Country>;
}

@Entity({ name: "qbrk_user" })
class User {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 20 }) name!: string;
  @OneToOne(() => Profile, { inverseSide: "user" } as any) profile?: Relation<Profile>;
}

@Entity({ name: "qbrk_profile" })
class Profile {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 20 }) bio!: string;
  @OneToOne(() => User) @RelationColumn({ name: "user_ref" } as any) user?: Relation<User>;
}

describe("[Integration] SQLite: query builder relation join keys", () => {
  let em: EntityManager;

  beforeAll(async () => {
    em = new EntityManager();
    await em.register({
      type: "sqlite",
      database: ":memory:",
      entities: [Country, City, User, Profile],
      synchronize: true,
      logging: false,
    } as any);
    // Country 1 has code "B" and country 2 code "A": a city of "A" would
    // match country 1 by id if the join used the primary key.
    await em.query(`INSERT INTO qbrk_country (id, iso_code, name) VALUES (1, 'B', 'beta'), (2, 'A', 'alpha')`);
    await em.query(
      `INSERT INTO qbrk_city (id, name, country_code) VALUES (1, 'a1', 'A'), (2, 'a2', 'A'), (3, 'b1', 'B')`,
    );
    // Profile ids differ from the user ids they hold.
    await em.query(`INSERT INTO qbrk_user (id, name) VALUES (1, 'u1'), (2, 'u2'), (3, 'u3')`);
    await em.query(`INSERT INTO qbrk_profile (id, bio, user_ref) VALUES (1, 'of-u2', 2), (2, 'of-u3', 3)`);
  });

  afterAll(async () => {
    await em.propagateShutdown({ closeConnections: true } as any);
  });

  const countries = () => em.createQueryBuilder(Country, "c");
  const users = () => em.createQueryBuilder(User, "u");
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

  describe("OneToMany over a key that references another column", () => {
    it("joins the children holding the parent's referenced value", async () => {
      const rows = (await countries().leftJoinRelationAndSelect("cities", "ct").getMany()) as any[];
      const cities = Object.fromEntries(
        rows.map((c) => [c.name, (c.cities ?? []).map((ct: City) => ct.name).sort()]),
      );
      expect(cities).toEqual({ alpha: ["a1", "a2"], beta: ["b1"] });
    });

    it("filters with whereHas on the referenced value", async () => {
      const rows = await countries().whereHas("cities", (sub) => sub.where("name", "b1")).getMany();
      expect(rows.map((c) => c.name)).toEqual(["beta"]);
    });

    it("counts the children with withCount", async () => {
      const rows = (await countries().withCount("cities").getRawMany()) as any[];
      expect(rows.sort(byName).map((r) => [r.name, Number(r.cities_count)])).toEqual([
        ["alpha", 2],
        ["beta", 1],
      ]);
    });
  });

  describe("inverse side of a OneToOne", () => {
    it("joins the row whose owning side holds the source's key", async () => {
      const rows = (await users().leftJoinRelationAndSelect("profile", "p").getMany()) as any[];
      expect(rows.sort(byName).map((u) => [u.name, u.profile?.bio ?? null])).toEqual([
        ["u1", null],
        ["u2", "of-u2"],
        ["u3", "of-u3"],
      ]);
    });

    it("filters with whereHas and whereNotHas", async () => {
      const has = await users().whereHas("profile", (sub) => sub.where("bio", "of-u3")).getMany();
      expect(has.map((u) => u.name)).toEqual(["u3"]);
      const hasNot = await users().whereNotHas("profile").getMany();
      expect(hasNot.map((u) => u.name)).toEqual(["u1"]);
    });

    it("counts the related row with withCount", async () => {
      const rows = (await users().withCount("profile").getRawMany()) as any[];
      expect(rows.sort(byName).map((r) => [r.name, Number(r.profile_count)])).toEqual([
        ["u1", 0],
        ["u2", 1],
        ["u3", 1],
      ]);
    });
  });

  it("still joins the owning side of a OneToOne on its join column", async () => {
    const rows = (await em
      .createQueryBuilder(Profile, "p")
      .leftJoinRelationAndSelect("user", "u")
      .getMany()) as any[];
    expect(rows.map((p) => [p.bio, p.user?.name])).toEqual([
      ["of-u2", "u2"],
      ["of-u3", "u3"],
    ]);
  });
});
