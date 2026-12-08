/**
 * toEntities() reads rows in one pass with the default deserializer: each
 * key renamed, its value cloned, the read transform applied. These pin the
 * results the earlier three steps produced (rename into a copy, deserialize,
 * transform pass), including the cases each step guarded.
 */
import "reflect-metadata";
import { Column, Entity, PrimaryGeneratedColumn } from "../../src/decorators";
import { ResultTransformer } from "../../src/core/ResultTransformer";
import { DeserializerRegistry } from "../../src/core/deserializer/DeserializerRegistry";
import { ClassTransformerDeserializer } from "../../src/core/deserializer/ClassTransformerDeserializer";
import type { Deserializer } from "../../src/core/deserializer/Deserializer";

const upper = { to: (v: string) => v, from: (v: string) => `<${String(v).toUpperCase()}>` };

@Entity()
class SpMember {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ name: "display_name", type: "varchar" })
  displayName!: string;

  @Column({ type: "boolean" })
  active!: boolean;

  /** Not in every row; the class gives it a value. */
  @Column({ type: "varchar", transformer: upper })
  tier: string = "basic";

  @Column({ type: "json" })
  settings!: { theme: string };

  /** A getter without a setter: never assigned from a row. */
  get label(): string {
    return `member ${this.id}`;
  }

  /** An arrow-function field: never assigned from a row. */
  greet = () => `hi ${this.displayName}`;
}

const transformer = new ResultTransformer();
const read = (rows: unknown[], omit?: string[]) =>
  transformer.toEntities(SpMember, { results: rows } as any, omit);

describe("ResultTransformer.toEntities single pass", () => {
  const original = DeserializerRegistry.getInstance().getDeserializer();

  afterEach(() => {
    DeserializerRegistry.getInstance().setDeserializer(original);
  });

  it("reads through the default deserializer's single pass", () => {
    const spy = jest.spyOn(ClassTransformerDeserializer.prototype, "readRows");
    read([{ id: 0, display_name: "Zed", active: 1 }]);
    expect(spy).toHaveBeenCalled();
    expect(spy.mock.results[0].value).not.toBeNull();
    spy.mockRestore();
  });

  it("renames columns to properties and applies each read transform", () => {
    const [member] = read([
      { id: 1, display_name: "Ann", active: 1, tier: "gold", settings: '{"theme":"dark"}' },
    ]);

    expect(member).toBeInstanceOf(SpMember);
    expect(member.displayName).toBe("Ann");
    expect(member).not.toHaveProperty("display_name");
    expect(member.active).toBe(true);
    expect(member.tier).toBe("<GOLD>");
    expect(member.settings).toEqual({ theme: "dark" });
  });

  it("transforms the class's own value of a column the row leaves out", () => {
    const [member] = read([{ id: 2, display_name: "Bo", active: 0 }]);

    expect(member.active).toBe(false);
    expect(member.tier).toBe("<BASIC>");
  });

  it("leaves getters and function fields alone", () => {
    const [member] = read([{ id: 3, display_name: "Cy", active: 1, label: "x", greet: "y" }]);

    expect(member.label).toBe("member 3");
    expect(member.greet()).toBe("hi Cy");
  });

  it("drops the keys in omit", () => {
    const [member] = read([{ id: 4, display_name: "Di", active: 1, __fk: 9, __rn: 1 }], ["__fk", "__rn"]);

    expect(member).not.toHaveProperty("__fk");
    expect(member).not.toHaveProperty("__rn");
    expect(member.displayName).toBe("Di");
  });

  it("copies object values instead of sharing them with the row", () => {
    const when = new Date("2026-01-02T03:04:05Z");
    const nested = { theme: "light" };
    const row = { id: 5, display_name: "Ed", active: 1, settings: nested, seenAt: when };
    const [member] = read([row]) as any[];

    expect(member.settings).toEqual(nested);
    expect(member.settings).not.toBe(nested);
    expect(member.seenAt).toEqual(when);
    expect(member.seenAt).not.toBe(when);
  });

  it("hands a registered deserializer renamed rows without the omitted keys", () => {
    const seen: unknown[] = [];
    const custom: Deserializer = {
      deserialize(cls: any, plain: any) {
        seen.push(...plain);
        return plain.map((row: object) => Object.assign(new cls(), row));
      },
    };
    DeserializerRegistry.getInstance().setDeserializer(custom);

    read([{ id: 6, display_name: "Fa", active: 1, __fk: 1 }], ["__fk"]);

    expect(seen).toEqual([{ id: 6, displayName: "Fa", active: 1 }]);
  });
});
