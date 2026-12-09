/**
 * The batch INSERT behind `saveMany` fires the insert lifecycle for every
 * item, in the order `save()` does: the entity's hooks, then the `em.on()`
 * listeners, then the subscribers, before the INSERT and again after it.
 * Each of the three runs only when it exists, and one existing must not
 * depend on the others.
 */
import "reflect-metadata";
import { AfterInsert, BeforeInsert, Column, Entity, PrimaryGeneratedColumn } from "../../../src";
import { createTestEntityManager } from "../../../src/testing/createTestEntityManager";
import { EntityManager } from "../../../src/core/EntityManager";
import type { EntitySubscriber, InsertEvent } from "../../../src/core/EntitySubscriber";

const calls: string[] = [];

@Entity({ name: "smbl_hooked" })
class SmblHooked {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: "varchar", length: 40 })
  name!: string;

  @BeforeInsert()
  markBefore() {
    calls.push(`hook:before:${this.name}`);
  }

  @AfterInsert()
  markAfter() {
    calls.push(`hook:after:${this.name}`);
  }
}

/** No hooks: only a subscriber listens to it. */
@Entity({ name: "smbl_plain" })
class SmblPlain {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ type: "varchar", length: 40 })
  name!: string;
}

describe("[Integration] SQLite: saveMany batch INSERT lifecycle", () => {
  let em: EntityManager;

  beforeAll(async () => {
    em = await createTestEntityManager({ entities: [SmblHooked, SmblPlain] });
  });

  afterAll(async () => {
    await (em as unknown as { destroy?: () => Promise<void> }).destroy?.();
  });

  beforeEach(() => {
    calls.length = 0;
  });

  it("runs hooks, listeners and subscribers per item, before and after the INSERT", async () => {
    const onBefore = (payload: { data: unknown }) => {
      calls.push(`listener:before:${(payload.data as SmblHooked).name}`);
    };
    const onAfter = (payload: { data: unknown }) => {
      calls.push(`listener:after:${(payload.data as SmblHooked).name}`);
    };
    const subscriber: EntitySubscriber<SmblHooked> = {
      listenTo: () => SmblHooked,
      beforeInsert: (event: InsertEvent<SmblHooked>) => {
        calls.push(`subscriber:before:${event.entity.name}`);
      },
      afterInsert: (event: InsertEvent<SmblHooked>) => {
        calls.push(`subscriber:after:${event.entity.name}`);
      },
    };
    em.on("beforeInsert", onBefore);
    em.on("afterInsert", onAfter);
    em.addSubscriber(subscriber);
    try {
      // Hooks are methods of the instance being saved.
      const items = ["a", "b"].map((name) => Object.assign(new SmblHooked(), { name }));
      await em.saveMany(SmblHooked, items);

      expect(calls).toEqual([
        "hook:before:a",
        "listener:before:a",
        "subscriber:before:a",
        "hook:before:b",
        "listener:before:b",
        "subscriber:before:b",
        "hook:after:a",
        "listener:after:a",
        "subscriber:after:a",
        "hook:after:b",
        "listener:after:b",
        "subscriber:after:b",
      ]);
    } finally {
      em.off("beforeInsert", onBefore);
      em.off("afterInsert", onAfter);
      em.removeSubscriber(subscriber);
    }
  });

  it("runs a subscriber for an entity that has no hooks and no listeners", async () => {
    const subscriber: EntitySubscriber<SmblPlain> = {
      listenTo: () => SmblPlain,
      afterInsert: (event: InsertEvent<SmblPlain>) => {
        calls.push(`subscriber:after:${event.entity.name}`);
      },
    };
    em.addSubscriber(subscriber);
    try {
      await em.saveMany(SmblPlain, [{ name: "x" }, { name: "y" }]);
      expect(calls).toEqual(["subscriber:after:x", "subscriber:after:y"]);
    } finally {
      em.removeSubscriber(subscriber);
    }
  });
});
