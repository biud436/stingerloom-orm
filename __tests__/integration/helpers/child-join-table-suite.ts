/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * `synchronize` and the join table of a `@ManyToMany` that a SINGLE_TABLE
 * child owns. The child has no table of its own, and the passes that create
 * and compare join tables went over the entities that have one, so the join
 * table was never created and reading the relation failed.
 */
import "reflect-metadata";
import {
  Column,
  DiscriminatorColumn,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToMany,
  PrimaryColumn,
} from "../../../src";
import type { ColumnOption } from "../../../src/decorators/Column";
import { DatabaseClient } from "../../../src/DatabaseClient";
import { createTestConnection } from "./test-connection";

const VEHICLE = "cjt_vehicle";
const TAG = "cjt_tag";
const CAR_TAG = "cjt_car_tag";
const SCHEMA = "cjt_other";

interface Fixture {
  Tag: any;
  Vehicle: any;
  Car: any;
}

/** Vehicle and its SINGLE_TABLE child Car, which links to Tag. */
function define(key: ColumnOption, schema?: string): Fixture {
  class Tag {
    id!: any;
    name!: string;
  }
  PrimaryColumn(key)(Tag.prototype, "id");
  Column({ type: "varchar", length: 20 })(Tag.prototype, "name");
  Entity({ name: TAG, schema })(Tag);

  class Vehicle {
    id!: any;
  }
  PrimaryColumn(key)(Vehicle.prototype, "id");
  Inheritance({ strategy: "SINGLE_TABLE" })(Vehicle);
  DiscriminatorColumn({ name: "kind", type: "varchar", length: 20 })(Vehicle);
  DiscriminatorValue("vehicle")(Vehicle);
  Entity({ name: VEHICLE, schema })(Vehicle);

  class Car extends Vehicle {
    doors!: number;
    tags!: Tag[];
  }
  Column({ type: "int", nullable: true })(Car.prototype, "doors");
  ManyToMany(() => Tag, {
    joinTable: { name: CAR_TAG, joinColumn: "car_id", inverseJoinColumn: "tag_id" },
  })(Car.prototype, "tags");
  DiscriminatorValue("car")(Car);
  Entity()(Car);
  return { Tag, Vehicle, Car };
}

