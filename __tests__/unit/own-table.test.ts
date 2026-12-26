import { onOwnTable, takesOwnTable } from "../../src/core/entity-manager/own-table";

describe("the delete an own-table scope names", () => {
  class Animal {}
  class Dog extends Animal {}

  it("is the first one of the named class", async () => {
    await onOwnTable(Animal, async () => {
      expect(takesOwnTable(Dog)).toBe(false);
      await Promise.resolve();
      expect(takesOwnTable(Animal)).toBe(true);
      // A hook or cascade of that delete.
      expect(takesOwnTable(Animal)).toBe(false);
    });
    expect(takesOwnTable(Animal)).toBe(false);
  });

  it("is kept apart from one named inside it", () => {
    onOwnTable(Animal, () => {
      onOwnTable(Dog, () => expect(takesOwnTable(Dog)).toBe(true));
      expect(takesOwnTable(Animal)).toBe(true);
    });
  });
});
