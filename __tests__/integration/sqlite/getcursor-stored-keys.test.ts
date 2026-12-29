/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite In-Memory: `getCursor()` makes its cursor of what the database
 * stores, not of the entity it returns.
 *
 * It read the sort value off the entity, so a date became ISO text with a
 * time SQLite had not stored, a `transformer` column was compared with the
 * transformed value, and a key that `select()` left out was missing: pages
 * skipped rows or repeated the first page forever.
 */
import "reflect-metadata";
import {
  Column,
  DiscriminatorColumn,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToOne,
  OneToMany,
  PrimaryColumn,
  qAlias,
  rawPipelinePlugin,
} from "../../../src";
import { EntityManager } from "../../../src/core/EntityManager";

const reversed = (value: unknown) => String(value).split("").reverse().join("");

@Entity({ name: "gsk_writer" })
class Writer {
  @PrimaryColumn({ type: "int" }) id!: number;
  @Column({ type: "date", nullable: true }) born!: any;
  @OneToMany(() => Book, { mappedBy: "writer" }) books!: Book[];
}

@Entity({ name: "gsk_book" })
class Book {
  @PrimaryColumn({ type: "int" }) id!: number;
  @Column({ type: "date", nullable: true }) day!: any;
  @Column({
    type: "varchar",
    length: 10,
    nullable: true,
    transformer: { to: reversed, from: reversed },
  })
  code!: string;
  @ManyToOne(() => Writer, (w) => w.books, { joinColumn: "writer_id" }) writer!: Writer;
}

@Entity({ name: "gsk_vehicle" })
@Inheritance({ strategy: "TABLE_PER_CLASS" })
@DiscriminatorColumn({ name: "kind", type: "varchar", length: 10 })
class Vehicle {
  @PrimaryColumn({ type: "int" }) id!: number;
  @Column({ type: "int" }) wheels!: number;
}

@Entity({ name: "gsk_car" })
@DiscriminatorValue("car")
class Car extends Vehicle {}

@Entity({ name: "gsk_van" })
@DiscriminatorValue("van")
class Van extends Vehicle {}

const BOOKS = [1, 2, 3, 4, 5, 6, 7];

