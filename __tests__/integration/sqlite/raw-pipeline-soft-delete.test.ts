/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * SQLite In-Memory: `em.pipe()` and soft-deleted rows.
 *
 * A pipeline reads the rows `find()` reads, so it skips rows whose
 * `@DeletedAt` column is set unless `withDeleted: true` is passed. Its
 * `count()` then agrees with `em.count()`. The filter applies to every way
 * of reading (LIMIT/OFFSET, keyset, binary) and to inheritance hierarchies,
 * where the column is inherited from the root: a JOINED child reads it from
 * the root's table, a TABLE_PER_CLASS root from every concrete table.
 *
 * SnakeNamingStrategy is on, so `deletedAt` resolves to `deleted_at`.
 */
import "reflect-metadata";
import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  DeletedAt,
  Inheritance,
  DiscriminatorColumn,
  DiscriminatorValue,
  SnakeNamingStrategy,
} from "../../../src";
import { EntityManager } from "../../../src/core/EntityManager";
import { rawPipelinePlugin } from "../../../src/core/plugin/raw-pipeline/rawPipelinePlugin";
import { MetadataContext } from "../../../src/metadata/MetadataContext";

@Entity({ name: "rpsd_note" })
class RpsdNote {
  @PrimaryGeneratedColumn() id!: number;
  @Column() title!: string;
  @DeletedAt() deletedAt?: Date | null;
}

@Entity({ name: "rpsd_plain" })
class RpsdPlain {
  @PrimaryGeneratedColumn() id!: number;
  @Column() title!: string;
}

@Entity({ name: "rpsd_doc" })
@Inheritance({ strategy: "JOINED" })
@DiscriminatorColumn({ name: "dtype" })
class RpsdDoc {
  @PrimaryGeneratedColumn() id!: number;
  @Column() docTitle!: string;
  @DeletedAt() deletedAt?: Date | null;
}
@Entity({ name: "rpsd_review" })
@DiscriminatorValue("review")
class RpsdReview extends RpsdDoc {
  @Column() reviewer!: string;
}

@Entity({ name: "rpsd_pay" })
@Inheritance({ strategy: "TABLE_PER_CLASS" })
@DiscriminatorColumn({ name: "dtype" })
class RpsdPay {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "int" }) amount!: number;
  @DeletedAt() deletedAt?: Date | null;
}
@Entity({ name: "rpsd_card" })
@DiscriminatorValue("card")
class RpsdCard extends RpsdPay {
  @Column() cardBrand!: string;
}

const ENTITIES = [RpsdNote, RpsdPlain, RpsdDoc, RpsdReview, RpsdPay, RpsdCard];

async function drain(gen: AsyncGenerator<any[]>): Promise<any[]> {
  const rows: any[] = [];
  for await (const batch of gen) rows.push(...batch);
  return rows;
}

const titles = (rows: any[]) => rows.map((row) => row.title).sort();

