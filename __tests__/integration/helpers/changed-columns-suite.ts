/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The UPDATE of a write buffer sets the columns that changed. It set every
 * column of the entity, so what another connection, a bulk statement or a
 * nested buffer had written to the others since was put back.
 *
 * The other half of that is seeing every change: values such as a `Set`, a
 * `Map` or an object with `#private` fields counted as unchanged.
 */
import "reflect-metadata";
import {
  BeforeUpdate,
  Column,
  ComputedColumn,
  DiscriminatorColumn,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToOne,
  NotNull,
  OneToMany,
  PrimaryGeneratedColumn,
  RelationColumn,
  UpdateTimestamp,
  Version,
} from "../../../src";
import type { DatabaseClientOptions } from "../../../src/core/DatabaseClientOptions";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./test-connection";

// Dependents first, so the tables can be dropped in this order.
const TABLES = ["chc_item", "chc_team", "chc_car", "chc_vehicle", "chc_values"];

/** Object.keys() does not list the amount, only the currency. */
class Price {
  #amount: number;
  constructor(
    readonly currency: string,
    amount: number,
  ) {
    this.#amount = amount;
  }
  get amount(): number {
    return this.#amount;
  }
}

/** Object.keys() lists nothing at all. */
class Money {
  #cents: number;
  constructor(cents: number) {
    this.#cents = cents;
  }
  get cents(): number {
    return this.#cents;
  }
}

/** A date object that changes in place and holds a function, as moment does. */
class MutableDate {
  readonly locale = { format: () => "" };
  constructor(readonly at: Date) {}
  add(ms: number): void {
    this.at.setTime(this.at.getTime() + ms);
  }
}

const converted = <T>(to: (value: T) => string, from: (stored: string) => T) => ({
  type: "text" as const,
  nullable: true,
  transformer: {
    to: (value: any) => (value == null ? value : to(value)),
    from: (stored: any) => (stored == null ? stored : from(stored)),
  },
});

function defineEntities() {
  @Entity({ name: "chc_team" })
  class Team {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
    @Column({ type: "varchar", length: 40, nullable: true }) city!: string | null;
    @OneToMany(() => Item, { mappedBy: "team", cascade: true }) items!: any[];
  }

  @Entity({ name: "chc_item" })
  class Item {
    @PrimaryGeneratedColumn() id!: number;
    @NotNull() @Column({ type: "varchar", length: 40 }) title!: string;
    @Column({ type: "int", default: 0 }) price!: number;
    @Column({ type: "int", default: 0 }) quantity!: number;
    @Column({ type: "int", default: 0 }) hooked!: number;
    @ComputedColumn({ expression: "price * quantity", stored: true, type: "int" }) total!: number;
    @UpdateTimestamp() updatedAt!: Date;
    @ManyToOne(() => Team, (team) => team.items)
    @RelationColumn({ name: "team_id", type: "int", nullable: true })
    team!: any;

    @BeforeUpdate() hook(): void {
      this.hooked = this.price + this.quantity;
    }
  }

  @Entity({ name: "chc_vehicle" })
  @Inheritance({ strategy: "JOINED" })
  @DiscriminatorColumn({ name: "kind", type: "varchar", length: 20 })
  class Vehicle {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "varchar", length: 40 }) name!: string;
    @Column({ type: "varchar", length: 40, nullable: true }) owner!: string | null;
    @Version() version!: number;
  }

  @Entity({ name: "chc_car" })
  @DiscriminatorValue("car")
  class Car extends Vehicle {
    @Column({ type: "int" }) doors!: number;
    @Column({ type: "int" }) seats!: number;
  }

  @Entity({ name: "chc_values" })
  class Values {
    @PrimaryGeneratedColumn() id!: number;
    @Column(converted<Set<string>>((set) => [...set].join(","), (text) => new Set(text.split(",")))) tags!: Set<string>;
    @Column(
      converted<Map<string, number>>((map) => JSON.stringify([...map]), (text) => new Map(JSON.parse(text))),
    )
    counts!: Map<string, number>;
    @Column(converted<Money>((money) => String(money.cents), (text) => new Money(Number(text)))) price!: Money;
    @Column(
      converted<Price>(
        (price) => `${price.currency} ${price.amount}`,
        (text) => new Price(text.split(" ")[0], Number(text.split(" ")[1])),
      ),
    )
    listPrice!: Price;
    @Column(converted<URL>((url) => url.href, (text) => new URL(text))) link!: URL;
    @Column(converted<MutableDate>((date) => date.at.toISOString(), (text) => new MutableDate(new Date(text))))
    due!: MutableDate;
    @Column({ type: "json", nullable: true }) meta!: any;
    @Version() version!: number;
  }

  return { Team, Item, Vehicle, Car, Values };
}