describe("[Integration] SQLite: getCursor() keys", () => {
  let em: any;

  beforeAll(async () => {
    em = new EntityManager();
    await em.register(
      {
        type: "sqlite",
        database: ":memory:",
        entities: [Writer, Book, Vehicle, Car, Van],
        synchronize: true,
        logging: false,
        plugins: [rawPipelinePlugin()],
        cache: true,
      } as any,
      `gsk_${Math.random().toString(36).slice(2, 10)}`,
    );
    for (const id of [1, 2, 3]) await em.save(Writer, { id, born: `199${id}-05-01` });
    for (const id of BOOKS) {
      await em.save(Book, {
        id,
        day: `2026-01-0${Math.ceil(id / 2)}`,
        code: `${8 - id}a`,
        writer: { id: 1 + (id % 3) },
      });
    }
    for (const id of [1, 2, 3]) {
      await em.save(Car, { id, wheels: 4 });
      await em.save(Van, { id, wheels: 4 });
    }
  });

  afterAll(async () => {
    await em.propagateShutdown({ closeConnections: true });
  });

  async function walk<R>(
    builder: () => any,
    option: Record<string, unknown>,
    keyOf: (row: any) => R,
  ): Promise<R[]> {
    const seen: R[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 12; guard++) {
      const page = await builder().getCursor({ take: 2, ...option, cursor });
      seen.push(...page.data.map(keyOf));
      if (!page.nextCursor) return seen;
      cursor = page.nextCursor;
    }
    throw new Error("the pages did not end");
  }

  const books = () => em.createQueryBuilder(Book, "b");
  const id = (row: any) => row.id;

  it("pages by a date column in both directions", async () => {
    expect(await walk(books, { orderBy: "day" }, id)).toEqual(BOOKS);
    expect(await walk(books, { orderBy: "day", direction: "DESC" }, id)).toEqual([...BOOKS].reverse());
  });

  it("pages by a column with a transformer, in the order it is stored", async () => {
    // Stored as "a7" ... "a1" for the books 1 ... 7.
    expect(await walk(books, { orderBy: "code" }, id)).toEqual([...BOOKS].reverse());
    expect(await walk(books, { orderBy: "code", direction: "DESC" }, id)).toEqual(BOOKS);
  });

  it("pages by a column select() leaves out, and does not return it", async () => {
    const selected = () => em.createQueryBuilder(Writer, "w").select(["id"]);

    expect(await walk(selected, { orderBy: "born", direction: "DESC" }, (row) => ({ ...row }))).toEqual([
      { id: 3 }, { id: 2 }, { id: 1 },
    ]);

    const b = qAlias(Book, "b");
    const aliased = () => books().select([b.id.as("number")]);
    expect(await walk(aliased, { orderBy: "day" }, (row) => row.number)).toEqual(BOOKS);
  });

  it("pages with the same rows from the query result cache", async () => {
    const cached = () => books().cache(true);
    const query = jest.spyOn(em, "query");

    expect(await walk(cached, { orderBy: "day" }, id)).toEqual(BOOKS);
    const statements = query.mock.calls.length;
    expect(await walk(cached, { orderBy: "day" }, id)).toEqual(BOOKS);

    expect(statements).toBe(4);
    expect(query).toHaveBeenCalledTimes(statements);
    query.mockRestore();
  });

  it("counts root entities when a to-many join multiplies the rows", async () => {
    const writers = () => em.createQueryBuilder(Writer, "w").leftJoinRelationAndSelect("books", "b");
    const shape = (row: any) => [row.id, row.books.map(id).sort()];

    expect(await walk(writers, { orderBy: "born", direction: "DESC" }, shape)).toEqual([
      [3, [2, 5]],
      [2, [1, 4, 7]],
      [1, [3, 6]],
    ]);
  });

  it("tells rows of a TABLE_PER_CLASS root with the same key apart", async () => {
    const rows = await walk(
      () => em.createQueryBuilder(Vehicle, "v"),
      { orderBy: "wheels", take: 1 },
      (row) => `${row.constructor.name}${row.id}`,
    );

    expect(rows).toEqual(["Car1", "Van1", "Car2", "Van2", "Car3", "Van3"]);
  });

  it("fires afterLoad for the rows of the page only", async () => {
    const loaded: number[] = [];
    const subscriber = { listenTo: () => Book, afterLoad: (row: any) => void loaded.push(row.id) };
    em.addSubscriber(subscriber);
    try {
      await books().getCursor({ take: 2, orderBy: "day" });
    } finally {
      em.removeSubscriber(subscriber);
    }

    expect(loaded).toEqual([1, 2]);
  });
});

describe("[Integration] SQLite: em.pipe() batches belong to the caller", () => {
  it.each([true, false])("goes on after the caller empties a batch (keyset: %s)", async (keyset) => {
    const em: any = new EntityManager();
    await em.register(
      {
        type: "sqlite",
        database: ":memory:",
        entities: [Vehicle, Car, Van],
        synchronize: true,
        logging: false,
        plugins: [rawPipelinePlugin()],
      } as any,
      `gsp_${Math.random().toString(36).slice(2, 10)}`,
    );
    try {
      for (const id of [1, 2, 3, 4, 5]) await em.save(Car, { id, wheels: 4 });
      const seen: number[] = [];
      for await (const batch of em.pipe(Car, { orderBy: { id: "ASC" }, batchSize: 2, keyset }).raw()) {
        while (batch.length > 0) seen.push(batch.shift().id);
      }

      expect(seen).toEqual([1, 2, 3, 4, 5]);
    } finally {
      await em.propagateShutdown({ closeConnections: true });
    }
  });
});
