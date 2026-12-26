/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * What a relation reads through the query builder is what `find()` reads: the
 * `*AndSelect` joins build the same rows as `relations`, and `whereHas()` /
 * `withCount()` match the same rows as `some`.
 *
 * They used to differ for generated columns, and for an entity in an
 * inheritance hierarchy.
 */
import "reflect-metadata";
import {
  Column,
  ComputedColumn,
  DiscriminatorColumn,
  DiscriminatorValue,
  Entity,
  Inheritance,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryColumn,
  PrimaryGeneratedColumn,
  RelationColumn,
  SnakeNamingStrategy,
} from "../../../src";
import { createTestConnection } from "./test-connection";

type Strategy = "SINGLE_TABLE" | "JOINED" | "TABLE_PER_CLASS";

const TABLES = ["qr_trip", "qr_part", "qr_car", "qr_van", "qr_vehicle", "qr_shop"];

function define(strategy: Strategy) {
  const table = (name: string): any => (strategy === "SINGLE_TABLE" ? undefined : { name });

  @Entity({ name: "qr_shop" })
  class Shop {
    @PrimaryGeneratedColumn() id!: number;
    @Column({ type: "int" }) floorNo!: number;
    @ComputedColumn({ expression: "floor_no * 2", type: "int", stored: true } as any) floorTwice!: number;
    @OneToMany(() => Car, { mappedBy: "shop" } as any) cars!: any;
    @OneToMany(() => Vehicle, { mappedBy: "shop" } as any) vehicles!: any;
    @OneToOne(() => Vehicle, { inverseSide: "home" } as any) resident!: any;
  }

  @Entity({ name: "qr_vehicle" })
  @Inheritance({ strategy })
  @DiscriminatorColumn({ name: "kind", type: "varchar", length: 20 } as any)
  class Vehicle {
    @PrimaryColumn({ type: "int" }) id!: number;
    @Column({ type: "int" }) wheelNo!: number;
    @ComputedColumn({ expression: "wheel_no + 1", type: "int", stored: true } as any) wheelNext!: number;
    @ManyToOne(() => Shop, () => undefined as any)
    @RelationColumn({ name: "shop_id", nullable: true })
    shop!: any;
    @OneToOne(() => Shop)
    @RelationColumn({ name: "home_id", nullable: true })
    home!: any;
  }

  @Entity(table("qr_car"))
  @DiscriminatorValue("car")
  class Car extends Vehicle {
    @Column({ type: "int", nullable: true }) doorNo!: number;
    @ComputedColumn({ expression: "door_no * 10", type: "int", stored: true } as any) doorTen!: number;
  }

  @Entity(table("qr_van"))
  @DiscriminatorValue("van")
  class Van extends Vehicle {
    @Column({ type: "int", nullable: true }) loadNo!: number;
  }

  @Entity({ name: "qr_part" })
  class Part {
    @PrimaryGeneratedColumn() id!: number;
    @ManyToOne(() => Car, () => undefined as any)
    @RelationColumn({ name: "car_id", nullable: true })
    car!: any;
  }

  /** `vehicle` has no foreign key: a TABLE_PER_CLASS root cannot be referenced as a whole. */
  @Entity({ name: "qr_trip" })
  class Trip {
    @PrimaryGeneratedColumn() id!: number;
    @ManyToOne(() => Vehicle, () => undefined as any, { createForeignKeyConstraints: false } as any)
    @RelationColumn({ name: "vehicle_id", nullable: true })
    vehicle!: any;
  }

  return { Shop, Vehicle, Car, Van, Part, Trip };
}

/** Plain objects with their class name, in a stable order, to compare two reads. */
function plain(value: any): any {
  if (Array.isArray(value)) {
    return value.map(plain).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
  }
  if (value === null || typeof value !== "object") return value;
  const entries = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
    .map((key) => [key, plain(value[key])]);
  return { class: value.constructor?.name, ...Object.fromEntries(entries) };
}

