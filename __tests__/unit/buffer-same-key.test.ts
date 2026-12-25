import { holdsSameKey } from "../../src/core/plugin/buffer/BufferStrategy";

class Hidden {
  #value: number;
  constructor(value: number) {
    this.#value = value;
  }
  get value(): number {
    return this.#value;
  }
}

describe("holdsSameKey()", () => {
  it.each([
    ["a bigint as text and as a number", "7", 7],
    ["a bigint as text and as a BigInt", "9007199254740993", 9007199254740993n],
    ["two Buffers with the same bytes", Buffer.from([1, 2]), Buffer.from([1, 2])],
    ["two dates at the same instant", new Date(5), new Date(5)],
    ["two objects with the same values", { region: 1 }, { region: 1 }],
    ["null twice", null, null],
  ])("takes %s for one key", (_name, held, key) => {
    expect(holdsSameKey(held, key)).toBe(true);
  });

  it.each([
    ["two numbers", 7, 8],
    ["two Buffers", Buffer.from([1, 2]), Buffer.from([1, 3])],
    ["two objects", { region: 1 }, { region: 2 }],
    ["two objects with private state", new Hidden(1), new Hidden(2)],
    ["a key and null", 7, null],
    ["no key and null", undefined, null],
    ["null and the text of it", null, "null"],
  ])("tells %s apart", (_name, held, key) => {
    expect(holdsSameKey(held, key)).toBe(false);
  });
});
