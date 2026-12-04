/* eslint-disable @typescript-eslint/no-explicit-any */
import { refuseDowngradedInsertErrors } from "../../src/core/entity-manager/ignoredInsertErrors";
import { OrmError } from "../../src/errors/OrmError";
import { OrmErrorCode } from "../../src/errors/OrmErrorCode";
import { ForeignKeyViolationError } from "../../src/errors/ForeignKeyViolationError";

const sessionShowing = (warnings: Record<string, unknown>[]) =>
  ({ query: jest.fn().mockResolvedValue({ results: warnings, fields: [] }) }) as any;

const okWith = (warningStatus: number) => ({
  results: { affectedRows: 1, insertId: 0, warningStatus },
});

describe("refuseDowngradedInsertErrors", () => {
  it("sends nothing when the statement raised no warning", async () => {
    const session = sessionShowing([]);

    await refuseDowngradedInsertErrors(session, okWith(0), "insertIgnore()");

    expect(session.query).not.toHaveBeenCalled();
  });

  it("accepts the duplicate key INSERT IGNORE is sent to skip", async () => {
    const session = sessionShowing([
      { Level: "Warning", Code: 1062, Message: "Duplicate entry 'a' for key 'uq_code'" },
    ]);

    await expect(
      refuseDowngradedInsertErrors(session, okWith(1), "insertIgnore()"),
    ).resolves.toBeUndefined();
    expect(session.query).toHaveBeenCalledWith("SHOW WARNINGS");
  });

  it("accepts a note, which a plain INSERT raises in strict mode too", async () => {
    const session = sessionShowing([
      { Level: "Note", Code: 1265, Message: "Data truncated for column 'price' at row 1" },
    ]);

    await expect(
      refuseDowngradedInsertErrors(session, okWith(1), "insertIgnore()"),
    ).resolves.toBeUndefined();
  });

  it("refuses any other downgraded error, naming the call and keeping the server's errno", async () => {
    const session = sessionShowing([
      { Level: "Warning", Code: 1062, Message: "Duplicate entry 'a' for key 'uq_code'" },
      { Level: "Warning", Code: 1048, Message: "Column 'label' cannot be null" },
    ]);

    const error = await refuseDowngradedInsertErrors(session, okWith(2), "insertIgnore()").then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(OrmError);
    expect(error).toMatchObject({ code: OrmErrorCode.INVALID_QUERY });
    expect((error as Error).message).toContain("insertIgnore() was refused");
    expect((error as Error).message).toContain("Column 'label' cannot be null");
    expect((error as OrmError).cause).toMatchObject({ errno: 1048 });
  });

  it("reports a foreign key that points nowhere as a ForeignKeyViolationError", async () => {
    const session = sessionShowing([
      {
        Level: "Warning",
        Code: 1452,
        Message:
          "Cannot add or update a child row: a foreign key constraint fails (`db`.`post_tag`, CONSTRAINT `fk_tag` FOREIGN KEY (`tag_id`) REFERENCES `tag` (`id`))",
      },
    ]);

    const error = await refuseDowngradedInsertErrors(session, okWith(1), "attachRelation()").then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(ForeignKeyViolationError);
    expect(error).toMatchObject({ table: "post_tag", constraint: "fk_tag" });
  });
});
