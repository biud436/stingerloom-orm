/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A subclass that overrides a lifecycle hook and decorates it again.
 *
 * The inherited hook and the new one name the same method, so it ran twice
 * for one event: a hook that hashes a password hashed the hash.
 */
import "reflect-metadata";
import {
  AfterInsert,
  BeforeDelete,
  BeforeInsert,
  BeforeUpdate,
  Column,
  DiscriminatorValue,
  Entity,
  EntitySchema,
  Inheritance,
  PrimaryColumn,
} from "../../../src";
import { createTestConnection } from "../helpers/test-connection";

describe("[Integration/SQLite] lifecycle hooks of a subclass", () => {
  let conn: any;
  let em: any;
  let e: ReturnType<typeof declare>;
  let calls: string[] = [];

  function declare() {
    @Entity({ name: "oh_user" })
    @Inheritance({ strategy: "SINGLE_TABLE" })
    class User {
      @PrimaryColumn({ type: "int" }) id!: number;
      @Column({ type: "varchar", length: 50, nullable: true }) secret!: string;
      @BeforeInsert() hash() {
        calls.push("user.hash");
        this.secret = `user(${this.secret})`;
      }
      @BeforeInsert() stamp() {
        calls.push("user.stamp");
      }
      @BeforeUpdate() touch() {
        calls.push("user.touch");
      }
    }
    @Entity()
    @DiscriminatorValue("admin")
    class Admin extends User {
      @BeforeInsert() hash() {
        calls.push("admin.hash");
        this.secret = `admin(${this.secret})`;
      }
      @AfterInsert() @BeforeDelete() stamp() {
        calls.push("admin.stamp");
      }
    }
    @Entity()
    @DiscriminatorValue("guest")
    class Guest extends User {
      hash() {
        calls.push("guest.hash");
      }
    }
    class Bot extends User {
      hash() {
        calls.push("bot.hash");
      }
    }
    new EntitySchema({
      target: Bot,
      discriminatorValue: "bot",
      columns: {} as any,
      hooks: { beforeInsert: "hash", beforeUpdate: "hash" } as any,
    });
    return { User, Admin, Guest, Bot };
  }

  const save = async (Type: any, id: number, secret = "x") => {
    calls = [];
    return em.save(Type, Object.assign(new Type(), { id, secret }));
  };

  beforeEach(async () => {
    conn = await createTestConnection(
      { type: "sqlite", database: ":memory:", synchronize: true, logging: false } as any,
      () => {
        e = declare();
        return { entities: Object.values(e) as any[] };
      },
    );
    em = conn.em;
  });

  afterEach(() => conn?.cleanup());

  it("runs a hook once that is decorated again, at its place", async () => {
    expect(await save(e.Admin, 1)).toMatchObject({ secret: "admin(x)" });
    expect(calls).toEqual(["admin.hash", "admin.stamp", "admin.stamp"]);
  });

  it("runs it for each event it is decorated with", async () => {
    await save(e.Admin, 1);
    calls = [];
    await em.save(e.Admin, Object.assign(new e.Admin(), { id: 1, secret: "y" }));
    expect(calls).toEqual(["user.touch"]);
  });

  it("runs an override without a decorator once", async () => {
    await save(e.Guest, 1);
    expect(calls).toEqual(["guest.hash", "user.stamp"]);
  });

  it("runs a hook once that an EntitySchema names again", async () => {
    await save(e.Bot, 1);
    expect(calls).toEqual(["bot.hash", "user.stamp"]);
    await save(e.Bot, 1);
    expect(calls).toEqual(["user.touch", "bot.hash"]);
  });

  it("leaves the hooks of the parent alone", async () => {
    expect(await save(e.User, 1)).toMatchObject({ secret: "user(x)" });
    expect(calls).toEqual(["user.hash", "user.stamp"]);
  });
});
