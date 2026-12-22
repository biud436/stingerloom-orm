/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * WriteBuffer `@OneToOne` cascades on a real PostgreSQL / MySQL (MariaDB),
 * row by row and in multi-row INSERT and UPDATE statements: a target is
 * written before the row that holds its key, a counterpart after the row
 * whose key it holds, and both join columns are NOT NULL and unique.
 *
 * SQLite writes a batch group one row at a time; the behavior itself is
 * covered by __tests__/integration/sqlite/buffer-one-to-one-cascade.test.ts
 */
import "reflect-metadata";
import { Entity, Column, OneToOne, PrimaryGeneratedColumn, RelationColumn, Version } from "../../src";
import { bufferPlugin } from "../../src/core/plugin/buffer/bufferPlugin";
import { createTestConnection, dropTestTable, type TestConnectionResult } from "./helpers/test-connection";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";

const suffix = String(Date.now()).slice(-6);

describe.each(getTestDrivers())(
  "[Integration] $label: WriteBuffer @OneToOne cascade",
  ({ options }: TestDriverConfig) => {
    let conn: TestConnectionResult;
    let Member: any;
    let Profile: any;
    let Avatar: any;
    const tables = {
      avatar: `bo2o_avatar_${suffix}`,
      member: `bo2o_member_${suffix}`,
      profile: `bo2o_profile_${suffix}`,
    };

    beforeAll(async () => {
      conn = await createTestConnection(
        { ...options, synchronize: true, logging: false, plugins: [bufferPlugin()] },
        () => {
          @Entity({ name: tables.member })
          class O2OMember {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40 }) name!: string;
            @Version() version!: number;
            @OneToOne(() => O2OProfile, { cascade: true })
            @RelationColumn({ name: "profile_id", type: "int", nullable: false })
            profile!: any;
            @OneToOne(() => O2OAvatar, { inverseSide: "member", cascade: true })
            avatar!: any;
          }

          @Entity({ name: tables.profile })
          class O2OProfile {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40 }) name!: string;
          }

          @Entity({ name: tables.avatar })
          class O2OAvatar {
            @PrimaryGeneratedColumn() id!: number;
            @Column({ type: "varchar", length: 40 }) name!: string;
            @Version() version!: number;
            @OneToOne(() => O2OMember)
            @RelationColumn({ name: "member_id", type: "int", nullable: false })
            member!: any;
          }

          Member = O2OMember;
          Profile = O2OProfile;
          Avatar = O2OAvatar;
          return { entities: [O2OMember, O2OProfile, O2OAvatar] };
        },
      );
    }, 60000);

    afterAll(async () => {
      for (const table of Object.values(tables)) {
        try {
          await dropTestTable(table);
        } catch {
          // ignore
        }
      }
      if (conn) await conn.cleanup();
    });

    const make = (Class: any, values: Record<string, unknown>): any =>
      Object.assign(new Class(), values);

    it.each([
      ["row by row", {}],
      ["batched", { batchInsert: true, batchUpdate: true }],
    ])("writes both sides, replaces them, and removes them (%s)", async (_how, bufferOptions) => {
      const buf = conn.em.buffer(bufferOptions);
      const members = ["a", "b", "c"].map((name) =>
        make(Member, {
          name,
          profile: make(Profile, { name: `profile ${name}` }),
          avatar: make(Avatar, { name: `avatar ${name}` }),
        }),
      );
      for (const member of members) buf.persist(member);

      expect(await buf.flush()).toEqual({ inserts: 9, updates: 0, deletes: 0 });

      const [a, b, c] = members;
      const read = async (): Promise<any[]> => {
        const found: any[] = await conn.em.find(Member, {
          relations: ["profile", "avatar"],
          orderBy: { name: "ASC" },
        } as any);
        return found.map((m) => [m.name, m.version, m.profile?.name, m.avatar?.name, m.avatar?.version]);
      };
      expect(await read()).toEqual([
        ["a", 1, "profile a", "avatar a", 1],
        ["b", 1, "profile b", "avatar b", 1],
        ["c", 1, "profile c", "avatar c", 1],
      ]);

      // A new target for loaded rows, one of them changed otherwise too.
      const replaced = a.profile;
      a.profile = make(Profile, { name: "new a" });
      b.profile = make(Profile, { name: "new b" });
      b.name = "b2";

      expect(await buf.flush()).toEqual({ inserts: 2, updates: 2, deletes: 0 });
      expect(await read()).toEqual([
        ["a", 2, "new a", "avatar a", 1],
        ["b2", 2, "new b", "avatar b", 1],
        ["c", 1, "profile c", "avatar c", 1],
      ]);

      const { profile, avatar } = c;
      buf.remove(c);
      await buf.flush();

      expect((await read()).map(([name]) => name)).toEqual(["a", "b2"]);
      expect(await buf.findOne(Profile, { where: { id: profile.id } } as any)).toBeNull();
      expect(await buf.findOne(Avatar, { where: { id: avatar.id } } as any)).toBeNull();
      expect(await buf.findOne(Profile, { where: { id: replaced.id } } as any)).toBe(replaced);

      buf.remove(a).remove(b);
      await buf.flush();
      expect(await read()).toEqual([]);
    });
  },
);
