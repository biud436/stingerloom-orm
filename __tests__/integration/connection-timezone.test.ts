/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The `timezone` connection option on a real server (MySQL/MariaDB +
 * PostgreSQL).
 *
 * The session works in the configured zone, so a value the server makes
 * (CURRENT_TIMESTAMP) and a `Date` the application writes agree. On MySQL
 * that takes both halves: mysql2 converting with the offset and the
 * session's time_zone set to it. An offset of -03:30 is used because no
 * test server or process runs in it, so a half that is missing shows.
 *
 * PostgreSQL reads the string '+09:00' as a POSIX zone, nine hours west of
 * UTC; the session-offset test catches an offset sent that way.
 */
import "reflect-metadata";
import { getTestDrivers, type TestDriverConfig } from "./helpers/driver-config";
import { EntityManager } from "../../src/core/EntityManager";
import { Entity, Column, PrimaryGeneratedColumn } from "../../src";

@Entity({ name: "itz_event" })
class ItzEvent {
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: "timestamptz" }) at!: Date;
}

const OFFSET = "-03:30";

describe.each(getTestDrivers())(
  "[Integration] $label: the timezone connection option",
  ({ type, options }: TestDriverConfig) => {
    let em: EntityManager;
    let seq = 0;

    const register = async (overrides: Record<string, unknown>) => {
      const manager = new EntityManager();
      await manager.register(
        {
          ...options,
          entities: [ItzEvent],
          synchronize: true,
          logging: false,
          ...overrides,
        } as any,
        `itz_${type}_${++seq}`,
      );
      return manager;
    };

    beforeAll(async () => {
      em = await register({ timezone: OFFSET });
      await em.query("DELETE FROM itz_event");
    });

    afterAll(async () => {
      await em.query("DROP TABLE IF EXISTS itz_event").catch(() => undefined);
      await em.propagateShutdown({ closeConnections: true });
    });

    it("runs the session in the configured offset, with its ISO 8601 sign", async () => {
      if (type === "postgres") {
        const [row] = await em.query<{ tz: string }>("SELECT to_char(now(), 'TZH:TZM') AS tz");
        expect(row.tz).toBe(OFFSET);
      } else {
        const [row] = await em.query<{ tz: string; diff: string }>(
          "SELECT @@session.time_zone AS tz, CAST(TIMEDIFF(NOW(), UTC_TIMESTAMP()) AS CHAR) AS diff",
        );
        expect(row.tz).toBe(OFFSET);
        expect(row.diff).toBe("-03:30:00");
      }
    });

    it("reads a timestamp the server makes as the current instant", async () => {
      const [row] = await em.query<{ now: Date }>("SELECT CURRENT_TIMESTAMP AS now");
      expect(row.now).toBeInstanceOf(Date);
      expect(Math.abs(row.now.getTime() - Date.now())).toBeLessThan(60_000);
    });

    it("stores an application Date as the offset's wall time and reads it back", async () => {
      const at = new Date("2026-01-01T12:00:00.000Z");
      const saved = await em.save(ItzEvent, { at });

      const found = await em.findOne(ItzEvent, { where: { id: saved.id } });
      expect(found!.at.getTime()).toBe(at.getTime());

      const [row] = await em.query<{ wall: string }>(
        type === "postgres"
          ? `SELECT to_char("at", 'YYYY-MM-DD HH24:MI') AS wall FROM itz_event WHERE id = ${Number(saved.id)}`
          : `SELECT DATE_FORMAT(at, '%Y-%m-%d %H:%i') AS wall FROM itz_event WHERE id = ${Number(saved.id)}`,
      );
      expect(row.wall).toBe("2026-01-01 08:30");
    });

    it("keeps every pooled connection in the zone", async () => {
      const zones = await Promise.all(
        Array.from({ length: 4 }, () =>
          em.transaction(async (tx) => {
            const [row] = await tx.query<{ tz: string }>(
              type === "postgres"
                ? "SELECT to_char(now(), 'TZH:TZM') AS tz"
                : "SELECT @@session.time_zone AS tz",
            );
            return row.tz;
          }),
        ),
      );
      expect(zones).toEqual([OFFSET, OFFSET, OFFSET, OFFSET]);
    });

    if (type === "postgres") {
      it("accepts an IANA zone name", async () => {
        // Not a zone a test server defaults to, so the session's value is ours.
        const named = await register({ timezone: "America/St_Johns" });
        try {
          const [row] = await named.query<{ tz: string }>("SELECT current_setting('TimeZone') AS tz");
          expect(row.tz).toBe("America/St_Johns");
        } finally {
          await named.propagateShutdown({ closeConnections: true });
        }
      });
    }
  },
);
