/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A write given an object of a subclass where the root of an `@Inheritance`
 * hierarchy is declared: `em.save(Animal, dog)`, or a relation to `Animal`
 * that holds a `Dog`. The row was written as the declared class, so it lost
 * the subclass columns and came back as an `Animal`.
 */
import "reflect-metadata";
import {
  BeforeInsert,
  Column,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToMany,
  ManyToOne,
  Min,
  OneToMany,
  OneToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  Version,
  bufferPlugin,
} from "../../../src";
import { createTestConnection } from "./test-connection";

const STRATEGIES = ["SINGLE_TABLE", "JOINED", "TABLE_PER_CLASS"] as const;
type Strategy = (typeof STRATEGIES)[number];

const OWNER = "rwc_owner";
const ANIMAL = "rwc_animal";
const DOG = "rwc_dog";
const CAT = "rwc_cat";
const GUIDE = "rwc_guide";
const TOY = "rwc_toy";
const TAG = "rwc_tag";
const LINK = "rwc_link";
const MATE = "rwc_mate";
/** Referencing tables first. */
const TABLES = [LINK, MATE, TOY, OWNER, GUIDE, DOG, CAT, ANIMAL, TAG];

interface Fixture {
  Owner: any;
  Animal: any;
  Dog: any;
  Cat: any;
  /** With `deep`. */
  GuideDog?: any;
  /** With `owning`. */
  Tag?: any;
  Toy?: any;
}

interface Shape {
  /** Whether the join columns of Owner get their foreign keys. */
  constrained?: boolean;
  /** Whether Animal has a `@Version` and links to other animals. */
  linked?: boolean;
  /** Whether the pets of an Owner are deleted with it. */
  removes?: boolean;
  /** Whether Dog has a subclass, GuideDog. */
  deep?: boolean;
  /** Whether an Animal is deleted with its Tag and its Toys, which name it by `code`. */
  owning?: boolean;
  generatedKeys?: boolean;
  /** Whether Dog declares the join column of `owner` as a column of its own. */
  declaresKey?: boolean;
}

function define(strategy: Strategy, { generatedKeys, declaresKey, constrained, linked, removes, deep, owning }: Shape): Fixture {
  const cascade: any = ["insert", "update"];
  // A foreign key to the root of TABLE_PER_CLASS cannot hold a subclass row.
  const createForeignKeyConstraints = false;
  const key: PropertyDecorator = generatedKeys ? PrimaryGeneratedColumn() : PrimaryColumn({ type: "int" });
  const keyColumn: PropertyDecorator = declaresKey
    ? Column({ name: "owner_id", type: "int", nullable: true })
    : () => undefined;
  const none: PropertyDecorator = () => undefined;
  const version: PropertyDecorator = linked ? Version() : none;
  const mates: PropertyDecorator = linked
    ? ManyToMany(() => Animal, {
        cascade,
        joinTable: { name: MATE, joinColumn: "animal_id", inverseJoinColumn: "mate_id" },
      })
    : none;
  const tag: PropertyDecorator = owning
    ? (target, property) => {
        RelationColumn({ name: "tag_id" })(target, property);
        OneToOne(() => Tag, { cascade: ["delete"] })(target, property);
      }
    : none;
  const code: PropertyDecorator = owning ? Column({ type: "int", nullable: true }) : none;
  const toys: PropertyDecorator = owning ? OneToMany(() => Toy, { mappedBy: "animal", cascade: ["delete"] }) : none;
  const table = (name: string) => (strategy === "SINGLE_TABLE" ? undefined : { name });

  @Entity({ name: OWNER })
  class Owner {
    @PrimaryColumn({ type: "int" })
    id!: number;

    @OneToMany(() => Animal, { mappedBy: "owner", cascade: removes ? [...cascade, "delete"] : cascade })
    pets!: any[];

    @ManyToOne(() => Animal, (a: any) => a.id, { cascade, createForeignKeyConstraints: !!constrained })
    @RelationColumn({ name: "best_id" })
    best!: any;

    @OneToOne(() => Animal, { cascade, createForeignKeyConstraints })
    @RelationColumn({ name: "guard_id" })
    guard!: any;

    @OneToOne(() => Animal, { inverseSide: "keeper", cascade })
    kept!: any;

    @ManyToMany(() => Animal, {
      cascade,
      joinTable: { name: LINK, joinColumn: "owner_id", inverseJoinColumn: "animal_id" },
    })
    friends!: any[];
  }

  @Entity({ name: ANIMAL })
  @Inheritance({ strategy })
  @DiscriminatorValue("animal")
  class Animal {
    @key
    id!: number;

    @Column({ type: "varchar", length: 20, nullable: true })
    name!: string;

    @ManyToOne(() => Owner, (o: any) => o.pets, { createForeignKeyConstraints })
    @RelationColumn({ name: "owner_id" })
    owner!: any;

    @OneToOne(() => Owner, { inverseSide: "kept", createForeignKeyConstraints })
    @RelationColumn({ name: "keeper_id" })
    keeper!: any;

    @version
    version!: number;

    @mates
    mates!: any[];

    @tag
    tag!: any;

    @code
    code!: number;

    @toys
    toys!: any[];
  }

  @Entity(table(DOG) as any)
  @DiscriminatorValue("dog")
  class Dog extends Animal {
    @Min(0)
    @Column({ type: "int", nullable: true })
    barks!: number;

    @keyColumn
    ownerKey!: number;

    @BeforeInsert()
    countInsert(): void {
      (this as any).inserts = ((this as any).inserts ?? 0) + 1;
    }
  }

  @Entity(table(CAT) as any)
  @DiscriminatorValue("cat")
  class Cat extends Animal {
    @Column({ type: "int", nullable: true })
    lives!: number;

    @BeforeInsert()
    refuseTheDead(): void {
      if (this.lives === 0) throw new Error("no lives left");
    }
  }

  let GuideDog: any;
  if (deep) {
    @Entity(table(GUIDE) as any)
    @DiscriminatorValue("guide")
    class Guide extends Dog {
      @Column({ type: "int", nullable: true })
      routes!: number;
    }
    GuideDog = Guide;
  }

  class TagRow {}
  class ToyRow {}
  const Tag: any = TagRow;
  const Toy: any = ToyRow;
  if (owning) {
    PrimaryColumn({ type: "int" })(Tag.prototype, "id");
    Entity({ name: TAG })(Tag);
    PrimaryColumn({ type: "int" })(Toy.prototype, "id");
    RelationColumn({ name: "animal_code", referencedColumn: "code" })(Toy.prototype, "animal");
    ManyToOne(() => Animal, (a: any) => a.toys, { createForeignKeyConstraints })(Toy.prototype, "animal");
    Entity({ name: TOY })(Toy);
  }

  return { Owner, Animal, Dog, Cat, ...(deep ? { GuideDog } : {}), ...(owning ? { Tag, Toy } : {}) };
}