export function defineChangedColumnsSuite(
  label: string,
  connection: () => Partial<DatabaseClientOptions>,
): void {
  describe(`[${label}] the columns a write buffer writes`, () => {
    let conn: TestConnectionResult;
    let em: any;
    let E: ReturnType<typeof defineEntities>;

    beforeAll(async () => {
      const first = await createTestConnection({ ...connection(), synchronize: false, logging: false }, () => ({
        entities: [],
      }));
      for (const table of TABLES) await dropTestTable(table);
      await first.cleanup();
      conn = await createTestConnection({ ...connection(), synchronize: true, logging: false }, () => {
        E = defineEntities();
        return { entities: Object.values(E) };
      });
      em = conn.em;
      em.extend(bufferPlugin());
    }, 60000);

    afterAll(async () => {
      for (const table of TABLES) await dropTestTable(table);
      await conn.cleanup();
    }, 60000);

    describe.each([
      ["one UPDATE per row", {}],
      ["batchUpdate", { batchUpdate: true }],
    ])("%s", (_name, options) => {
      const saveItems = async (...rows: object[]): Promise<number[]> => {
        const ids: number[] = [];
        for (const row of rows) ids.push((await em.save(E.Item, row)).id);
        return ids;
      };
      const itemsOf = (ids: number[], source: any = em): Promise<any[]> =>
        source.find(E.Item, { where: { id: ids }, orderBy: { id: "ASC" } });

      it("leaves the columns alone that another connection changed", async () => {
        const ids = await saveItems({ title: "a", price: 1, quantity: 1 }, { title: "b", price: 1, quantity: 1 });
        const buffer = em.buffer(options);
        const items = await itemsOf(ids, buffer);
        await em.update(E.Item, { id: ids[0] }, { title: "renamed" });
        items[0].price = 5;
        items[1].quantity = 7;
        expect((await buffer.flush()).updates).toBe(2);

        expect(await itemsOf(ids)).toMatchObject([
          { title: "renamed", price: 5, quantity: 1 },
          { title: "b", price: 1, quantity: 7 },
        ]);
        expect(items[0].title).toBe("renamed");
      });

      it("writes what a beforeUpdate hook changes, and shows it the whole entity", async () => {
        const ids = await saveItems({ title: "a", price: 2, quantity: 3 }, { title: "b", price: 4, quantity: 5 });
        const buffer = em.buffer(options);
        const items = await itemsOf(ids, buffer);
        items[0].price = 10;
        items[1].title = "c";
        await buffer.flush();

        expect((await itemsOf(ids)).map((item) => item.hooked)).toEqual([13, 9]);
        expect(items.map((item: any) => item.hooked)).toEqual([13, 9]);
      });

      it("takes the timestamp and the computed columns of the row", async () => {
        const buffer = em.buffer(options);
        const item = Object.assign(new E.Item(), { title: "a", price: 2, quantity: 3 });
        buffer.persist(item);
        for (const quantity of [3, 4, 5]) {
          item.quantity = quantity;
          await buffer.flush();
          const [row] = await itemsOf([item.id]);
          expect(item.total).toBe(2 * quantity);
          expect(item.updatedAt).toEqual(row.updatedAt);
        }
        await em.update(E.Item, { id: item.id }, { price: 3 });
        await buffer.refresh(item);
        expect(item.total).toBe(15);

        const reference = em.buffer(options).getReference(E.Item, item.id);
        expect(reference.total).toBeUndefined();
        const other = em.buffer(options);
        const stub = other.getReference(E.Item, item.id);
        await other.findOne(E.Item, { where: { id: item.id } });
        expect(stub.total).toBe(15);
      });

      it("puts a computed column back when the flush fails", async () => {
        const ids = await saveItems({ title: "a", price: 2, quantity: 3 });
        const buffer = em.buffer(options);
        const [item] = await itemsOf(ids, buffer);
        buffer.onFlushEvent("postUpdate", () => {
          throw new Error("listener");
        });
        item.price = 9;
        await expect(buffer.flush()).rejects.toThrow("listener");
        expect([item.price, item.total]).toEqual([9, 6]);
      });

      it("leaves a child alone that a cascade reaches, but for its changes", async () => {
        const team = await em.save(E.Team, { name: "t", city: "seoul", items: [{ title: "a", price: 1, quantity: 1 }] });
        const buffer = em.buffer(options);
        const held = await buffer.findOne(E.Team, { where: { id: team.id }, relations: ["items"] });
        await em.update(E.Team, { id: team.id }, { city: "busan" });
        await em.update(E.Item, { id: held.items[0].id }, { title: "renamed" });
        held.name = "u";
        held.items[0].quantity = 2;
        await buffer.flush();

        expect(await em.findOne(E.Team, { where: { id: team.id }, relations: ["items"] })).toMatchObject({
          name: "u",
          city: "busan",
          items: [{ title: "renamed", quantity: 2 }],
        });
      });

      it("writes the key alone when a relation moves, to a stored row or to a new one", async () => {
        const [first, second] = [await em.save(E.Team, { name: "1" }), await em.save(E.Team, { name: "2" })];
        const { id } = await em.save(E.Item, { title: "a", price: 1, quantity: 1, team: first });
        const read = () => em.findOne(E.Item, { where: { id }, relations: ["team"] });
        const buffer = em.buffer(options);
        const item = await buffer.findOne(E.Item, { where: { id } });

        await em.update(E.Item, { id }, { title: "b" });
        item.team = await buffer.findOne(E.Team, { where: { id: second.id } });
        await buffer.flush();
        expect(await read()).toMatchObject({ title: "b", team: { name: "2" } });

        await em.update(E.Item, { id }, { title: "c" });
        item.team = Object.assign(new E.Team(), { name: "3" });
        buffer.persist(item.team);
        await buffer.flush();
        expect(await read()).toMatchObject({ title: "c", team: { name: "3" } });
      });

      it("writes the changed columns of each table of a JOINED entity", async () => {
        const cars = [
          await em.save(E.Car, { name: "a", owner: "kim", doors: 2, seats: 4 }),
          await em.save(E.Car, { name: "b", owner: "kim", doors: 2, seats: 4 }),
        ];
        const query = { where: { id: cars.map((car) => car.id) }, orderBy: { id: "ASC" } };
        const buffer = em.buffer(options);
        const held = await buffer.find(E.Vehicle, query);
        // Not through a write of the entity, which would change its version.
        await em.query("UPDATE chc_vehicle SET owner = 'lee'");
        await em.query("UPDATE chc_car SET seats = 5");
        held[0].doors = 3;
        held[1].name = "c";
        await buffer.flush();

        expect(await em.find(E.Car, query)).toMatchObject([
          { name: "a", owner: "lee", doors: 3, seats: 5, version: 2 },
          { name: "c", owner: "lee", doors: 2, seats: 5, version: 2 },
        ]);
      });
    });

    it("keeps what a nested buffer wrote to the same row", async () => {
      const team = await em.save(E.Team, { name: "t", city: "seoul" });
      await em.transaction(async () => {
        const outer = em.buffer();
        const held = await outer.findOne(E.Team, { where: { id: team.id } });
        const nested = outer.beginNested();
        (await nested.findOne(E.Team, { where: { id: team.id } })).city = "busan";
        await nested.flush();
        held.name = "u";
        await outer.flush();
      });
      expect(await em.findOne(E.Team, { where: { id: team.id } })).toMatchObject({ name: "u", city: "busan" });
    });

    describe("values that are objects", () => {
      const stored = {
        tags: () => new Set(["a", "b"]),
        counts: () => new Map([["k", 1]]),
        price: () => new Money(100),
        listPrice: () => new Price("KRW", 1000),
        link: () => new URL("https://example.com/1"),
        due: () => new MutableDate(new Date("2026-01-01T00:00:00.000Z")),
        meta: () => ({ a: 1 }),
      };
      const readable = (row: any) => ({
        tags: [...row.tags],
        counts: [...row.counts],
        price: row.price.cents,
        listPrice: [row.listPrice.currency, row.listPrice.amount],
        link: row.link.href,
        due: row.due.at.toISOString(),
        meta: row.meta,
      });
      const save = (): Promise<any> =>
        em.save(E.Values, Object.fromEntries(Object.entries(stored).map(([name, make]) => [name, make()])));

      const changes: Array<[string, (row: any) => void, object]> = [
        ["a Set changed in place", (row) => row.tags.add("c"), { tags: ["a", "b", "c"] }],
        ["a Set replaced", (row) => (row.tags = new Set(["z"])), { tags: ["z"] }],
        ["a Map changed in place", (row) => row.counts.set("k", 2), { counts: [["k", 2]] }],
        ["a Map replaced", (row) => (row.counts = new Map()), { counts: [] }],
        ["an object with private fields replaced", (row) => (row.price = new Money(5)), { price: 5 }],
        ["an object replaced by one that differs in a private field", (row) => (row.listPrice = new Price("KRW", 5)), {
          listPrice: ["KRW", 5],
        }],
        ["a URL changed in place", (row) => (row.link.pathname = "/2"), { link: "https://example.com/2" }],
        ["a URL replaced", (row) => (row.link = new URL("https://example.org/")), { link: "https://example.org/" }],
        ["a mutable date changed in place", (row) => row.due.add(1000), { due: "2026-01-01T00:00:01.000Z" }],
        ["a JSON key replaced by an undefined one", (row) => (row.meta = { b: undefined }), { meta: {} }],
      ];
      it.each(changes)("writes %s", async (_name, change, expected) => {
        const { id } = await save();
        const buffer = em.buffer();
        const row = await buffer.findOne(E.Values, { where: { id } });
        const before = readable(row);
        change(row);
        expect(buffer.dirty()).toEqual([row]);
        expect((await buffer.flush()).updates).toBe(1);

        expect(readable(await em.findOne(E.Values, { where: { id } }))).toEqual({ ...before, ...expected });
        expect(buffer.dirty()).toEqual([]);
        expect((await buffer.flush()).updates).toBe(0);
      });

      it("writes nothing when none of them changed", async () => {
        const { id } = await save();
        const buffer = em.buffer();
        const row = await buffer.findOne(E.Values, { where: { id } });
        row.tags = stored.tags();
        row.counts = stored.counts();
        row.link = stored.link();
        row.meta = stored.meta();
        expect((await buffer.flush()).updates).toBe(0);
        expect((await em.findOne(E.Values, { where: { id } })).version).toBe(1);
      });
    });
  });
}
