/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A JOINED subclass may declare the join column of its root's relation, for
 * example `@Column({ name: "owner_id" }) ownerId` for the relation `owner` of
 * the root. The column is on the root's table alone.
 *
 * Both tables used to have it. Reads of the subclass joined the relation by
 * the root's column, while save() stored `ownerId` in the subclass's, so a
 * changed key was not seen again.
 */
import "reflect-metadata";
import {
  Column,
  DiscriminatorColumn,
  DiscriminatorValue,
  Entity,
  Index,
  Inheritance,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  SchemaDiff,
  SchemaGenerator,
  bufferPlugin,
  sql,
} from "../../../src";
import { createTestConnection } from "./test-connection";

const TABLES = ["jr_fox", "jr_dog", "jr_cat", "jr_bird", "jr_animal", "jr_zone", "jr_owner"];

function define() {
  @Entity({ name: "jr_owner" })
  class Owner {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20, nullable: true }) name!: string | null;
    @OneToMany(() => Animal, { mappedBy: "owner", cascade: true } as any) animals!: any;
    @OneToMany(() => Dog, { mappedBy: "owner" } as any) dogs!: any;
  }

  @Entity({ name: "jr_zone" })
  class Zone {
    @PrimaryColumn({ type: "int" }) region!: number;
    @PrimaryColumn({ type: "int" }) no!: number;
  }

  @Entity({ name: "jr_animal" })
  @Inheritance({ strategy: "JOINED" })
  @DiscriminatorColumn({ name: "kind", type: "varchar", length: 20 } as any)
  class Animal {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 20, nullable: true }) name!: string | null;
    @ManyToOne(() => Owner, (owner: any) => owner.animals)
    @RelationColumn({ name: "owner_id", nullable: true })
    owner!: any;
    @ManyToOne(() => Zone, () => undefined as any)
    @RelationColumn([
      { name: "zone_region", referencedColumn: "region", nullable: true },
      { name: "zone_no", referencedColumn: "no", nullable: true },
    ])
    zone!: any;
  }

  /** Declares the root's join column, and has a relation of its own. */
  @Entity({ name: "jr_dog" })
  @DiscriminatorValue("dog")
  class Dog extends Animal {
    @Index()
    @Column({ type: "int", nullable: true, name: "owner_id" })
    ownerId!: number | null;
    @Column({ type: "int", nullable: true }) tricks!: number | null;
    @ManyToOne(() => Owner, () => undefined as any)
    @RelationColumn({ name: "trainer_id", nullable: true })
    trainer!: any;
  }

  /** The same column under another property, and one column of a key over two. */
  @Entity({ name: "jr_cat" })
  @DiscriminatorValue("cat")
  class Cat extends Animal {
    @Index()
    @Column({ type: "int", nullable: true, name: "owner_id" })
    ownerRef!: number | null;
    @Column({ type: "int", nullable: true, name: "zone_region" }) zoneRegion!: number | null;
    @Column({ type: "int", nullable: true }) lives!: number | null;
  }

  /**
   * Relations of its own on the root's join column, one of them for half of
   * a key over two columns, and a property for the discriminator.
   */
  @Entity({ name: "jr_fox" })
  @DiscriminatorValue("fox")
  class Fox extends Animal {
    @Column({ type: "varchar", length: 20, name: "kind" }) type!: string;
    @ManyToOne(() => Owner, () => undefined as any)
    @RelationColumn({ name: "owner_id", nullable: false })
    keeper!: any;
    @OneToOne(() => Zone)
    @RelationColumn([
      { name: "zone_region", referencedColumn: "region", nullable: true },
      { name: "den_no", referencedColumn: "no", nullable: true },
    ])
    den!: any;
  }

  /** Declares none of the root's columns. */
  @Entity({ name: "jr_bird" })
  @DiscriminatorValue("bird")
  class Bird extends Animal {
    @Column({ type: "int", nullable: true }) wings!: number | null;
  }

  return { Owner, Zone, Animal, Dog, Cat, Fox, Bird };
}

