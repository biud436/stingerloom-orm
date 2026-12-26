/**
 * What `stream()` / `streamBatch()`, the raw pipeline and the pages of
 * `findWithPage()`, `find({ skip, take })` and `paginate()` promise on every
 * database: each row of the read, exactly once.
 *
 * A stream reads in LIMIT/OFFSET batches, one statement each. PostgreSQL
 * orders rows with equal sort values differently for a different LIMIT /
 * OFFSET, and moves an updated row to another place of an unordered table, so
 * a stream over an incomplete order skipped rows and repeated others. A
 * builder stream with a joined to-many selection also moved its offset by
 * joined rows while the page counts root entities, and left roots out on
 * every database.
 *
 * Pages are such statements too, and lost rows the same way.
 *
 * Each case compares the stream or the pages with the same read done in one
 * statement.
 */

import "reflect-metadata";
import {
  Column,
  DiscriminatorValue,
  Entity,
  Inheritance,
  LockMode,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  qAlias,
  type EntityManager,
  type Relation,
} from "../../../src";
import { rawPipelinePlugin } from "../../../src/core/plugin/raw-pipeline";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import sql from "../../../src/utils/sqlTag";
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
    animal: generateTableName("stream_animal"),
    dog: generateTableName("stream_dog"),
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

  @Entity({ name: tables.animal })
  @Inheritance({ strategy: "JOINED" })
  class Animal {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "int" }) grp!: number;
  }

  @Entity({ name: tables.dog })
  @DiscriminatorValue("dog")
  class Dog extends Animal {
    @Column({ type: "int" }) paws!: number;
  }

  return { tables, Author, Book, Seat, Asset, Vehicle, Animal, Dog };
}

