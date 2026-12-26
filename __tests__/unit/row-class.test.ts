import "reflect-metadata";
import { Column, Entity, Inheritance, PrimaryColumn } from "../../src";
import { rowClassOf, rowRunsOf } from "../../src/core/rowClass";

@Entity({ name: "rc_animal" })
@Inheritance({ strategy: "SINGLE_TABLE" })
class Animal {
  @PrimaryColumn({ type: "int" })
  id!: number;
}

@Entity()
class Dog extends Animal {
  @Column({ type: "int", nullable: true })
  barks!: number;
}

@Entity()
class Cat extends Animal {}

@Entity()
class GuideDog extends Dog {}

/** No entity of its own. */
class Puppy extends Dog {}

@Entity({ name: "rc_robot_dog" })
@Inheritance({ strategy: "JOINED" })
class RobotDog extends Dog {}

@Entity({ name: "rc_note" })
class Note {
  @PrimaryColumn({ type: "int" })
  id!: number;
}

@Entity({ name: "rc_memo" })
class Memo extends Note {}

describe("rowClassOf", () => {
  it("gives the class of a subclass object, at any depth", () => {
    expect(rowClassOf(Animal, new Dog())).toBe(Dog);
    expect(rowClassOf(Animal, new GuideDog())).toBe(GuideDog);
    expect(rowClassOf(Dog, new GuideDog())).toBe(GuideDog);
  });

  it("gives the nearest entity for a class that is none itself", () => {
    expect(rowClassOf(Animal, new Puppy())).toBe(Dog);
    expect(rowClassOf(Dog, new Puppy())).toBe(Dog);
  });

  it("keeps the declared class for a plain object, a parent and a sibling", () => {
    expect(rowClassOf(Animal, { id: 1 })).toBe(Animal);
    expect(rowClassOf(Animal, Object.create(null))).toBe(Animal);
    expect(rowClassOf(Dog, new Animal())).toBe(Dog);
    expect(rowClassOf(Cat, new Dog())).toBe(Cat);
    expect(rowClassOf(Animal, null)).toBe(Animal);
    expect(rowClassOf(Animal, 7)).toBe(Animal);
  });

  it("keeps the declared class without @Inheritance, or across two hierarchies", () => {
    expect(rowClassOf(Note, new Memo())).toBe(Note);
    expect(rowClassOf(Animal, new RobotDog())).toBe(Animal);
  });
});

describe("rowRunsOf", () => {
  it("splits the rows where the class changes and keeps their order", () => {
    const rows = [new Dog(), new Dog(), { id: 3 }, new Dog(), new Cat()];
    const runs = rowRunsOf(Animal, rows);
    expect(runs.map((run) => run.rowClass)).toEqual([Dog, Animal, Dog, Cat]);
    expect(runs.flatMap((run) => run.rows)).toEqual(rows);
  });

  it("gives no run for no row", () => {
    expect(rowRunsOf(Animal, [])).toEqual([]);
  });
});