export function defineQueryBuilderRelationRowsSuite(label: string, optionsOf: () => any): void {
  describe.each<Strategy>(["SINGLE_TABLE", "JOINED", "TABLE_PER_CLASS"])(
    `query builder relation rows [${label}] %s`,
    (strategy) => {
      let connection: any;
      let em: any;
      let T: ReturnType<typeof define>;

      const drop = async () => {
        for (const name of TABLES) await em.query(`DROP TABLE IF EXISTS ${em.wrapTable(name)}`);
      };

      beforeAll(async () => {
        connection = await createTestConnection(
          { ...optionsOf(), namingStrategy: new SnakeNamingStrategy() },
          () => {
            T = define(strategy);
            return { entities: Object.values(T) };
          },
        );
        em = connection.em;
        const [one, two] = [
          await em.save(T.Shop, { floorNo: 1 }),
          await em.save(T.Shop, { floorNo: 2 }),
        ];
        await em.save(T.Shop, { floorNo: 3 });
        const shop = (row: any) => ({ id: row.id });
        await em.save(T.Van, { id: 1, wheelNo: 4, loadNo: 9, shop: shop(one), home: shop(two) });
        await em.save(T.Car, { id: 2, wheelNo: 3, doorNo: 2, shop: shop(two), home: shop(one) });
        await em.save(T.Car, { id: 3, wheelNo: 4, doorNo: 4, shop: shop(two) });
        // The tables of a TABLE_PER_CLASS hierarchy number their rows independently.
        const id = strategy === "TABLE_PER_CLASS" ? 2 : 4;
        await em.save(T.Van, { id, wheelNo: 6, loadNo: 8, shop: shop(two) });
        await em.save(T.Part, { car: { id: 2 } });
        await em.save(T.Trip, { vehicle: { id: 1 } });
        if (strategy === "TABLE_PER_CLASS") {
          // A row of the root's own table. A car and a van have the same id.
          await em.save(T.Vehicle, { id: 2, wheelNo: 8 });
          await em.save(T.Trip, { vehicle: { id: 2 } });
        }
      });

      afterAll(async () => {
        try {
          if (em) await drop();
        } finally {
          await connection?.cleanup?.();
        }
      });

      it.each([
        ["Car", "shop"],
        ["Vehicle", "shop"],
        ["Vehicle", "home"],
        ["Shop", "cars"],
        ["Shop", "vehicles"],
        ["Shop", "resident"],
        ["Part", "car"],
        ["Trip", "vehicle"],
      ] as const)("reads %s.%s as find() does", async (entity, relation) => {
        const found = await em.find(T[entity], { relations: [relation] });
        expect(found.length).toBeGreaterThan(0);
        const query = () => em.createQueryBuilder(T[entity], "x").leftJoinRelationAndSelect(relation, "y");
        expect(plain(await query().getMany())).toEqual(plain(found));
        expect(plain(await query().clone().getMany())).toEqual(plain(found));
        expect(plain(await query().prepare().execute({}))).toEqual(plain(found));
      });

      it("reads a relation of a joined relation", async () => {
        const [part] = await em
          .createQueryBuilder(T.Part, "p")
          .leftJoinRelationAndSelect("car", "c")
          .leftJoinRelationAndSelect("c.shop", "s")
          .getMany();
        expect(part.car).toMatchObject({ id: 2, wheelNext: 4, doorTen: 20 });
        expect(part.car.shop).toMatchObject({ floorNo: 2, floorTwice: 4 });
      });

      it("pages the rows of the root with their related rows", async () => {
        const page = await em
          .createQueryBuilder(T.Shop, "s")
          .leftJoinRelationAndSelect("vehicles", "v")
          .orderBy({ floorNo: "DESC" })
          .limit(2)
          .getMany();
        expect(page.map((row: any) => [row.floorNo, row.vehicles.length])).toEqual([
          [3, 0],
          [2, 3],
        ]);
      });

      it("reads the hierarchy through a join written by hand", async () => {
        const rows = await em
          .createQueryBuilder(T.Shop, "s")
          .leftJoinAndSelect(T.Vehicle, "v", (join: any) => join.on("s.id", "=", "v.shopId"))
          .where("s.floorNo", 2)
          .getRawMany();
        expect(rows.map((row: any) => Number(row.v_wheel_no)).sort()).toEqual([3, 4, 6]);
      });

      it.each(["cars", "vehicles", "resident"] as const)("whereHas() matches the rows of %s that some / is do", async (name) => {
        const has = name === "resident" ? { isNot: null } : { some: {} };
        const found = await em.find(T.Shop, { where: { [name]: has } });
        const query = () => em.createQueryBuilder(T.Shop, "s");
        expect(plain(await query().whereHas(name).getMany())).toEqual(plain(found));
        const all = await em.find(T.Shop);
        const without = all.filter((shop: any) => !found.some((row: any) => row.id === shop.id));
        expect(plain(await query().whereNotHas(name).getMany())).toEqual(plain(without));
      });

      it("withCount() counts the rows the relation reads", async () => {
        const rows = await em
          .createQueryBuilder(T.Shop, "s")
          .withCount("cars", "car_count")
          .withCount("vehicles", "vehicle_count")
          .orderBy({ floorNo: "ASC" })
          .getRawMany();
        expect(rows.map((row: any) => [Number(row.car_count), Number(row.vehicle_count)])).toEqual([
          [0, 1],
          [2, 3],
          [0, 0],
        ]);
      });

      it("whereHas() filters by a column of the related class", async () => {
        const rows = await em
          .createQueryBuilder(T.Shop, "s")
          .whereHas("cars", (car: any) => car.where("doorNo", 4).where("wheelNo", 4))
          .getMany();
        expect(rows.map((row: any) => row.floorNo)).toEqual([2]);
      });

      it("keeps the subclass columns after a select() that follows the join", async () => {
        const rows = await em
          .createQueryBuilder(T.Vehicle, "v")
          .leftJoinRelationAndSelect("shop", "s")
          .select("*")
          .where("v.wheelNo", 3)
          .getMany();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toBeInstanceOf(T.Car);
        expect(rows[0]).toMatchObject({ id: 2, wheelNo: 3, doorNo: 2 });
        // The select() replaced the joined columns too. A null here would say the
        // row has no shop, and saving the row back would clear its key.
        expect(rows[0].shop).toBeUndefined();
        const [shop] = await em
          .createQueryBuilder(T.Shop, "s")
          .leftJoinRelationAndSelect("cars", "c")
          .select("*")
          .where("s.floorNo", 2)
          .getMany();
        expect(shop.cars).toBeUndefined();
      });

      it("keeps a selected column that starts like the alias of the join", async () => {
        const [row] = await em
          .createQueryBuilder(T.Vehicle, "v")
          .leftJoinRelationAndSelect("shop", "shop")
          .select(["id", "wheelNo", "shopId"])
          .where("v.wheelNo", 3)
          .getMany();
        expect(row.shopId).toBe(2);
        expect(row.shop).toBeUndefined();
      });

      it("builds the rows of a selectRaw() that writes the prefixed names itself", async () => {
        const [row] = await em
          .createQueryBuilder(T.Part, "p")
          .leftJoinRelationAndSelect("car", "c")
          .selectRaw([`p.id AS ${em.wrap("p_id")}`, `c.id AS ${em.wrap("c_id")}`])
          .getMany();
        expect(row.id).toBe(1);
        expect(row.car.id).toBe(2);
      });

      it("reads a prepared statement as it was when it was prepared", async () => {
        const query = em.createQueryBuilder(T.Vehicle, "v").leftJoinRelationAndSelect("shop", "s").where("v.wheelNo", 3);
        const prepared = query.prepare();
        query.leftJoinRelationAndSelect("home", "h").select(["id"]);
        query.validate(() => {
          throw new Error("set after prepare()");
        });
        const [row] = await prepared.execute({});
        expect(row).toBeInstanceOf(T.Car);
        expect(row).toMatchObject({ id: 2, wheelNo: 3, doorNo: 2, shop: { floorNo: 2 } });
        expect(row.home).toBeUndefined();
      });

      // PostgreSQL knows no key of a UNION ALL, so it refuses the other columns there.
      if (strategy !== "TABLE_PER_CLASS") {
        it("groups the root by its key", async () => {
          const grouped = await em.createQueryBuilder(T.Vehicle, "v").groupBy(["id"]).getMany();
          expect(plain(grouped)).toEqual(plain(await em.find(T.Vehicle)));
        });

        it("builds each row as its class after selectRaw()", async () => {
          const [row] = await em
            .createQueryBuilder(T.Vehicle, "v")
            .leftJoinRelationAndSelect("shop", "s")
            .selectRaw(strategy === "JOINED" ? ["v.id", "v.wheelNo", "v.kind"] : ["v.id", "v.wheelNo", "v.kind", "v.doorNo"])
            .where("v.wheelNo", 3)
            .getMany();
          expect(row).toBeInstanceOf(T.Car);
          expect(row).toMatchObject({ id: 2, wheelNo: 3, doorNo: 2 });
        });
        return;
      }

      it("filters and orders a joined TABLE_PER_CLASS root by a subclass's property", async () => {
        const rows = await em
          .createQueryBuilder(T.Shop, "s")
          .innerJoinRelationAndSelect("vehicles", "v")
          .where("v.loadNo", 8)
          .getMany();
        expect(rows).toHaveLength(1);
        expect(rows[0].vehicles).toEqual([expect.objectContaining({ id: 2, loadNo: 8, wheelNo: 6 })]);
        expect(rows[0].vehicles[0]).toBeInstanceOf(T.Van);
        const has = await em
          .createQueryBuilder(T.Shop, "s")
          .whereHas("vehicles", (vehicle: any) => vehicle.where("loadNo", 9))
          .getMany();
        expect(has.map((row: any) => row.floorNo)).toEqual([1]);
      });

      it("takes a key that points at the TABLE_PER_CLASS root for a row of the root's own table", async () => {
        const trips = () => em.createQueryBuilder(T.Trip, "t");
        const found = plain(await em.find(T.Trip, { relations: ["vehicle"] }));
        const joined = trips().leftJoinAndSelect(T.Vehicle, "v", (join: any) => join.on("t.vehicleId", "=", "v.id"));
        expect(plain(await joined.getMany())).toEqual(found);
        expect(await joined.getRawMany()).toHaveLength(2);

        const byWheels = (wheelNo: number) =>
          trips().whereHas("vehicle", (vehicle: any) => vehicle.where("wheelNo", wheelNo)).getMany();
        expect(await byWheels(3)).toHaveLength(0);
        expect((await byWheels(8)).map((row: any) => row.vehicleId)).toEqual([2]);
        const counts = await trips().withCount("vehicle", "n").orderBy({ id: "ASC" }).getRawMany();
        expect(counts.map((row: any) => Number(row.n))).toEqual([0, 1]);
      });
    },
  );
}
