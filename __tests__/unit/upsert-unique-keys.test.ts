/**
 * Which declared unique key can decide a MySQL / MariaDB upsert in place of
 * its conflict target. The warning it drives is pinned against a real server
 * by `__tests__/integration/upsert-mysql-conflict-target.test.ts`.
 */
import "reflect-metadata";
import {
  declaredUniqueKeys,
  uniqueKeyOutsideTarget,
} from "../../src/core/entity-manager/upsertUniqueKeys";
import { UniqueIndex } from "../../src/decorators/UniqueIndex";
import type { ColumnMetadata } from "../../src/scanner/ColumnScanner";

const column = (name: string, primary = false): ColumnMetadata =>
  ({ name, propertyKey: name, options: { primary } }) as unknown as ColumnMetadata;

describe("declaredUniqueKeys", () => {
  it("lists the primary key, then each @UniqueIndex as column names", () => {
    @UniqueIndex(["slug"])
    @UniqueIndex(["tenantId", "email"])
    class Member {}

    const keys = declaredUniqueKeys(
      Member,
      [column("id", true), column("slug"), column("tenant_id"), column("email")],
      new Map([["tenantId", "tenant_id"]]),
    );

    // Decorators apply bottom-up, so the lower @UniqueIndex comes first.
    expect(keys).toEqual([["id"], ["tenant_id", "email"], ["slug"]]);
  });

  it("is empty for an entity without a primary key or unique index", () => {
    class Plain {}
    expect(declaredUniqueKeys(Plain, [column("name")], new Map())).toEqual([]);
  });
});

describe("uniqueKeyOutsideTarget", () => {
  const keys = [["id"], ["slug"], ["email"]];

  it("finds a written key the target does not cover", () => {
    expect(uniqueKeyOutsideTarget(keys, ["slug"], new Set(["slug", "email", "name"]))).toEqual(["email"]);
  });

  it("counts the primary key when the row writes it", () => {
    expect(uniqueKeyOutsideTarget([["id"], ["slug"]], ["slug"], new Set(["id", "slug"]))).toEqual(["id"]);
  });

  it("ignores a key the row does not write, such as an auto-increment primary key", () => {
    expect(uniqueKeyOutsideTarget([["id"], ["slug"]], ["slug"], new Set(["slug", "name"]))).toBeUndefined();
  });

  it("ignores a key that contains the whole target", () => {
    expect(
      uniqueKeyOutsideTarget([["slug", "lang"]], ["slug"], new Set(["slug", "lang"])),
    ).toBeUndefined();
  });

  it("finds a key that holds only part of a composite target", () => {
    expect(
      uniqueKeyOutsideTarget([["slug", "lang"], ["slug"]], ["slug", "lang"], new Set(["slug", "lang"])),
    ).toEqual(["slug"]);
  });
});