/** The class and the columns of a row that say what it was written as. */
const seen = (row: any) => ({
  as: row.constructor.name,
  id: Number(row.id),
  name: row.name,
  ...(row.barks != null ? { barks: Number(row.barks) } : {}),
  ...(row.lives != null ? { lives: Number(row.lives) } : {}),
});
const REX = { as: "Dog", id: 1, name: "rex", barks: 3 };

export function defineRowClassSuite(
  label: string,
  type: string,
  options: () => Record<string, any>,
): void {
  describe.each(STRATEGIES)(`[Integration][${label}] a subclass object written as its root (%s)`, (strategy) => {
    // TABLE_PER_CLASS gives each class a table and keys of its own.
    const itSharedKeys = strategy === "TABLE_PER_CLASS" ? it.skip : it;
    const itOwnKeys = strategy === "TABLE_PER_CLASS" ? it : it.skip;
    let em: any;
    let fixture: Fixture;
    let cleanup: (() => Promise<void>) | undefined;
    /** Whether the open connection has the tables most tests use. */
    let reusable = false;

    const dropTables = async () => {
      for (const table of TABLES) await em.query(`DROP TABLE IF EXISTS ${table}`);
    };
    const disconnect = async () => {
      if (!cleanup) return;
      await dropTables();
      await cleanup();
      cleanup = undefined;
      reusable = false;
    };
    const boot = async (synchronize: boolean, entities: () => any[]) => {
      const conn: any = await createTestConnection({ ...options(), synchronize, logging: false }, () => ({
        entities: entities(),
      }));
      em = conn.em;
      cleanup = conn.cleanup;
    };
    /** Empty tables. A test that names no shape shares them with the ones before it. */
    const connect = async (shape?: Shape) => {
      if (!shape && reusable) {
        for (const table of TABLES) {
          const absent = [MATE, GUIDE, TOY, TAG].includes(table) || (strategy === "SINGLE_TABLE" && (table === DOG || table === CAT));
          if (!absent) await em.query(`DELETE FROM ${table}`);
        }
        return;
      }
      await disconnect();
      // Tables an aborted run left behind may have other columns.
      await boot(false, () => []);
      await disconnect();
      await boot(true, () => {
        fixture = define(strategy, shape ?? {});
        return Object.values(fixture);
      });
      em.extend(bufferPlugin());
      reusable = !shape;
    };

    const make = (Class: any, values: object) => Object.assign(new Class(), values);
    const rex = (values: object = {}) => make(fixture.Dog, { id: 1, name: "rex", barks: 3, ...values });
    const tom = (values: object = {}) => make(fixture.Cat, { id: 2, name: "tom", lives: 9, ...values });
    const TOM = { as: "Cat", id: 2, name: "tom", lives: 9 };
    const stored = async () =>
      (await em.find(fixture.Animal, { orderBy: { id: "ASC" } })).map(seen);

    afterAll(disconnect);

    describe("save() and saveMany()", () => {
      it("insert and update the row as its own class", async () => {
        await connect();
        const dog = rex();
        expect(seen(await em.save(fixture.Animal, dog))).toEqual(REX);
        expect(dog.inserts).toBe(1);
        expect(await stored()).toEqual([REX]);

        expect(seen(await em.save(fixture.Animal, rex({ barks: 4 })))).toEqual({ ...REX, barks: 4 });
        expect(await stored()).toEqual([{ ...REX, barks: 4 }]);
      });

      it("write a list of several classes in its order", async () => {
        await connect({ generatedKeys: true });
        const items = [
          make(fixture.Dog, { name: "a", barks: 1 }),
          make(fixture.Dog, { name: "b", barks: 2 }),
          { name: "c" },
          make(fixture.Cat, { name: "d", lives: 4 }),
          make(fixture.Dog, { name: "e", barks: 5 }),
        ];
        const saved = await em.saveMany(fixture.Animal, items);
        expect(saved.map((row: any) => [row.constructor.name, row.name, row.barks ?? row.lives ?? null])).toEqual([
          ["Dog", "a", 1],
          ["Dog", "b", 2],
          ["Animal", "c", null],
          ["Cat", "d", 4],
          ["Dog", "e", 5],
        ]);
        expect(items.map((item: any) => Number(item.id))).toEqual(saved.map((row: any) => Number(row.id)));

        const again = saved.map((row: any) => Object.assign(row, { name: `${row.name}!` }));
        await em.saveMany(fixture.Animal, again);
        const names = (await stored()).map((row: any) => `${row.as} ${row.name}`).sort();
        expect(names).toEqual(["Animal c!", "Cat d!", "Dog a!", "Dog b!", "Dog e!"]);
      });

      it("return the row of the root when a subclass row has the same key", async () => {
        await connect({ generatedKeys: true });
        await em.save(fixture.Dog, { name: "rex", barks: 3 });
        const animal = await em.save(fixture.Animal, { name: "one" });
        expect(seen(animal)).toEqual({ as: "Animal", id: Number(animal.id), name: "one" });
        const changed = await em.save(fixture.Animal, { id: animal.id, name: "two" });
        expect(seen(changed)).toEqual({ as: "Animal", id: Number(animal.id), name: "two" });
        const [batched] = await em.saveMany(fixture.Animal, [
          { id: animal.id, name: "three" },
          { name: "four" },
        ]);
        expect(seen(batched)).toEqual({ as: "Animal", id: Number(animal.id), name: "three" });
        if (strategy === "TABLE_PER_CLASS") expect(Number(animal.id)).toBe(1);
      });

      it("roll the whole list back when a later class fails", async () => {
        await connect();
        const dog = rex();
        await expect(em.saveMany(fixture.Animal, [dog, tom({ lives: 0 })])).rejects.toThrow("no lives left");
        // The object is as it was before the call, too.
        expect(dog.inserts).toBeUndefined();
        expect(await stored()).toEqual([]);
      });

      // A join table holds keys of the root's table.
      itSharedKeys("do not save a row of the list again when a later class refers to it", async () => {
        await connect({ generatedKeys: true, linked: true });
        const dog = make(fixture.Dog, { name: "rex", barks: 3 });
        const cat = make(fixture.Cat, { name: "tom", lives: 9, mates: [dog] });
        const [saved] = await em.saveMany(fixture.Animal, [dog, cat]);
        expect(Number(saved.version)).toBe(1);
        expect(await em.query(`SELECT mate_id FROM ${MATE}`)).toHaveLength(1);
        const read = await em.findOne(fixture.Dog, { where: { id: saved.id } });
        expect(Number(read.version)).toBe(1);
        expect(seen(await em.save(fixture.Animal, Object.assign(saved, { barks: 4 })))).toMatchObject({ barks: 4 });
      });

      it("write a row of the list again when a subscriber changes it", async () => {
        await connect({ generatedKeys: true });
        const dog = make(fixture.Dog, { name: "rex", barks: 3 });
        const subscriber = {
          listenTo: () => fixture.Cat,
          afterInsert: async () => {
            dog.name = "max";
            await em.save(fixture.Owner, { id: 1, best: dog });
          },
        };
        em.addSubscriber(subscriber);
        try {
          // The subscriber joins the transaction of the caller.
          await em.transaction(() => em.saveMany(fixture.Animal, [dog, make(fixture.Cat, { name: "tom", lives: 9 })]));
        } finally {
          em.removeSubscriber(subscriber);
        }
        expect((await stored()).map((row: any) => row.name).sort()).toEqual(["max", "tom"]);
      });

      it("apply the validation and the subscribers of the class", async () => {
        await connect();
        const heard: string[] = [];
        const listenTo = (name: "Animal" | "Dog") => ({
          listenTo: () => fixture[name],
          afterInsert: async () => void heard.push(name),
        });
        const subscribers = [listenTo("Animal"), listenTo("Dog")];
        for (const subscriber of subscribers) em.addSubscriber(subscriber);
        try {
          await expect(em.save(fixture.Animal, rex({ barks: -1 }))).rejects.toThrow(/barks/);
          await em.save(fixture.Animal, rex());
          expect(heard).toEqual(["Dog"]);
        } finally {
          for (const subscriber of subscribers) em.removeSubscriber(subscriber);
        }
      });

      itSharedKeys("refuse an object with the key of a row of another class", async () => {
        await connect({ generatedKeys: true });
        const animal = await em.save(fixture.Animal, { name: "rex" });
        const id = Number(animal.id);
        await expect(em.save(fixture.Animal, rex({ id, name: "changed" }))).rejects.toThrow(/no row|row of another class/);
        await expect(em.save(fixture.Dog, { id, name: "changed" })).rejects.toThrow(/no row|row of another class/);
        expect(await stored()).toEqual([{ as: "Animal", id, name: "rex" }]);
      });

      it("write a class that is no entity as the entity it extends", async () => {
        await connect();
        class Puppy extends fixture.Dog {}
        expect(seen(await em.save(fixture.Animal, make(Puppy, { id: 1, name: "rex", barks: 3 })))).toEqual(REX);
        expect(await stored()).toEqual([REX]);
      });

      it("write a plain object as the declared class", async () => {
        await connect();
        await em.save(fixture.Animal, { id: 1, name: "rex" });
        await em.save(fixture.Dog, { id: 2, name: "fido", barks: 1 });
        expect(await stored()).toEqual([
          { as: "Animal", id: 1, name: "rex" },
          { as: "Dog", id: 2, name: "fido", barks: 1 },
        ]);
      });
    });

    describe("the bulk writes", () => {
      const writes: Array<[string, (rows: any[]) => Promise<any>]> = [
        ["insertMany", (rows) => em.insertMany(fixture.Animal, rows)],
        ["batchUpsert", (rows) => em.batchUpsert(fixture.Animal, rows)],
        ["upsert", async (rows) => {
          for (const row of rows) await em.upsert(fixture.Animal, row);
        }],
        ["insertIgnore", async (rows) => {
          for (const row of rows) await em.insertIgnore(fixture.Animal, row);
        }],
        ...(type === "mysql"
          ? []
          : [["insertManyAndReturn", async (rows: any[]) => {
              const inserted = await em.insertManyAndReturn(fixture.Animal, rows);
              expect(inserted.map(seen)).toEqual([REX, TOM]);
            }] as [string, (rows: any[]) => Promise<any>]]),
      ];

      it.each(writes)("%s() writes each row as its own class, or refuses the list", async (method, write) => {
        await connect();
        if (strategy === "JOINED") {
          // They write a single table, as for a JOINED child given directly.
          const plain = method === "upsert" || method === "insertIgnore" ? [] : [{ id: 5, name: "plain" }];
          await expect(write([...plain, rex(), tom()])).rejects.toThrow(/cannot write 'Dog'/);
          expect(await stored()).toEqual([]);
          return;
        }
        const result = await write([rex(), tom()]);
        if (method === "insertMany" || method === "batchUpsert") expect(result).toEqual({ affected: 2 });
        expect(await stored()).toEqual([REX, TOM]);
      });
    });

    describe("a cascade", () => {
      const held = async (relation: string) => {
        const owner = await em.findOne(fixture.Owner, { where: { id: 1 }, relations: [relation] });
        const value = owner[relation];
        return (Array.isArray(value) ? value : [value]).map(seen);
      };

      it.each(["pets", "best", "guard", "kept"])("saves a subclass row held by %s", async (relation) => {
        await connect();
        await em.save(fixture.Owner, { id: 1, [relation]: relation === "pets" ? [rex(), tom()] : rex() });
        expect(await stored()).toEqual(relation === "pets" ? [REX, TOM] : [REX]);
        if (relation === "pets") expect((await held(relation)).sort((a, b) => a.id - b.id)).toEqual([REX, TOM]);
        if (relation === "best" || relation === "guard") {
          const [owner] = await em.query(`SELECT best_id, guard_id FROM ${OWNER}`);
          expect(Number(owner[`${relation}_id`])).toBe(1);
        }
      });

      itOwnKeys("to the root is refused by a foreign key", async () => {
        await connect({ constrained: true });
        await expect(em.save(fixture.Owner, { id: 1, best: rex() })).rejects.toThrow();
        expect(await stored()).toEqual([]);
      });

      it("saves the subclass rows of a many-to-many collection", async () => {
        await connect();
        const saving = em.save(fixture.Owner, { id: 1, friends: [rex(), tom()] });
        if (strategy === "TABLE_PER_CLASS") {
          // The join table references the root's own table.
          await expect(saving).rejects.toThrow();
          expect(await stored()).toEqual([]);
          return;
        }
        await saving;
        expect(await stored()).toEqual([REX, TOM]);
        expect((await held("friends")).sort((a, b) => a.id - b.id)).toEqual([REX, TOM]);
      });

      it.each(["pets", "guard", "kept"])("of the write buffer saves a subclass row held by %s", async (relation) => {
        await connect();
        const buffer = em.buffer();
        buffer.persist(make(fixture.Owner, { id: 1, [relation]: relation === "pets" ? [rex(), tom()] : rex() }));
        const listed = buffer.preview().map((entry: any) => entry.entity);
        expect(listed).toEqual(expect.arrayContaining(relation === "pets" ? ["Dog", "Cat"] : ["Dog"]));
        expect(listed).not.toContain("Animal");
        await buffer.flush();
        expect(await stored()).toEqual(relation === "pets" ? [REX, TOM] : [REX]);
      });

      itSharedKeys("of the write buffer saves the subclass rows of a many-to-many collection", async () => {
        await connect();
        const buffer = em.buffer();
        buffer.persist(make(fixture.Owner, { id: 1, friends: [rex(), tom()] }));
        await buffer.flush();
        expect((await held("friends")).sort((a, b) => a.id - b.id)).toEqual([REX, TOM]);
      });

      it("of the write buffer saves a subclass row added to a loaded collection", async () => {
        await connect();
        await em.save(fixture.Owner, { id: 1 });
        const buffer = em.buffer();
        const owner = await buffer.findOne(fixture.Owner, { where: { id: 1 }, relations: ["pets"] });
        const dog = rex();
        owner.pets.push(dog);
        await buffer.flush();
        expect(await stored()).toEqual([REX]);
        expect(await held("pets")).toEqual([REX]);

        // It is tracked as a Dog from here on.
        dog.barks = 8;
        await buffer.flush();
        expect(await stored()).toEqual([{ ...REX, barks: 8 }]);
      });
    });

    // Dog holds the join column under a property the root does not have. In
    // JOINED its table would get a column of that name next to the root's.
    const describeSharedColumn = strategy === "JOINED" ? describe.skip : describe;
    describeSharedColumn("a subclass that declares the join column", () => {
      it("is listed by preview() with the key when both are persisted", async () => {
        await connect({ declaresKey: true });
        const dog = rex();
        const buffer = em.buffer();
        buffer.persist(make(fixture.Owner, { id: 4, pets: [dog] }));
        buffer.persist(dog);
        const [listed] = buffer.preview().filter((entry: any) => entry.entity === "Dog");
        expect(listed.data).toMatchObject({ ownerKey: 4 });
        expect(listed.data).not.toHaveProperty("ownerId");
        await buffer.flush();
        expect(await em.query(`SELECT owner_id FROM ${strategy === "SINGLE_TABLE" ? ANIMAL : DOG}`)).toEqual([
          expect.objectContaining({ owner_id: 4 }),
        ]);
      });

      it.each(["save()", "the write buffer"])("is stored with the key of its parent by %s", async (writer) => {
        await connect({ declaresKey: true });
        const owner = make(fixture.Owner, { id: 4, pets: [rex(), tom()] });
        if (writer === "save()") await em.save(fixture.Owner, owner);
        else {
          const buffer = em.buffer();
          buffer.persist(owner);
          const listed = buffer.preview().filter((entry: any) => entry.entity === "Owner" || entry.entity === "Dog");
          expect(listed.at(-1)).toMatchObject({ entity: "Dog", data: { ownerKey: 4 } });
          expect(listed.at(-1).data).not.toHaveProperty("ownerId");
          await buffer.flush();
        }
        const rows = await em.find(fixture.Animal, { orderBy: { id: "ASC" } });
        expect(rows.map(seen)).toEqual([REX, TOM]);
        expect(Number(rows[0].ownerKey)).toBe(4);
        expect(Number(rows[1].ownerId)).toBe(4);
      });
    });

    describe("the write buffer", () => {
      it("saves the subclass object given to save() as its own class", async () => {
        await connect();
        const buffer = em.buffer();
        buffer.save(fixture.Animal, rex());
        await buffer.flush();
        expect(await stored()).toEqual([REX]);
      });

      it("deletes an orphan of its own class only", async () => {
        await connect();
        // TABLE_PER_CLASS keeps the keys of each class apart, so both can be 1.
        const kept = strategy === "TABLE_PER_CLASS" ? 1 : 7;
        await em.save(fixture.Owner, {
          id: 1,
          pets: [make(fixture.Animal, { id: kept, name: "kept" }), rex()],
        });
        const buffer = em.buffer({ orphanRemoval: true });
        const owner = await buffer.findOne(fixture.Owner, { where: { id: 1 }, relations: ["pets"] });
        expect(owner.pets).toHaveLength(2);
        owner.pets = owner.pets.filter((pet: any) => !(pet instanceof fixture.Dog));
        expect(buffer.preview()).toContainEqual({ action: "delete", entity: "Dog", criteria: { id: 1 } });
        await buffer.flush();
        expect(await stored()).toEqual([{ as: "Animal", id: kept, name: "kept" }]);
      });

      it.each(["entity", "class that is no entity"])("keeps a row that moves to another collection as a new object of a subclass (%s)", async (kind) => {
        await connect();
        class Puppy extends fixture.Dog {}
        await em.save(fixture.Owner, { id: 1, pets: [rex()] });
        await em.save(fixture.Owner, { id: 2 });
        const buffer = em.buffer({ orphanRemoval: true });
        const [from, to] = [
          await buffer.findOne(fixture.Owner, { where: { id: 1 }, relations: ["pets"] }),
          await buffer.findOne(fixture.Owner, { where: { id: 2 }, relations: ["pets"] }),
        ];
        from.pets = [];
        to.pets.push(make(kind === "entity" ? fixture.Dog : Puppy, { id: 1, name: "rex", barks: 3 }));
        await buffer.flush();
        expect(await stored()).toEqual([REX]);
      });

      describe("with a row of the root and one of a subclass", () => {
        // TABLE_PER_CLASS keeps the keys of each class apart, so both can be 1.
        const ownKey = strategy === "TABLE_PER_CLASS" ? 1 : 7;
        const BOB = { as: "Animal", id: ownKey, name: "bob" };
        const bob = (values: object = {}) => make(fixture.Animal, { id: ownKey, name: "bob", ...values });
        /** Both rows as pets of one Owner, loaded by a buffer. */
        const loaded = async (options?: object) => {
          await em.save(fixture.Owner, { id: 1, pets: [bob(), rex()] });
          const buffer = em.buffer(options);
          const owner = await buffer.findOne(fixture.Owner, { where: { id: 1 }, relations: ["pets"] });
          const dog = owner.pets.find((pet: any) => pet instanceof fixture.Dog);
          const animal = owner.pets.find((pet: any) => pet !== dog);
          return { buffer, owner, dog, animal };
        };

        it("deletes an orphan of the root class only", async () => {
          await connect();
          const { buffer, owner, dog } = await loaded({ orphanRemoval: true });
          owner.pets = [dog];
          await buffer.flush();
          expect(await stored()).toEqual([REX]);
          expect(await buffer.findOne(fixture.Dog, { where: { id: 1 } })).toBe(dog);
        });

        it("removes the row of the instance given to remove()", async () => {
          await connect();
          const { buffer, animal } = await loaded();
          buffer.remove(animal);
          await buffer.flush();
          expect(await stored()).toEqual([REX]);
        });

        it("inserts a new row of the root whose key a subclass row has", async () => {
          await connect();
          await em.save(fixture.Animal, rex());
          const buffer = em.buffer();
          buffer.persist(bob());
          expect(await buffer.flush()).toMatchObject({ inserts: 1, updates: 0 });
          expect((await stored()).map((row: any) => row.as).sort()).toEqual(["Animal", "Dog"]);
        });

        it.each(["pets", "friends"])("inserts a new row of the root held by %s", async (relation) => {
          await connect();
          await em.save(fixture.Animal, rex());
          const buffer = em.buffer();
          buffer.persist(make(fixture.Owner, { id: 1, [relation]: [bob()] }));
          // Both rows, and the link of `friends`.
          expect(await buffer.flush()).toMatchObject({ inserts: relation === "friends" ? 3 : 2, updates: 0 });
          expect((await stored()).map((row: any) => row.as).sort()).toEqual(["Animal", "Dog"]);
        });

        it("does not take a subclass row for the one a reference names", async () => {
          await connect();
          await em.save(fixture.Animal, rex());
          const buffer = em.buffer();
          buffer.getReference(fixture.Animal, ownKey).name = "max";
          await expect(buffer.flush()).rejects.toThrow(/does not exist/);
          expect(await stored()).toEqual([REX]);
        });

        it("does not refresh an object of the root from a subclass row", async () => {
          await connect();
          const { buffer, animal } = await loaded();
          await em.query(`DELETE FROM ${ANIMAL} WHERE id = ${ownKey}`);
          await expect(buffer.refresh(animal)).rejects.toThrow(/found no row/);
          expect(animal.name).toBe("bob");
        });

        it("forgets the rows a delete through the root removed", async () => {
          await connect();
          const { buffer, dog } = await loaded();
          buffer.delete(fixture.Animal, { id: 1 });
          await buffer.flush();
          expect(await buffer.findOne(fixture.Dog, { where: { id: 1 } })).toBeNull();
          expect(buffer.tracked()).not.toContain(dog);
        });

        it("forgets the subclass rows deleted with their parent", async () => {
          await connect({ removes: true });
          await em.save(fixture.Owner, { id: 1, pets: [rex()] });
          await em.save(fixture.Owner, { id: 2, pets: [bob()] });
          for (const remove of [true, false]) {
            const buffer = em.buffer({ cascade: { persist: true, remove } });
            const dog = await buffer.findOne(fixture.Dog, { where: { id: 1 } });
            const animal = (await buffer.find(fixture.Animal, { where: { name: "bob" } }))[0];
            buffer.delete(fixture.Owner, { id: 1 });
            await buffer.flush();
            expect(await buffer.findOne(fixture.Dog, { where: { id: 1 } })).toBeNull();
            expect(await buffer.findOne(fixture.Animal, { where: { id: ownKey, name: "bob" } })).toBe(animal);
            await em.save(fixture.Owner, { id: 1, pets: [make(fixture.Dog, { ...dog })] });
          }
        });

        it("carries a criteria update through the root to the loaded subclass rows", async () => {
          await connect({ linked: true });
          const { buffer, dog, animal } = await loaded();
          buffer.updateMany(fixture.Animal, { where: { name: "rex" }, set: { name: "max" } });
          await buffer.flush();
          expect([dog.name, animal.name]).toEqual(["max", "bob"]);
          dog.barks = 5;
          await buffer.flush();
          expect(seen(await em.findOne(fixture.Dog, { where: { id: 1 } }))).toEqual({ ...REX, name: "max", barks: 5 });
        });

        itSharedKeys("forgets the subclass object of a row removed as an object of the root", async () => {
          await connect();
          const { buffer, dog } = await loaded();
          buffer.remove(make(fixture.Animal, { id: 1 }));
          await buffer.flush();
          expect(buffer.tracked()).not.toContain(dog);
          expect(await stored()).toEqual([BOB]);
        });

        itOwnKeys("removes what the row of the root owns, not what the subclass row does", async () => {
          for (const removal of ["remove()", "orphanRemoval"]) {
            await connect({ owning: true });
            for (const id of [1, 2]) await em.save(fixture.Tag, { id });
            await em.save(fixture.Owner, { id: 1 });
            await em.save(fixture.Animal, { id: 1, name: "bob", tag: { id: 1 }, code: 10, owner: { id: 1 } });
            await em.save(fixture.Dog, { id: 1, name: "rex", barks: 3, tag: { id: 2 }, code: 20, owner: { id: 1 } });
            await em.save(fixture.Toy, { id: 1, animal: { code: 10 } });
            await em.save(fixture.Toy, { id: 2, animal: { code: 20 } });
            const buffer = em.buffer({ orphanRemoval: true });
            const owner = await buffer.findOne(fixture.Owner, { where: { id: 1 }, relations: ["pets"] });
            const animal = owner.pets.find((pet: any) => !(pet instanceof fixture.Dog));
            if (removal === "remove()") buffer.remove(animal);
            else owner.pets = owner.pets.filter((pet: any) => pet !== animal);
            await buffer.flush();
            const ids = async (Class: any) => (await em.find(Class)).map((row: any) => Number(row.id));
            expect({ removal, tags: await ids(fixture.Tag), toys: await ids(fixture.Toy) }).toEqual({
              removal,
              tags: [2],
              toys: [2],
            });
            expect(await stored()).toEqual([REX]);
          }
        });

        it("leaves the objects below a class in the middle of the hierarchy to their own rows", async () => {
          await connect({ deep: true });
          await em.save(fixture.Animal, make(fixture.GuideDog, { id: 1, name: "rex", barks: 3, routes: 2 }));
          const buffer = em.buffer();
          const guide = await buffer.findOne(fixture.GuideDog, { where: { id: 1 } });
          // Writes on Dog cover the rows of Dog alone.
          buffer.updateMany(fixture.Dog, { where: { name: "rex" }, set: { name: "max" } });
          await buffer.flush();
          expect(guide.name).toBe("rex");
          buffer.delete(fixture.Dog, { id: 1 });
          await buffer.flush();
          expect(buffer.tracked()).toContain(guide);
          guide.name = "bo";
          await buffer.flush();
          expect((await em.findOne(fixture.GuideDog, { where: { id: 1 } })).name).toBe("bo");
        });

        describe("by a key the subclass declares under another name", () => {
          /** A Dog of Owner 1 and one of Owner 2, loaded by a buffer. */
          const twoDogs = async (options?: object) => {
            await connect({ declaresKey: true, removes: true });
            await em.save(fixture.Owner, { id: 1, pets: [rex()] });
            await em.save(fixture.Owner, { id: 2, pets: [rex({ id: 2, name: "bo" })] });
            const buffer = em.buffer(options);
            const [dog, other] = await buffer.find(fixture.Dog, { orderBy: { id: "ASC" } });
            return { buffer, dog, other };
          };
          const keyOf = async (id: number) =>
            Number((await em.findOne(fixture.Dog, { where: { id } })).ownerKey);

          it("updates the objects of the rows that match", async () => {
            const { buffer, dog, other } = await twoDogs();
            await em.save(fixture.Owner, { id: 3 });
            buffer.updateMany(fixture.Animal, { where: { ownerId: 1 }, set: { ownerId: 3 } });
            await buffer.flush();
            expect([dog, other].map((row) => Number(row.ownerKey))).toEqual([3, 2]);
            expect(dog).not.toHaveProperty("ownerId", 3);
            // Neither object writes an old key back.
            dog.barks = other.barks = 4;
            expect(await buffer.flush()).toMatchObject({ updates: 2 });
            expect([await keyOf(1), await keyOf(2)]).toEqual([3, 2]);
          });

          it.each(["deleteMany()", "its parent"])("forgets the objects of the rows deleted by %s", async (kind) => {
            const { buffer, dog, other } = await twoDogs();
            if (kind === "its parent") buffer.delete(fixture.Owner, { id: 1 });
            else buffer.deleteMany(fixture.Animal, { ownerId: 1 });
            await buffer.flush();
            expect(buffer.tracked()).not.toContain(dog);
            expect(buffer.tracked()).toContain(other);
            other.barks = 4;
            await buffer.flush();
            expect(await stored()).toEqual([{ as: "Dog", id: 2, name: "bo", barks: 4 }]);
          });

          it("keeps an edit that waits for markDirty()", async () => {
            const { buffer, dog } = await twoDogs({ changeTracking: "DEFERRED_EXPLICIT" });
            dog.barks = 4;
            buffer.updateMany(fixture.Animal, { where: { ownerId: 1 }, set: { name: "max" } });
            await buffer.flush();
            await buffer.markDirty(dog).flush();
            expect(seen(await em.findOne(fixture.Dog, { where: { id: 1 } }))).toEqual({ ...REX, name: "max", barks: 4 });
          });
        });
      });
    });
  });
}
