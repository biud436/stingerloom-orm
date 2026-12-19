/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The write buffer lazily loads both sides of a `@OneToOne` whose join
 * column is declared with `@RelationColumn` (SQLite :memory:).
 *
 * The lazy proxy read the join column from the deprecated `joinColumn`
 * option only, so a `@RelationColumn` OneToOne got no proxy: on a loaded
 * entity and on a `getReference()` stub, `await profile.user` and
 * `await user.profile` resolved to undefined.
 *
 * Runs only under INTEGRATION_TEST=true (see jest.config.js).
 */
import "reflect-metadata";
import { Column, Entity, OneToOne, PrimaryGeneratedColumn, RelationColumn } from "../../../src";
import type { Relation } from "../../../src";
import { bufferPlugin } from "../../../src/core/plugin/buffer/bufferPlugin";
import type { WriteBuffer } from "../../../src/core/plugin/buffer/WriteBuffer";
import { EntityManager } from "../../../src/core/EntityManager";

@Entity({ name: "blo_user" })
class User {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 20 }) name!: string;
  @OneToOne(() => Profile, { inverseSide: "user" } as any) profile?: Relation<Profile>;
}

@Entity({ name: "blo_profile" })
class Profile {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "varchar", length: 20 }) bio!: string;
  @OneToOne(() => User)
  @RelationColumn({ name: "user_ref", type: "int", nullable: true } as any)
  user?: Relation<User> | null;
}

/** The join column is also a declared @Column. */
@Entity({ name: "blo_desk" })
class Desk {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "int", name: "owner_ref", nullable: true } as any) ownerRef!: number | null;
  @OneToOne(() => User) @RelationColumn({ name: "owner_ref" } as any) owner?: Relation<User> | null;
}

describe("[Integration] SQLite: WriteBuffer lazy OneToOne", () => {
  let em: EntityManager;

  beforeAll(async () => {
    em = new EntityManager();
    await em.register({
      type: "sqlite",
      database: ":memory:",
      entities: [User, Profile, Desk],
      synchronize: true,
      logging: false,
      plugins: [bufferPlugin()],
    } as any);
    // Profile and desk ids differ from the user ids they hold.
    await em.query(`INSERT INTO blo_user (id, name) VALUES (1, 'u1'), (2, 'u2'), (3, 'u3')`);
    await em.query(`INSERT INTO blo_profile (id, bio, user_ref) VALUES (1, 'of-u3', 3), (2, 'none', NULL)`);
    await em.query(`INSERT INTO blo_desk (id, owner_ref) VALUES (1, 2)`);
  });

  afterAll(async () => {
    await em.propagateShutdown({ closeConnections: true } as any);
  });

  const buffer = (): WriteBuffer => (em as any).buffer();

  it("loads the owning side of a loaded entity", async () => {
    const profile: any = await buffer().findOne(Profile, { where: { id: 1 } } as any);
    expect((await profile.user)?.name).toBe("u3");
  });

  it("loads the inverse side of a loaded entity", async () => {
    const user: any = await buffer().findOne(User, { where: { id: 3 } } as any);
    expect((await user.profile)?.bio).toBe("of-u3");
  });

  it("loads both sides from a reference", async () => {
    const buf = buffer();
    expect((await (buf.getReference(Profile, 1) as any).user)?.name).toBe("u3");
    expect((await (buf.getReference(User, 3) as any).profile)?.bio).toBe("of-u3");
  });

  it("loads the owning side when the join column is a declared @Column", async () => {
    const buf = buffer();
    const desk: any = await buf.findOne(Desk, { where: { id: 1 } } as any);
    expect((await desk.owner)?.name).toBe("u2");
    expect((await (buf.getReference(Desk, 1) as any).owner)?.name).toBe("u2");
  });

  it("resolves to the tracked instance of the related row", async () => {
    const buf = buffer();
    const user = await buf.findOne(User, { where: { id: 3 } } as any);
    const profile: any = await buf.findOne(Profile, { where: { id: 1 } } as any);
    expect(await profile.user).toBe(user);
  });

  it("resolves to undefined when there is no related row", async () => {
    const buf = buffer();
    const orphan: any = await buf.findOne(Profile, { where: { id: 2 } } as any);
    expect(await orphan.user).toBeUndefined();
    const lonely: any = await buf.findOne(User, { where: { id: 1 } } as any);
    expect(await lonely.profile).toBeUndefined();
  });
});