describe("[Integration] SQLite: em.pipe() and soft-deleted rows", () => {
  let base: EntityManager;
  let em: any;

  beforeEach(async () => {
    MetadataContext.reset();
    base = new EntityManager();
    await base.register(
      {
        type: "sqlite",
        database: ":memory:",
        entities: ENTITIES,
        synchronize: true,
        logging: false,
        namingStrategy: new SnakeNamingStrategy(),
      } as any,
      `rpsd_${Math.random().toString(36).slice(2, 10)}`,
    );
    em = base.extend(rawPipelinePlugin());

    for (const title of ["a", "b", "c", "d", "e"]) {
      await em.save(RpsdNote, { title });
    }
    await em.softDelete(RpsdNote, { title: "b" });
    await em.softDelete(RpsdNote, { title: "d" });
  });

  afterEach(async () => {
    await base.propagateShutdown();
  });

  describe("by default", () => {
    it("skips soft-deleted rows in LIMIT/OFFSET batches", async () => {
      const rows = await drain(em.pipe(RpsdNote, { batchSize: 2 }).raw());
      expect(titles(rows)).toEqual(["a", "c", "e"]);
    });

    it("skips them in keyset and binary batches", async () => {
      const keyset = await drain(
        em.pipe(RpsdNote, { orderBy: { id: "ASC" }, keyset: true, batchSize: 1 }).raw(),
      );
      expect(titles(keyset)).toEqual(["a", "c", "e"]);

      const binary = await drain(em.pipe(RpsdNote, { batchSize: 2 }).binary());
      expect(titles(binary)).toEqual(["a", "c", "e"]);
    });

    it("counts what em.count() counts", async () => {
      expect(await em.pipe(RpsdNote).count()).toBe(3);
      expect(await em.count(RpsdNote)).toBe(3);
      expect(await em.pipe(RpsdNote, { where: { title: "b" } }).count()).toBe(0);
    });

    it("leaves an entity without @DeletedAt as it was", async () => {
      await em.save(RpsdPlain, { title: "x" });
      expect(await em.pipe(RpsdPlain).count()).toBe(1);
      expect(titles(await em.pipe(RpsdPlain).collect())).toEqual(["x"]);
    });
  });

  describe("withDeleted: true", () => {
    it("reads and counts the soft-deleted rows too", async () => {
      const rows = await em.pipe(RpsdNote, { withDeleted: true }).collect();
      expect(titles(rows)).toEqual(["a", "b", "c", "d", "e"]);
      expect(await em.pipe(RpsdNote, { withDeleted: true }).count()).toBe(5);
      expect(await em.count(RpsdNote, undefined, true)).toBe(5);
    });

    it("reads only the soft-deleted rows when 'where' asks for them", async () => {
      const trash = em.pipe(RpsdNote, {
        withDeleted: true,
        where: { deletedAt: { isNull: false } },
      });
      expect(titles(await trash.collect())).toEqual(["b", "d"]);
      expect(await trash.count()).toBe(2);
    });

    it("pages them in keyset batches", async () => {
      const rows = await drain(
        em
          .pipe(RpsdNote, {
            orderBy: { id: "ASC" },
            keyset: true,
            batchSize: 2,
            withDeleted: true,
          })
          .raw(),
      );
      expect(titles(rows)).toEqual(["a", "b", "c", "d", "e"]);
    });
  });

  describe("inheritance", () => {
    it("filters a JOINED child by the @DeletedAt on the root's table", async () => {
      await em.save(RpsdReview, { docTitle: "spec", reviewer: "ann" });
      await em.save(RpsdReview, { docTitle: "plan", reviewer: "bob" });
      await em.softDelete(RpsdReview, { docTitle: "plan" });

      const live = await em.pipe(RpsdReview).collect();
      expect(live.map((row: any) => row.doc_title)).toEqual(["spec"]);
      expect(await em.pipe(RpsdReview).count()).toBe(await em.count(RpsdReview));
      expect(await em.pipe(RpsdReview, { withDeleted: true }).count()).toBe(2);
    });

    it("filters every concrete table of a TABLE_PER_CLASS root", async () => {
      await em.save(RpsdPay, { amount: 1 });
      await em.save(RpsdPay, { amount: 2 });
      await em.save(RpsdCard, { amount: 5, cardBrand: "visa" });
      await em.save(RpsdCard, { amount: 6, cardBrand: "amex" });
      await em.softDelete(RpsdPay, { amount: 2 });
      await em.softDelete(RpsdCard, { amount: 6 });

      const live = await em.pipe(RpsdPay, { orderBy: { amount: "ASC" } }).collect();
      expect(live.map((row: any) => row.amount)).toEqual([1, 5]);
      expect(await em.pipe(RpsdPay).count()).toBe(await em.count(RpsdPay));
      expect(await em.pipe(RpsdPay, { withDeleted: true }).count()).toBe(4);
    });
  });
});