export function defineJoinedRootJoinColumnSuite(label: string, options: () => Record<string, any>): void {
  describe(`[Integration][${label}] a JOINED subclass that declares the join column of its root`, () => {
    let conn: any;
    let em: any;
    let e: ReturnType<typeof define>;
    let ann: any;
    let bob: any;

    const connect = async (synchronize: unknown) => {
      conn = await createTestConnection({ ...options(), synchronize, logging: false } as any, () => {
        e = define();
        return { entities: Object.values(e) };
      });
      em = conn.em;
      em.extend(bufferPlugin());
    };
    const dropTables = async () => {
      for (const table of TABLES) await em.query(`DROP TABLE IF EXISTS ${table}`);
    };
    const number = (value: any) => (value === null || value === undefined ? value : Number(value));
    /** The key each row of the root's table holds. */
    const owners = async () =>
      (await em.query("SELECT owner_id FROM jr_animal ORDER BY id")).map((row: any) => number(row.owner_id));
    const names = async (statement: string) =>
      (await em.query(statement)).map((row: any) => String(row.name)).sort();
    const schema = () => (options().type === "postgres" ? "current_schema()" : "DATABASE()");
    const columnsOf = (table: string) =>
      names(
        options().type === "sqlite"
          ? `PRAGMA table_info(${table})`
          : `SELECT column_name AS name FROM information_schema.columns WHERE table_schema = ${schema()} AND table_name = '${table}'`,
      );
    /** The indexes that `@Index()` created on `table`. */
    const indexesOf = async (table: string) => {
      const all = await names(
        options().type === "sqlite"
          ? `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = '${table}'`
          : options().type === "postgres"
            ? `SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename = '${table}'`
            : `SELECT DISTINCT index_name AS name FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = '${table}'`,
      );
      return all.filter((name: string) => name.startsWith("INDEX_"));
    };

    beforeAll(() => connect(true), 60000);
    afterAll(async () => {
      if (em) await dropTables();
      await conn?.cleanup();
    }, 60000);

    beforeEach(async () => {
      for (const table of TABLES) await em.query(`DELETE FROM ${table}`);
      [ann, bob] = [await em.save(e.Owner, { name: "ann" }), await em.save(e.Owner, { name: "bob" })];
      await em.insertMany(e.Zone, [{ region: 1, no: 1 }, { region: 2, no: 1 }]);
    });

    it("only the root's table has the column and its index", async () => {
      const layout = {
        jr_animal: ["id", "kind", "name", "owner_id", "zone_no", "zone_region"],
        jr_dog: ["id", "trainer_id", "tricks"],
        jr_cat: ["id", "lives"],
        jr_fox: ["den_no", "id"],
        jr_bird: ["id", "wings"],
      };
      const generator = new SchemaGenerator({ dialect: options().type });
      for (const [table, columns] of Object.entries(layout)) {
        expect([table, await columnsOf(table)]).toEqual([table, columns]);
        expect([table, await indexesOf(table)]).toEqual([table, table === "jr_animal" ? ["INDEX_jr_animal_owner_id"] : []]);
      }
      // A generated migration creates the same tables.
      const ddl = (Target: any) => generator.generateCreateTableDDL(Target);
      expect(ddl(e.Animal)).toContain("owner_id");
      for (const Target of [e.Dog, e.Cat, e.Fox, e.Bird]) expect(ddl(Target)).not.toMatch(/owner_id|zone_region|kind/);
      const indexed = [e.Animal, e.Dog, e.Cat, e.Fox, e.Bird].map((Target) => generator.generateIndexDefs(Target).length);
      expect(indexed).toEqual([1, 0, 0, 0, 0]);
      const runner = { query: (statement: string) => em.query(statement) };
      const diff = await new SchemaDiff().diff(Object.values(e), runner as any, options().type);
      expect([diff.addColumns, diff.dropColumns, diff.alterColumns]).toEqual([[], [], []]);
    });

    it.each([["Dog", "ownerId"], ["Cat", "ownerRef"]] as const)("save() of a %s stores %s where reads take it from", async (entity, key) => {
      const Target = e[entity];
      const row = await em.save(Target, { name: "a", [key]: ann.id });
      expect(row).toMatchObject({ [key]: ann.id });
      const read = async () => (await em.find(Target, { where: { id: row.id }, relations: ["owner"] }))[0];
      expect(await read()).toMatchObject({ [key]: ann.id, owner: { name: "ann" } });

      const plain = await em.findOne(Target, { where: { id: row.id } });
      plain[key] = bob.id;
      await em.save(Target, plain);
      expect(await read()).toMatchObject({ [key]: bob.id, owner: { name: "bob" } });

      await em.save(Target, { id: row.id, owner: { id: ann.id } });
      expect(await read()).toMatchObject({ [key]: ann.id, owner: { name: "ann" } });

      await em.save(Target, { id: row.id, [key]: null });
      expect(await read()).toMatchObject({ [key]: null, owner: null });
      expect(await owners()).toEqual([null]);
    });

    it("saveMany(), updateMany() and a write buffer store it there too", async () => {
      const [a, b] = await em.saveMany(e.Dog, [{ ownerId: ann.id, tricks: 1 }, { owner: { id: bob.id }, tricks: 2 }]);
      expect(await owners()).toEqual([ann.id, bob.id]);
      await em.updateMany(e.Dog, { ownerId: bob.id, tricks: 3 }, { where: { ownerId: ann.id } });
      expect(await owners()).toEqual([bob.id, bob.id]);

      const buffer = em.buffer();
      const [first, second] = [
        await buffer.findOne(e.Dog, { where: { id: a.id } }),
        await buffer.findOne(e.Dog, { where: { id: b.id } }),
      ];
      expect([first.ownerId, first.tricks]).toEqual([bob.id, 3]);
      first.ownerId = ann.id;
      second.ownerId = null;
      buffer.save(e.Dog, { ownerId: bob.id });
      await buffer.flush();
      expect(await owners()).toEqual([ann.id, null, bob.id]);
    });

    it("a cascade from the related row and a flush store it there", async () => {
      const dog = await em.save(e.Dog, { ownerId: ann.id, tricks: 1 });
      const read = await em.findOne(e.Dog, { where: { id: dog.id } });
      await em.save(e.Owner, { id: bob.id, animals: [read] });
      expect(await owners()).toEqual([bob.id]);
      expect(await em.findOne(e.Dog, { where: { id: dog.id } })).toMatchObject({ ownerId: bob.id, tricks: 1 });

      const buffer = em.buffer();
      const owner = await buffer.findOne(e.Owner, { where: { id: ann.id } });
      owner.animals = [await buffer.findOne(e.Dog, { where: { id: dog.id } })];
      await buffer.flush();
      expect(await owners()).toEqual([ann.id]);
    });

    it("every read finds and gives the same key", async () => {
      await em.save(e.Dog, { name: "a", ownerId: ann.id, tricks: 1, trainer: { id: bob.id } });
      await em.save(e.Dog, { name: "b", owner: { id: bob.id }, tricks: 2 });
      await em.save(e.Cat, { name: "c", ownerRef: ann.id, lives: 9 });
      const where = { ownerId: ann.id };
      expect(await em.find(e.Dog, { where })).toMatchObject([{ name: "a", ownerId: ann.id, tricks: 1 }]);
      expect(await em.count(e.Dog, where)).toBe(1);
      expect((await em.findWithCursor(e.Dog, { where, take: 5 })).data).toMatchObject([{ name: "a", ownerId: ann.id }]);
      const built = () => em.createQueryBuilder(e.Dog, "d");
      expect(await built().where("ownerId", ann.id).getMany()).toMatchObject([{ name: "a", ownerId: ann.id, tricks: 1 }]);
      expect(await built().orderBy({ ownerId: "DESC" }).getMany()).toMatchObject([{ ownerId: bob.id }, { ownerId: ann.id }]);

      // Through the root, each row still has the property its class declares.
      const rows = [
        { name: "a", ownerId: ann.id, tricks: 1 },
        { name: "b", ownerId: bob.id, tricks: 2 },
        { name: "c", ownerRef: ann.id, lives: 9 },
      ];
      expect(await em.find(e.Animal, { orderBy: { id: "ASC" } })).toMatchObject(rows);
      expect(await em.createQueryBuilder(e.Animal, "a").orderBy({ id: "ASC" }).getMany()).toMatchObject(rows);
      const related = await em.find(e.Animal, { relations: ["owner"], orderBy: { id: "ASC" } });
      expect(related.map((row: any) => row.owner?.name)).toEqual(["ann", "bob", "ann"]);
      expect(related[0]).toBeInstanceOf(e.Dog);
    });

    it("the query builder gives the join columns that no @Column declares", async () => {
      await em.save(e.Dog, { ownerId: ann.id, trainer: { id: bob.id } });
      await em.save(e.Bird, { owner: { id: bob.id }, wings: 2 });
      const keys = ["owner_id", "ownerId", "trainer_id", "trainerId"];
      for (const Target of [e.Dog, e.Bird]) {
        const [found] = await em.find(Target);
        const [built] = await em.createQueryBuilder(Target, "t").getMany();
        for (const key of keys) expect([Target.name, key, number(built[key])]).toEqual([Target.name, key, number(found[key])]);
      }
    });

    it("the query builder joins and filters by an inherited relation", async () => {
      await em.save(e.Dog, { name: "a", ownerId: ann.id, tricks: 1, trainer: { id: bob.id } });
      await em.save(e.Dog, { name: "b", tricks: 2 });
      await em.save(e.Cat, { name: "c", ownerRef: bob.id });
      await em.save(e.Bird, { name: "d", owner: { id: ann.id } });
      const query = (Target: any) => em.createQueryBuilder(Target, "t").orderBy({ id: "ASC" });
      const first = { name: "a", ownerId: ann.id, tricks: 1 };

      // An alias that makes "owner_id" of the joined key and the join column.
      for (const alias of ["o", "owner"]) {
        const joined = await query(e.Dog).leftJoinRelationAndSelect("owner", alias).getMany();
        expect(joined).toMatchObject([{ ...first, owner: { id: ann.id, name: "ann" } }, { name: "b", ownerId: null, owner: null }]);
      }
      expect(await query(e.Dog).leftJoinRelationAndSelect("trainer", "o").getMany()).toMatchObject([
        { ...first, trainer: { name: "bob" } }, { name: "b", trainer: null },
      ]);
      expect(await query(e.Dog).innerJoinRelation("owner", "o").where("o.name", "ann").getMany()).toMatchObject([first]);
      expect(await query(e.Dog).whereHas("owner").getMany()).toMatchObject([first]);
      expect(await query(e.Dog).whereNotHas("owner").getMany()).toMatchObject([{ name: "b" }]);
      expect(await query(e.Dog).whereHas("owner").getCount()).toBe(1);
      expect((await query(e.Dog).withCount("owner", "n").getRawMany()).map((row: any) => Number(row.n))).toEqual([1, 0]);
      expect(await query(e.Bird).leftJoinRelationAndSelect("owner", "o").getMany()).toMatchObject([
        { name: "d", owner: { name: "ann" } },
      ]);

      const added = await query(e.Dog).addSelect("t.tricks", "x").where("name", "a").getRawMany();
      expect(added).toMatchObject([{ name: "a", x: 1 }]);

      // Grouped by the key: PostgreSQL has to see that it decides the columns of both tables.
      const counts = (built: any) => built.groupBy(["id"]).getRawMany();
      const count = sql`COUNT(*)`;
      expect(await counts(query(e.Dog).addSelect(count, "n"))).toMatchObject([{ name: "a", tricks: 1 }, { name: "b", tricks: 2 }]);
      expect(await counts(query(e.Dog))).toMatchObject([{ name: "a" }, { name: "b" }]);

      // From the related row, with a condition on a column of either table.
      const names = async (built: any) => (await built.getMany()).map((owner: any) => owner.name);
      expect(await names(query(e.Owner).whereHas("dogs"))).toEqual(["ann"]);
      expect(await names(query(e.Owner).whereHas("dogs", (dog: any) => dog.where("name", "a").where("tricks", 1)))).toEqual(["ann"]);
      expect(await names(query(e.Owner).whereHas("dogs", (dog: any) => dog.where("name", "b")))).toEqual([]);
      expect((await query(e.Owner).withCount("dogs", "n").getRawMany()).map((row: any) => Number(row.n))).toEqual([1, 0]);
      expect((await query(e.Owner).withCount("animals", "n").getRawMany()).map((row: any) => Number(row.n))).toEqual([2, 1]);
    });

    it("a relation the subclass declares on the root's column reads and writes that column", async () => {
      await em.save(e.Fox, { keeper: { id: ann.id }, den: { region: 2, no: 1 } });
      const [row] = await em.query("SELECT owner_id, zone_region, zone_no FROM jr_animal");
      expect([row.owner_id, row.zone_region, row.zone_no].map(number)).toEqual([ann.id, 2, null]);
      const [den] = await em.query("SELECT den_no FROM jr_fox");
      expect(number(den.den_no)).toBe(1);
      const expected = [{ type: "fox", keeper: { name: "ann" }, den: { region: 2, no: 1 } }];
      expect(await em.find(e.Fox, { relations: ["keeper", "den"] })).toMatchObject(expected);
      const built = em.createQueryBuilder(e.Fox, "f").leftJoinRelationAndSelect("keeper", "k").leftJoinRelationAndSelect("den", "n");
      expect(await built.getMany()).toMatchObject(expected);
    });

    it("a key over two columns stays whole when the subclass declares one of them", async () => {
      const cat = await em.save(e.Cat, { zone: { region: 1, no: 1 }, lives: 9 });
      const stored = async () => {
        const [row] = await em.query("SELECT zone_region, zone_no FROM jr_animal");
        return [number(row.zone_region), number(row.zone_no)];
      };
      expect(await stored()).toEqual([1, 1]);
      const read = (await em.find(e.Cat, { where: { id: cat.id }, relations: ["zone"] }))[0];
      expect(read).toMatchObject({ zoneRegion: 1, zone: { region: 1, no: 1 } });
      await em.save(e.Cat, { id: cat.id, zoneRegion: 2 });
      expect(await stored()).toEqual([2, 1]);
      await em.save(e.Cat, { id: cat.id, zone: null });
      expect(await stored()).toEqual([null, null]);
    });

    /**
     * The statement of docs/upgrade-4.0.md that copies the keys which only
     * the subclass's table holds.
     */
    const COPY =
      "UPDATE jr_animal SET owner_id = (SELECT jr_dog.owner_id FROM jr_dog WHERE jr_dog.id = jr_animal.id) " +
      "WHERE owner_id IS NULL AND id IN (SELECT id FROM jr_dog WHERE owner_id IN (SELECT id FROM jr_owner))";

    it("the upgrade statements move the keys of an earlier version", async () => {
      const saved = await em.saveMany(e.Dog, [{ tricks: 1 }, { ownerId: ann.id, tricks: 2 }, { tricks: 3 }, { tricks: 4 }]);
      await em.query("ALTER TABLE jr_dog ADD COLUMN owner_id INTEGER NULL");
      await em.query("CREATE INDEX INDEX_jr_dog_owner_id ON jr_dog (owner_id)");
      await em.query(`UPDATE jr_dog SET owner_id = ${bob.id} WHERE id = ${saved[0].id}`);
      // The key of an owner that was deleted since.
      await em.query(`UPDATE jr_dog SET owner_id = 99999 WHERE id = ${saved[3].id}`);
      expect((await em.find(e.Dog, { orderBy: { id: "ASC" } })).map((dog: any) => dog.ownerId)).toEqual([null, ann.id, null, null]);

      if (options().type !== "sqlite") {
        // synchronize leaves the old column where it is, with its keys.
        await conn.cleanup();
        await connect(true);
        expect(await columnsOf("jr_dog")).toContain("owner_id");
      }
      await em.query(COPY);
      expect(await owners()).toEqual([bob.id, ann.id, null, null]);

      // A generated migration drops it, so the keys have to be copied before.
      const runner = { query: (statement: string) => em.query(statement) };
      const diff = await new SchemaDiff().diff(Object.values(e), runner as any, options().type);
      expect(diff.dropColumns.map((c: any) => `${c.tableName}.${c.columnName}`)).toEqual(["jr_dog.owner_id"]);
      if (options().type === "sqlite") await em.query("DROP INDEX INDEX_jr_dog_owner_id");
      await em.query("ALTER TABLE jr_dog DROP COLUMN owner_id");
      const after = await new SchemaDiff().diff(Object.values(e), runner as any, options().type);
      expect([after.dropColumns, after.addColumns, after.alterColumns]).toEqual([[], [], []]);
      expect(await em.find(e.Dog, { orderBy: { id: "ASC" } })).toMatchObject([
        { ownerId: bob.id, tricks: 1 }, { ownerId: ann.id, tricks: 2 }, { ownerId: null, tricks: 3 }, { ownerId: null, tricks: 4 },
      ]);
    }, 60000);
  });
}
