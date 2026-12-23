/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A child can name one parent while another parent holds it: its own relation
 * was set, and then the row was put into a collection or the inverse side of
 * a `@OneToOne` elsewhere. The cascade of the holder writes its key last, so
 * the holder keeps the child, whatever is stored, new, tracked or queued. The
 * child's relation then names the holder too.
 */
import "reflect-metadata";
import { createTestConnection, type TestConnectionResult } from "../helpers/test-connection";
import {
  Column,
  Entity,
  ManyToOne,
  OneToMany,
  OneToOne,
  PrimaryGeneratedColumn,
  RelationColumn,
} from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import { getScannerInstance } from "../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../src/scanner";

const stamp = Date.now();
const tables = {
  comment: `buf2p_comment_${stamp}`,
  cover: `buf2p_cover_${stamp}`,
  post: `buf2p_post_${stamp}`,
};

describe("[Integration] SQLite: write buffer, a child two parents are stated for", () => {
  let conn: TestConnectionResult;
  let Post: any;
  let Comment: any;
  let Cover: any;

  beforeAll(async () => {
    conn = await createTestConnection(
      { type: "sqlite", database: ":memory:", synchronize: true, logging: false, plugins: [bufferPlugin()] },
      () => {
        getScannerInstance(ColumnScanner).clear();
        @Entity({ name: tables.post })
        class PostEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @OneToMany(() => CommentEntity, { mappedBy: "post", cascade: true }) comments!: any[];
          @OneToOne(() => CoverEntity, { inverseSide: "post", cascade: true }) cover!: any;
        }

        @Entity({ name: tables.comment })
        class CommentEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @ManyToOne(() => PostEntity, (p) => p.comments)
          @RelationColumn({ name: "post_id", type: "int", nullable: true })
          post!: any;
        }

        @Entity({ name: tables.cover })
        class CoverEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() name!: string;
          @OneToOne(() => PostEntity, { unique: false })
          @RelationColumn({ name: "post_id", type: "int", nullable: true })
          post!: any;
        }

        Post = PostEntity;
        Comment = CommentEntity;
        Cover = CoverEntity;
        return { entities: [PostEntity, CommentEntity, CoverEntity] };
      },
    );
  });

  afterAll(async () => conn.cleanup());

  const make = (Class: any, values: Record<string, unknown>): any => Object.assign(new Class(), values);

  const cases = (["comments", "cover"] as const).flatMap((side) =>
    (["tracked", "queued"] as const).flatMap((child) =>
      (["stored", "new"] as const).map((named) => [side, child, named] as const),
    ),
  );

  describe.each([["row by row", {}], ["batched", { batchInsert: true, batchUpdate: true }]])("%s", (_how, options) => {
    it.each(cases)("%s: a %s child that names a %s post goes to the post that holds it", async (side, state, namedIs) => {
      const buf = conn.em.buffer(options);
      const child = make(side === "cover" ? Cover : Comment, { name: "child" });
      const named = make(Post, { name: "named" });
      if (state === "tracked") buf.persist(child);
      if (namedIs === "stored") buf.persist(named);
      await buf.flush();

      child.post = named;
      const holder = make(Post, { name: "holder", [side]: side === "cover" ? child : [child] });
      if (namedIs === "new") buf.persist(named);
      buf.persist(holder);
      if (state === "queued") buf.persist(child);
      await buf.flush();

      const table = side === "cover" ? tables.cover : tables.comment;
      const stored = (await conn.em.query(`SELECT "post_id" AS "post" FROM "${table}" WHERE "id" = ${child.id}`)) as any[];
      expect(stored).toEqual([{ post: holder.id }]);
      expect((await child.post)?.id).toBe(holder.id);
      expect(await buf.flush()).toEqual({ inserts: 0, updates: 0, deletes: 0 });
    });
  });
});
