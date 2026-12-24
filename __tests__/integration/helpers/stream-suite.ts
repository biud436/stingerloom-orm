/**
 * What `stream()` / `streamBatch()` promise on every database: each row of the
 * read, exactly once.
 *
 * A stream reads in LIMIT/OFFSET batches, one statement each. PostgreSQL
 * orders rows with equal sort values differently for a different LIMIT /
 * OFFSET, and moves an updated row to another place of an unordered table, so
 * a stream over an incomplete order skipped rows and repeated others. A
 * builder stream with a joined to-many selection also moved its offset by
 * joined rows while the page counts root entities, and left roots out on
 * every database.
 *
 * Each case compares the stream with the same read done in one statement.
 */

import "reflect-metadata";
import {
  Column,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  qAlias,
  type EntityManager,
  type Relation,
} from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { generateTableName } from "./create-test-entity";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

const AUTHORS = 600;
const BATCH = 50;

/** Declared per suite: a new test connection clears the metadata registry. */
function declareEntities() {
  const tables = {
    author: generateTableName("stream_author"),
    book: generateTableName("stream_book"),
    seat: generateTableName("stream_seat"),
    asset: generateTableName("stream_asset"),
    vehicle: generateTableName("stream_vehicle"),
  };

  @Entity({ name: tables.author })
  class Author {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
    /** Three values only: hundreds of authors tie on it. */
    @Column({ type: "int" }) grp!: number;
    @Column({ type: "int" }) seen!: number;
    @OneToMany(() => Book, { mappedBy: "author" }) books!: Relation<Book>[];
  }

  @Entity({ name: tables.book })
  class Book {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) title!: string;
    @ManyToOne(() => Author, (a: Author) => a.books)
    @RelationColumn({ name: "author_id" })
    author!: Relation<Author>;
  }

  @Entity({ name: tables.seat })
  class Seat {
    @PrimaryColumn({ type: "int" }) hall!: number;
    @PrimaryColumn({ type: "int" }) num!: number;
    @Column({ type: "int" }) price!: number;
  }

  @Entity({ name: tables.asset })
  @Inheritance({ strategy: "TABLE_PER_CLASS" })
  class Asset {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "int" }) grp!: number;
  }

  @Entity({ name: tables.vehicle })
  @DiscriminatorValue("vehicle")
  class Vehicle extends Asset {
    @Column({ type: "int" }) wheels!: number;
  }

  return { tables, Author, Book, Seat, Asset, Vehicle };
}

