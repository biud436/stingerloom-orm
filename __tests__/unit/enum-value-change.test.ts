import {
  enumValueChange,
  mergeEnumValues,
  valueAfter,
} from "../../src/core/generators/enumValueChange";

describe("enumValueChange", () => {
  it("places each new value before the next one the type has", () => {
    expect(
      enumValueChange("size", ["tiny", "small", "medium", "large", "huge"], ["small", "large"]),
    ).toEqual({
      enumName: "size",
      addValues: ["tiny", "medium", "huge"],
      addBefore: { tiny: "small", medium: "large" },
      removeValues: [],
      isNew: false,
    });
  });

  it("has no addBefore when every value goes to the end", () => {
    expect(enumValueChange("size", ["a", "b"], ["a", "z"])).toEqual({
      enumName: "size",
      addValues: ["b"],
      removeValues: ["z"],
      isNew: false,
    });
  });

  it("does not take a member every object has for a place", () => {
    const change = enumValueChange("t", ["first", "a", "constructor"], ["a"]);
    expect(valueAfter(change, "first")).toBe("a");
    expect(valueAfter(change, "constructor")).toBeUndefined();
  });
});

describe("mergeEnumValues", () => {
  it.each([
    [["x", "y"], ["w", "x", "z"], ["w", "x", "y", "z"]],
    [["x", "y"], ["x", "y"], ["x", "y"]],
    [["a", "b"], ["b", "a"], ["a", "b"]],
    [["a", "d"], ["b", "c", "d"], ["a", "b", "c", "d"]],
  ])("%j and %j", (first, second, merged) => {
    expect(mergeEnumValues(first, second)).toEqual(merged);
  });
});