export function defineChildJoinTableSuite(
  label: string,
  type: string,
  options: () => Record<string, any>,
): void {
  describe(`[Integration][${label}] the join table of a SINGLE_TABLE child`, () => {
    const all = ({ Tag, Vehicle, Car }: Fixture) => [Tag, Vehicle, Car];

    async function connected<R>(
      synchronize: any,
      use: (em: any, fixture: Fixture) => Promise<R>,
      key: ColumnOption = { type: "int" },
      { schema, entities = all }: { schema?: string; entities?: (fixture: Fixture) => any[] } = {},
    ): Promise<R> {
      let fixture!: Fixture;
      const conn = await createTestConnection({ ...options(), synchronize, logging: false }, () => {
        fixture = define(key, schema);
        return { entities: entities(fixture) };
      }).catch(async (error) => {
        // A boot that fails has no cleanup() to give.
        await DatabaseClient.getInstance().close();
        throw error;
      });
      try {
        return await use(conn.em, fixture);
      } finally {
        await conn.cleanup();
      }
    }

    const run = (...statements: string[]) =>
      connected(false, async (em) => {
        let rows: any;
        for (const statement of statements) rows = await em.query(statement);
        return rows;
      });

    const clear = async () => {
      await run(...[CAR_TAG, VEHICLE, TAG].map((table) => `DROP TABLE IF EXISTS ${table}`));
      if (type === "postgres") await run(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    };
    beforeEach(clear, 30000);
    afterEach(clear, 30000);

    const fill = async (em: any, prefix = "") => {
      await em.query(`INSERT INTO ${prefix}${TAG} (id, name) VALUES (1, 'red')`);
      await em.query(`INSERT INTO ${prefix}${VEHICLE} (id, kind, doors) VALUES (7, 'car', 4)`);
      await em.query(`INSERT INTO ${prefix}${CAR_TAG} (car_id, tag_id) VALUES (7, 1)`);
    };
    const namesOf = async (em: any, { Car }: Fixture) => {
      const cars = await em.find(Car, { relations: ["tags"] });
      return cars.map((car: any) => [Number(car.id), car.tags.map((tag: any) => tag.name)]);
    };
    const refused = (work: Promise<unknown>) =>
      work.then(
        () => false,
        () => true,
      );

    it("is created with its constraints", async () => {
      await connected(true, async (em, fixture) => {
        await fill(em);
        expect(await namesOf(em, fixture)).toEqual([[7, ["red"]]]);
        expect(await refused(em.query(`INSERT INTO ${CAR_TAG} (car_id, tag_id) VALUES (8, 1)`))).toBe(true);
        // The constraint is on the root's table, and cascades.
        await em.query(`DELETE FROM ${VEHICLE} WHERE id = 7`);
        expect(await em.query(`SELECT * FROM ${CAR_TAG}`)).toHaveLength(0);
      });
    }, 60000);

    it("is created for tables that are there already", async () => {
      await connected(true, async () => undefined, undefined, {
        entities: ({ Tag, Vehicle }) => [Tag, Vehicle],
      });
      await connected(true, async (em, fixture) => {
        await fill(em);
        expect(await namesOf(em, fixture)).toEqual([[7, ["red"]]]);
      });
      // And left alone afterwards.
      await connected(true, async (em, fixture) => {
        expect(await namesOf(em, fixture)).toEqual([[7, ["red"]]]);
      });
    }, 60000);

    it("is created for a decimal key", async () => {
      const key: ColumnOption = { type: "decimal", precision: 12, scale: 0 };
      await connected(
        { mode: true, continueOnError: false },
        async (em, fixture) => {
          await fill(em);
          expect(await namesOf(em, fixture)).toEqual([[7, ["red"]]]);
        },
        key,
      );
    }, 60000);

    if (type === "sqlite") return;

    it("does not stop the boot when a table made by hand cannot take the foreign keys", async () => {
      await connected(true, async (em) => em.query(`INSERT INTO ${VEHICLE} (id, kind, doors) VALUES (7, 'car', 4)`), undefined, {
        entities: ({ Tag, Vehicle }) => [Tag, Vehicle],
      });
      await run(
        `CREATE TABLE ${CAR_TAG} (car_id int NOT NULL, tag_id int NOT NULL)`,
        `INSERT INTO ${CAR_TAG} (car_id, tag_id) VALUES (8, 1)`,
      );
      await connected(true, async (em) => {
        expect(await em.query(`SELECT * FROM ${CAR_TAG}`)).toHaveLength(1);
      });
      await expect(
        connected({ mode: true, continueOnError: false }, async () => undefined),
      ).rejects.toMatchObject({ code: "ORM_SCHEMA_SYNC_FAILED" });
    }, 60000);

    it("follows the type of its keys", async () => {
      await connected(true, (em) => fill(em));
      await connected(
        true,
        async (em, fixture) => {
          await em.query(`INSERT INTO ${VEHICLE} (id, kind, doors) VALUES (5000000000, 'car', 2)`);
          await em.query(`INSERT INTO ${CAR_TAG} (car_id, tag_id) VALUES (5000000000, 1)`);
          expect((await namesOf(em, fixture)).sort()).toEqual([
            [5000000000, ["red"]],
            [7, ["red"]],
          ]);
        },
        { type: "bigint" },
      );
    }, 60000);

    if (type !== "postgres") return;

    it("is in the schema of the root's table", async () => {
      await run(`CREATE SCHEMA ${SCHEMA}`);
      const pinned = { schema: SCHEMA };
      await connected(
        true,
        async (em, fixture) => {
          await fill(em, `${SCHEMA}.`);
          expect(await namesOf(em, fixture)).toEqual([[7, ["red"]]]);
        },
        undefined,
        pinned,
      );
      // Read from there without synchronize as well.
      await connected(
        false,
        async (em, fixture) => expect(await namesOf(em, fixture)).toEqual([[7, ["red"]]]),
        undefined,
        pinned,
      );
    }, 60000);
  });
}