export function defineStreamSuite(label: string, options: Partial<DatabaseClientOptions>): void {
  describe(`[Integration] ${label}: a stream yields every row once`, () => {
    let model: ReturnType<typeof declareEntities>;
    let conn: TestConnectionResult;
    let em: EntityManager;

    beforeAll(async () => {
      conn = await createTestConnection({ ...options, synchronize: true, logging: false }, () => {
        model = declareEntities();
        const { Author, Book, Seat, Asset, Vehicle, Animal, Dog } = model;
        return { entities: [Author, Book, Seat, Asset, Vehicle, Animal, Dog] };
      });
      em = conn.em;
      em.extend(rawPipelinePlugin());
      const { Author, Book, Seat, Asset, Vehicle, Dog } = model;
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
      await em.saveMany(Dog, range(200).map((i) => ({ grp: i % 2, paws: i % 3 })));
    }, 60000);

    afterAll(async () => {
      if (!conn) return;
      const { tables } = model;
      for (const table of [tables.book, tables.author, tables.seat, tables.vehicle, tables.asset, tables.dog, tables.animal]) {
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

    describe("pages", () => {
      const SIZE = 20;

      /** The rows of every page, from the first to the last that has any. */
      async function pages(read: (page: number) => Promise<any[]>): Promise<any[]> {
        const rows: any[] = [];
        for (let page = 1; ; page++) {
          const found = await read(page);
          rows.push(...found);
          if (found.length < SIZE) return rows;
        }
      }
      const sortedIds = (rows: Array<{ id: number }>) => rows.map((row) => row.id).sort((a, b) => a - b);
      const byGroup = { orderBy: { grp: "ASC" } };
      const windowOf = (page: number) => ({ skip: (page - 1) * SIZE, take: SIZE });

      it.each<[string, () => any, () => object]>([
        ["ordered by a repeated value", () => model.Author, () => byGroup],
        ["ordered by a repeated value, descending", () => model.Author, () => ({ orderBy: { grp: "DESC" } })],
        ["selecting without the key", () => model.Author, () => ({ select: ["name", "grp"], ...byGroup })],
        ["over a composite key", () => model.Seat, () => ({ orderBy: { price: "ASC" } })],
        ["over a TABLE_PER_CLASS root whose tables share ids", () => model.Asset, () => byGroup],
        ["over a JOINED root", () => model.Animal, () => byGroup],
        ["over a JOINED subclass", () => model.Dog, () => byGroup],
        ["joined to its parent", () => model.Book, () => ({ relations: ["author"], orderBy: { title: "ASC" } })],
      ])("findWithPage() %s", async (_name, entity, option) => {
        const paged = await pages(async (page) =>
          (await em.findWithPage<any>(entity(), { ...option(), page, pageSize: SIZE } as any)).data,
        );
        expect(lines(paged)).toEqual(lines(await em.find<any>(entity(), option() as any)));
      }, 60000);

      it.each<[string, () => any, () => object]>([
        ["distinct on columns without the key", () => model.Author, () => ({ select: ["name", "grp"], distinct: true, ...byGroup })],
        ["distinct over a JOINED subclass", () => model.Dog, () => ({ select: ["grp"], distinct: true, ...byGroup })],
        ["distinct over a TABLE_PER_CLASS root", () => model.Asset, () => ({ select: ["grp"], distinct: true, ...byGroup })],
        ["grouped", () => model.Author, () => ({ select: ["grp", "name"], groupBy: ["grp", "name"], ...byGroup })],
        ["distinct on some of its group keys", () => model.Author, () => ({ select: ["name"], distinct: true, groupBy: ["name", "grp"] })],
      ])("find() %s", async (_name, entity, option) => {
        const paged = await pages((page) => em.find<any>(entity(), { ...option(), ...windowOf(page) } as any));
        const read = await em.find<any>(entity(), option() as any);
        expect(read.length).toBeGreaterThan(SIZE);
        expect(lines(paged)).toEqual(lines(read));
      }, 60000);

      it.each<[string, (page: number) => Promise<any[]>]>([
        ["find() with skip and take", (page) => em.find(model.Author, { ...byGroup, ...windowOf(page) } as any)],
        // The first page of a caller that only sets `skip` when there is one.
        ["find() with take alone on the first page", (page) =>
          em.find(model.Author, { ...byGroup, ...windowOf(page), ...(page === 1 ? { skip: undefined } : {}) } as any)],
        ["find() with a limit tuple", (page) =>
          em.find(model.Author, { ...byGroup, limit: [(page - 1) * SIZE, SIZE] } as any)],
        ["findAndCount()", async (page) => (await em.findAndCount(model.Author, { ...byGroup, ...windowOf(page) } as any))[0]],
        ["paginate()", async (page) =>
          (await em.createQueryBuilder(model.Author, "a").orderBy({ grp: "ASC" }).paginate({ page, pageSize: SIZE })).data],
        ["paginatePartial()", async (page) =>
          (await em.createQueryBuilder(model.Author, "a").orderBy({ grp: "ASC" }).paginatePartial({ page, pageSize: SIZE })).data],
      ])("%s", async (_name, read) => {
        expect(sortedIds(await pages(read))).toEqual(sortedIds(await em.find(model.Author)));
      }, 60000);

      it.each<[string, () => any]>([
        ["joined to its parent by hand", () =>
          em.createQueryBuilder(model.Book, "b").leftJoin(model.Author, "a", (j) => j.on("b.author_id", "=", "a.id")).orderBy({ title: "ASC" })],
        ["joined to its children by hand, one row per child", () =>
          em.createQueryBuilder(model.Author, "a").leftJoin(model.Book, "b", (j) => j.on("b.author_id", "=", "a.id")).addSelect("b.title", "title").orderBy({ grp: "ASC" })],
        ["joined to a table by name, ordered by its key too", () =>
          em.createQueryBuilder(model.Author, "a").leftJoin(model.tables.book, "link", sql`link.author_id = a.id`)
            .addSelect("link.title", "title").orderBy({ grp: "ASC" }).addOrderBy("link.id", "ASC")],
        ["joined to its children through a table joined by name", () =>
          em.createQueryBuilder(model.Author, "a").innerJoin(model.tables.book, "link", sql`link.author_id = a.id`)
            .innerJoin(model.Book, "b", (j) => j.on("link.id", "=", "b.id")).addSelect("b.title", "title").orderBy({ grp: "ASC" })],
        ["distinct on an alias without quotes", () =>
          em.createQueryBuilder(model.Author, "a").selectRaw(["UPPER(name) AS upper_name"]).setDistinct()],
        ["distinct on a Korean alias without quotes", () =>
          em.createQueryBuilder(model.Author, "a").selectRaw(["UPPER(name) AS 이름"]).setDistinct()],
        ["distinct on some of its group keys", () =>
          em.createQueryBuilder(model.Author, "a").select(["name"]).setDistinct().groupBy(["name", "grp"])],
        ["with a scalar subquery inside an expression", () =>
          em.createQueryBuilder(model.Author, "a").orderBy({ grp: "ASC" }).addSelect("COALESCE((SELECT COUNT(*) FROM " + em.wrap(model.tables.book) + "), 0)", "n")],
      ])("paginatePartial() %s", async (_name, build) => {
        const paged = await pages(async (page) => (await build().paginatePartial({ page, pageSize: SIZE })).data);
        const read = await build().getPartialMany();
        expect(read.length).toBeGreaterThan(SIZE);
        expect(lines(paged)).toEqual(lines(read));
      }, 60000);

      it("paginate() with the children selected, counting root entities", async () => {
        const build = () => em.createQueryBuilder(model.Author, "a").orderBy({ grp: "ASC" }).leftJoinRelationAndSelect("books", "b");
        const paged = await pages(async (page) => (await build().paginate({ page, pageSize: SIZE })).data);
        expect(sortedIds(paged)).toEqual(sortedIds(await em.find(model.Author)));
        expect(paged.flatMap((a) => a.books ?? [])).toHaveLength(await em.count(model.Book));
      }, 60000);

      it("completes the order of a page only", () => {
        const orderOf = (text: string) => (/ORDER BY (.*?)(?: LIMIT| FOR |$)/s.exec(text)?.[1] ?? "").replace(/["`]/g, "").trim();
        const find = (entity: any, option: object): string =>
          orderOf((em as any).readExecutor.buildFindStatement(entity, option).sql);
        expect(find(model.Author, { orderBy: { grp: "DESC" }, skip: 20, take: 20 })).toBe("grp DESC, id DESC");
        expect(find(model.Author, { take: 20 })).toBe("id ASC");
        expect(find(model.Author, { ...byGroup, limit: [0, 20] })).toBe("grp ASC, id ASC");
        expect(find(model.Seat, { orderBy: { num: "ASC" }, skip: 20 })).toBe("num ASC, hall ASC");
        expect(find(model.Author, { ...byGroup, limit: 20 })).toBe("grp ASC");
        expect(find(model.Author, byGroup)).toBe("grp ASC");

        const builder = em.createQueryBuilder(model.Author, "a").orderBy({ grp: "ASC" });
        expect(orderOf(builder.limit(20).offset(20).getSql().text)).toBe("a.grp ASC");
        expect(orderOf((builder as any).pageOf(2, 20).getSql().text)).toBe("a.grp ASC, a.id ASC");
        // A key that matches one row at most stays out: MariaDB would sort the whole join.
        const orderOfJoin = (on: (join: any) => any): string =>
          orderOf((em.createQueryBuilder(model.Book, "b").leftJoin(model.Author, "a", on) as any).pageOf(1, 20).getSql().text);
        expect(orderOfJoin((j) => j.on("b.author_id", "=", "a.id"))).toBe("b.id ASC");
        expect(orderOfJoin((j) => j.on("a.id", "=", "b.author_id").onNotNull("a.name"))).toBe("b.id ASC");
        expect(orderOfJoin((j) => j.on("b.author_id", ">=", "a.id"))).toBe("b.id ASC, a.id ASC");
        expect(orderOfJoin((j) => j.on("a.grp", "=", "b.id"))).toBe("b.id ASC, a.id ASC");
        expect(orderOfJoin((j) => j.onVal("a.id", "=", 1))).toBe("b.id ASC");
        expect(orderOfJoin((j) => j.onVal("a.id", "=", sql`ANY(${"{1,2}"})`))).toBe("b.id ASC, a.id ASC");
        // Through a table joined by name, whose rows only the joined key tells apart.
        const through = em
          .createQueryBuilder(model.Author, "a")
          .innerJoin(model.tables.book, "link", sql`link.author_id = a.id`)
          .innerJoin(model.Book, "b", (j) => j.on("link.id", "=", "b.id"));
        expect(orderOf((through as any).pageOf(1, 20).getSql().text)).toBe("a.id ASC, b.id ASC");
        if (options.type === "sqlite") return;
        const lock = LockMode.PESSIMISTIC_WRITE;
        expect(find(model.Author, { ...byGroup, take: 20, lock })).toBe("grp ASC");
        expect(orderOf((builder.forUpdate() as any).pageOf(2, 20).getSql().text)).toBe("a.grp ASC");
      });

      it("without an order, while the rows of each page are updated", async () => {
        const paged = await pages(async (page) => {
          const rows = await em.find(model.Author, windowOf(page));
          await em.updateMany(model.Author, { seen: 2 }, { where: { id: rows.map((a) => a.id) } as any });
          return rows;
        });
        expect(new Set(paged.map((a) => a.id)).size).toBe(AUTHORS);
      }, 60000);
    });

    describe("the raw pipeline in LIMIT/OFFSET batches", () => {
      const pipe = (entity: any, option: object) => (em as any).pipe(entity, { ...option, batchSize: BATCH });

      it.each<[string, () => any, () => object]>([
        ["ordered by a repeated value", () => model.Author, () => ({ orderBy: { grp: "ASC" } })],
        ["selecting without the key", () => model.Author, () => ({ select: ["name", "grp"], orderBy: { grp: "DESC" } })],
        ["over a composite key", () => model.Seat, () => ({ orderBy: { price: "ASC" } })],
        ["over a TABLE_PER_CLASS root whose tables share ids", () => model.Asset, () => ({ orderBy: { grp: "ASC" } })],
        ["over a JOINED subclass", () => model.Dog, () => ({ orderBy: { grp: "ASC" } })],
      ])("%s", async (_name, entity, option) => {
        const piped = (await collect(pipe(entity(), option()).raw() as AsyncIterable<any[]>)).flat();
        const read = await (em as any).pipe(entity(), { ...option(), batchSize: 5000 }).collect();
        expect(piped.length).toBeGreaterThan(BATCH);
        expect(lines(piped)).toEqual(lines(read));
      }, 60000);

      it("without an order, while the loop updates the rows it reads", async () => {
        const ids: number[] = [];
        for await (const batch of pipe(model.Author, {}).raw()) {
          ids.push(...batch.map((a: any) => a.id));
          await em.updateMany(model.Author, { seen: 3 }, { where: { id: batch.map((a: any) => a.id) } as any });
        }
        expect(new Set(ids).size).toBe(AUTHORS);
      }, 60000);
    });
  });
}
