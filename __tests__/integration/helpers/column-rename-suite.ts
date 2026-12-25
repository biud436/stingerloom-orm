/**
 * What a column rename promises on every database: the values stay, whatever
 * the column's type is and whatever else changes with the name.
 *
 * Each case boots version 1 of the entities, stores a row, boots version 2
 * with `synchronize: true` and reads the row back. A rename the diff does not
 * recognize runs as DROP COLUMN + ADD COLUMN, which loses the values.
 */

import "reflect-metadata";
import {
  Column,
  Entity,
  ManyToOne,
  PrimaryGeneratedColumn,
  RelationColumn,
  type EntityManager,
} from "../../../src";
import type { ColumnOption } from "../../../src/decorators/Column";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { createTestConnection, dropTestTable } from "./test-connection";

const PREFIX = `ren${Date.now().toString().slice(-6)}`;

type Property = { name: string; design?: unknown; option: ColumnOption };

/** An entity with an id and the given columns. */
function entityOf(table: string, properties: Property[]): any {
  class Row {
    id!: number;
  }
  Reflect.defineMetadata("design:type", Number, Row.prototype, "id");
  PrimaryGeneratedColumn()(Row.prototype, "id");
  for (const { name, design, option } of properties) {
    Reflect.defineMetadata("design:type", design ?? String, Row.prototype, name);
    Column(option)(Row.prototype, name);
  }
  Entity({ name: table })(Row);
  return Row;
}

const TYPES: Array<[label: string, option: ColumnOption, design: unknown, value: unknown]> = [
  ["int", { type: "int" }, Number, 7],
  ["bigint", { type: "bigint" }, Number, 7],
  ["float", { type: "float" }, Number, 1.5],
  ["double", { type: "double" }, Number, 1.5],
  ["decimal", { type: "decimal" }, Number, 1.5],
  ["sized_decimal", { type: "decimal", precision: 12, scale: 4 }, Number, 1.5],
  ["boolean", { type: "boolean" }, Boolean, true],
  ["varchar", { type: "varchar", length: 20 }, String, "kept"],
  ["char", { type: "char", length: 4 }, String, "kept"],
  ["text", { type: "text" }, String, "kept"],
  ["longtext", { type: "longtext" }, String, "kept"],
  ["datetime", { type: "datetime" }, Date, new Date(1700000000000)],
  ["enum", { type: "enum", enumValues: ["draft", "kept"] }, String, "kept"],
  ["uuid", { type: "uuid" }, String, "3f1b2c4d-0000-4000-8000-000000000001"],
  ["blob", { type: "blob" }, Buffer, Buffer.from("kept")],
  ["json", { type: "json" }, Object, { kept: [1, "a"] }],
];

export function defineColumnRenameSuite(
  label: string,
  /** Read when a connection opens, so a suite can prepare its database first. */
  options: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[Integration] ${label}: a renamed column keeps its values`, () => {
    /** Boots the entities and runs `use` on the connection. */
    async function boot<R>(
      entities: () => any[],
      use: (em: EntityManager, entities: any[]) => Promise<R>,
    ): Promise<R> {
      let classes: any[] = [];
      const conn = await createTestConnection(
        { ...options(), synchronize: true, logging: false },
        () => ({ entities: (classes = entities()) }),
      );
      try {
        return await use(conn.em, classes);
      } finally {
        await conn.cleanup();
      }
    }

    const tables = [
      ...TYPES.map(([type]) => `${PREFIX}_${type}`),
      `${PREFIX}_book`,
      `${PREFIX}_author`,
      `${PREFIX}_changed`,
    ];

    afterAll(async () => {
      await boot(
        () => [],
        async (em) => {
          for (const table of tables) await dropTestTable(table);
          if (options().type === "postgres") {
            for (const column of ["my_value", "myValue"]) {
              await em.query(`DROP TYPE IF EXISTS "${PREFIX}_enum_${column}_enum"`);
            }
          }
        },
      );
    }, 60000);

    it("of any type, when only the case and separators changed", async () => {
      const version = (name: string) => () =>
        TYPES.map(([type, option, design]) =>
          entityOf(`${PREFIX}_${type}`, [{ name, design, option }]),
        );
      await boot(version("my_value"), async (em, entities) => {
        for (const [i, [, , , value]] of TYPES.entries()) {
          await em.save(entities[i], { my_value: value });
        }
      });
      const read = await boot(version("myValue"), async (em, entities) => {
        const values: Record<string, unknown> = {};
        for (const [i, [type]] of TYPES.entries()) {
          values[type] = (await em.find<any>(entities[i])).map((row) => row.myValue);
        }
        return values;
      });

      expect(read).toEqual(Object.fromEntries(TYPES.map(([type, , , value]) => [type, [value]])));
    }, 120000);

    it("of a relation", async () => {
      const version = (joinColumn: string) => () => {
        @Entity({ name: `${PREFIX}_author` })
        class Author {
          @PrimaryGeneratedColumn() id!: number;
          @Column({ type: "varchar", length: 20 }) name!: string;
        }
        @Entity({ name: `${PREFIX}_book` })
        class Book {
          @PrimaryGeneratedColumn() id!: number;
          @ManyToOne(() => Author, (author: any) => author.id)
          @RelationColumn({ name: joinColumn })
          author!: Author;
        }
        return [Author, Book];
      };
      await boot(version("author_id"), async (em, [Author, Book]) => {
        const author = await em.save(Author, { name: "kept" });
        await em.save(Book, { author });
      });
      const books = await boot(version("authorId"), (em, [, Book]) =>
        em.find<any>(Book, { relations: ["author"] }),
      );

      expect(books.map((book) => book.author?.name)).toEqual(["kept"]);
    }, 60000);

    // SQLite cannot alter a column in place: synchronize warns and leaves the
    // length and the nullability as they were.
    const alters = label !== "SQLite";
    (alters ? it : it.skip)("and takes its other changes in the same boot", async () => {
      const table = `${PREFIX}_changed`;
      await boot(
        () => [entityOf(table, [{ name: "a", option: { type: "varchar", length: 5 } }])],
        (em, [Row]) => em.save(Row, { a: "kept" }),
      );
      const rows = await boot(
        () => [
          entityOf(table, [
            { name: "b", option: { type: "varchar", length: 40, nullable: true, renamedFrom: "a" } },
          ]),
        ],
        async (em, [Row]) => {
          await em.save(Row, { b: "longer than five characters" });
          await em.save(Row, { b: null });
          return em.find<any>(Row, { orderBy: { id: "ASC" } });
        },
      );

      expect(rows.map((row) => row.b)).toEqual(["kept", "longer than five characters", null]);
    }, 60000);
  });
}
