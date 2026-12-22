/**
 * The write buffer's flush order over an owning `@OneToOne` whose join column
 * is declared with `@RelationColumn`. Only the deprecated `joinColumn` option
 * was read, so such a row could be inserted before its target and deleted
 * after it, depending on the registration order.
 */
import "reflect-metadata";
import { Entity, ManyToOne, OneToOne, PrimaryGeneratedColumn, RelationColumn } from "../../src";
import { topologicalSort } from "../../src/core/plugin/buffer/DependencyGraph";

describe("write buffer dependency graph over @OneToOne", () => {
  it("orders the owning side after its target, and ignores the inverse side", () => {
    @Entity()
    class GraphHolder {
      @PrimaryGeneratedColumn() id!: number;
      @OneToOne(() => GraphBadge)
      @RelationColumn({ name: "badge_id", type: "int" })
      badge!: any;
    }
    @Entity()
    class GraphBadge {
      @PrimaryGeneratedColumn() id!: number;
      @OneToOne(() => GraphHolder, { inverseSide: "badge" })
      holder!: any;
    }

    expect(topologicalSort([GraphHolder, GraphBadge])).toEqual([GraphBadge, GraphHolder]);
  });

  it("leaves out a OneToOne that would close a cycle, keeping the other order", () => {
    @Entity()
    class GraphBook {
      @PrimaryGeneratedColumn() id!: number;
      @ManyToOne(() => GraphAuthor, (a: any) => a.id)
      @RelationColumn({ name: "author_id", type: "int" })
      author!: any;
    }
    @Entity()
    class GraphAuthor {
      @PrimaryGeneratedColumn() id!: number;
      @OneToOne(() => GraphBook)
      @RelationColumn({ name: "favorite_id", type: "int", nullable: true })
      favorite!: any;
    }

    expect(topologicalSort([GraphBook, GraphAuthor])).toEqual([GraphAuthor, GraphBook]);
  });
});