export function defineStreamSuite(label: string, options: Partial<DatabaseClientOptions>): void {
  describe(`[Integration] ${label}: a stream yields every row once`, () => {
    let model: ReturnType<typeof declareEntities>;
    let conn: TestConnectionResult;
    let em: EntityManager;

    beforeAll(async () => {
      conn = await createTestConnection({ ...options, synchronize: true, logging: false }, () => {
        model = declareEntities();
        const { Author, Book, Seat, Asset, Vehicle } = model;
        return { entities: [Author, Book, Seat, Asset, Vehicle] };
      });
      em = conn.em;
      const { Author, Book, Seat, Asset, Vehicle } = model;
      const range = (n: number) => Array.from({ length: n }, (_, i) => i);
      await em.insertMany(Author, range(AUTHORS).map((i) => ({ name: `a${i}`, grp: (i * 7) % 3, seen: 0 })));
      const authors = await em.find(Author, { orderBy: { id: "ASC" } });
      // Two books each, none for every tenth author.
      await em.insertMany(
        Book,
        authors.flatMap((author, i) =>
          i % 10 === 0 ? [] : [0, 1].map((n) => ({ title: `b${i}-${n}`, author })),
        ) as any,
      );
      await em.insertMany(Seat, range(300).map((i) => ({ hall: i % 5, num: i, price: i % 2 })));
      await em.insertMany(Asset, range(200).map((i) => ({ grp: i % 2 })));
      await em.insertMany(Vehicle, range(200).map((i) => ({ grp: i % 2, wheels: 4 })));
    }, 60000);

    afterAll(async () => {
      if (!conn) return;
      const { tables } = model;
      for (const table of [tables.book, tables.author, tables.seat, tables.vehicle, tables.asset]) {
        await dropTestTable(table).catch(() => undefined);
      }
      await conn.cleanup();
    }, 30000);

    async function collect<R>(stream: AsyncIterable<R>): Promise<R[]> {
      const rows: R[] = [];
      for await (const row of stream) rows.push(row);
      return rows;
    }

    /** One line per row, sorted, so two reads compare as multisets. */
    const lines = (rows: unknown[]) =>
      rows
        .map((row) => {
          const kind = (row as object).constructor === Object ? "" : (row as object).constructor.name;
          return `${kind}${JSON.stringify(row, Object.keys(row as object).sort())}`;
        })
        .sort();

    describe("EntityManager.stream", () => {
      it.each<[string, () => any, () => object]>([
        ["without an order", () => model.Author, () => ({})],
        ["ordered by a repeated value", () => model.Author, () => ({ orderBy: { grp: "ASC" } })],
        ["ordered by a repeated value, descending", () => model.Author, () => ({ orderBy: { grp: "DESC" } })],
        ["selecting without the key", () => model.Author, () => ({ select: ["name", "grp"], orderBy: { grp: "ASC" } })],
        ["distinct on columns without the key", () => model.Author, () => ({ select: ["name", "grp"], distinct: true, orderBy: { grp: "ASC" } })],
        ["grouped", () => model.Author, () => ({ select: ["name"], groupBy: ["name"] })],
        ["over a composite key", () => model.Seat, () => ({ orderBy: { price: "ASC" } })],
        ["over a TABLE_PER_CLASS root whose tables share ids", () => model.Asset, () => ({ orderBy: { grp: "DESC" } })],
        ["inside the caller's window", () => model.Author, () => ({ orderBy: { grp: "ASC", name: "ASC" }, skip: 30, take: 420 })],
      ])("%s", async (_name, entity, option) => {
        const streamed = await collect(em.stream<any>(entity(), option() as any, BATCH));
        const read = await em.find<any>(entity(), option() as any);
        expect(streamed.length).toBeGreaterThan(BATCH);
        expect(lines(streamed)).toEqual(lines(read));
      }, 60000);

      it("keeps the caller's order ahead of the key", async () => {
        const streamed = await collect(em.stream(model.Author, { orderBy: { grp: "DESC" } }, BATCH));
        const sorted = [...streamed].sort((a, b) => b.grp - a.grp || b.id - a.id);
        expect(streamed.map((a) => a.id)).toEqual(sorted.map((a) => a.id));
      }, 60000);

      it("while the loop updates the rows it reads", async () => {
        const ids: number[] = [];
        for await (const batch of em.streamBatch(model.Author, {}, BATCH)) {
          ids.push(...batch.map((a) => a.id));
          await em.updateMany(model.Author, { seen: 1 }, { where: { id: batch.map((a) => a.id) } as any });
        }
        expect(ids).toHaveLength(AUTHORS);
        expect(new Set(ids).size).toBe(AUTHORS);
      }, 60000);
    });

    describe("SelectQueryBuilder.stream", () => {
      const authors = () => em.createQueryBuilder(model.Author, "a").orderBy({ grp: "ASC" });
      /** A builder projecting expressions over the author's columns. */
      const projecting = (columns: (a: any) => any[]): any => {
        const a = qAlias(model.Author, "a");
        return em.createQueryBuilder(a).select(columns(a));
      };

      it.each<[string, () => any]>([
        ["ordered by a repeated value", authors],
        ["selecting without the key", () => authors().select(["name", "grp"])],
        ["with a relation count", () => authors().withCount("books")],
        ["with a window function", () => authors().addSelect("COUNT(*) OVER ()", "total")],
        ["distinct on columns without the key", () => authors().select(["name", "grp"]).setDistinct()],
        ["distinct on aliased columns", () => projecting((a) => [a.name.as("n")]).setDistinct()],
        ["grouped", () => projecting((a) => [a.name.as("name"), a.id.count().as("cnt")]).groupBy(["name"])],
        ["joined to its parent", () => em.createQueryBuilder(model.Book, "b").leftJoinRelationAndSelect("author", "a").orderBy({ title: "ASC" })],
        ["joined to its children, one row per child", () => authors().leftJoinRelation("books", "b").addSelect("b.title", "title")],
        ["selecting its children with it", () => authors().leftJoinRelationAndSelect("books", "b")],
      ])("%s", async (_name, build) => {
        const streamed = await collect(build().stream(BATCH));
        const read = await build().getPartialMany();
        expect(streamed.length).toBeGreaterThan(BATCH);
        expect(lines(streamed)).toEqual(lines(read));
      }, 60000);

      it("limit() counts root entities when children are selected with them", async () => {
        const build = () => authors().orderBy({ id: "ASC" }).leftJoinRelationAndSelect("books", "b").limit(120);
        const streamed: any[] = await collect(build().stream(BATCH));
        expect(new Set(streamed.map((row) => row.a_id)).size).toBe(120);
        expect(lines(streamed)).toEqual(lines(await build().getPartialMany()));
      }, 60000);

      it("orders by the key of a joined entity only when the join can match several rows", async () => {
        const orderOf = async (builder: any): Promise<string> => {
          const query = jest.spyOn(em, "query");
          await collect(builder.limit(1).stream(BATCH));
          const statement = query.mock.calls[0][0] as any;
          query.mockRestore();
          return /ORDER BY (.*?) LIMIT/s.exec(statement.sql ?? statement)![1].replace(/["`]/g, "");
        };
        const books = em.createQueryBuilder(model.Book, "b").leftJoinRelation("author", "a");
        expect(await orderOf(books)).toBe("b.id ASC");
        expect(await orderOf(authors().leftJoinRelation("books", "b"))).toBe("a.grp ASC, a.id ASC, b.id ASC");
      }, 30000);

      it("an aggregate over all rows is still one row", async () => {
        const rows: any[] = await collect(projecting((a) => [a.id.count().as("cnt")]).stream(BATCH));
        expect(rows.map((row) => Number(row.cnt))).toEqual([AUTHORS]);
      }, 30000);
    });
  });
}
