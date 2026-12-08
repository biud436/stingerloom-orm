/**
 * SQLite In-Memory: boot warning for a TABLE_PER_CLASS root with an
 * auto-increment primary key.
 *
 * Each concrete TPC table numbers its own rows, so two subtypes can hold the
 * same key. The ORM keeps the key as declared and warns once at boot.
 */

import "reflect-metadata";
import {
  createTestConnection,
  type TestConnectionResult,
} from "../../helpers/test-connection";
import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  Inheritance,
  DiscriminatorColumn,
  DiscriminatorValue,
} from "../../../../src";
import { Logger } from "../../../../src/utils/Logger";
import { getScannerInstance } from "../../../../src/scanner/ScannerContainer";
import { ColumnScanner } from "../../../../src/scanner";

function clearScanners(): void {
  getScannerInstance(ColumnScanner).clear();
}

const isTpcKeyWarning = (line: string) =>
  line.includes(" WARN ") && line.includes("uses an auto-increment primary key");

describe("[Integration] SQLite: TPC auto-increment key boot warning", () => {
  let conn: TestConnectionResult | undefined;
  let lines: string[];

  beforeEach(() => {
    lines = [];
    Logger.setOutput((line) => lines.push(line));
  });

  afterEach(async () => {
    await conn?.cleanup();
    conn = undefined;
    Logger.reset();
  });

  it("warns once for a TPC root with subclasses and an auto-increment key", async () => {
    let Payment: any;
    let CardPayment: any;
    conn = await createTestConnection(
      { type: "sqlite", database: ":memory:", synchronize: true, logging: false },
      () => {
        clearScanners();

        @Entity({ name: "tpc_warn_inc_pay" })
        @Inheritance({ strategy: "TABLE_PER_CLASS" })
        @DiscriminatorColumn({ name: "dtype", type: "varchar", length: 50 })
        class PaymentEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() amount!: number;
        }

        @Entity({ name: "tpc_warn_inc_card" })
        @DiscriminatorValue("card")
        class CardPaymentEntity extends PaymentEntity {
          @Column() cardNumber!: string;
        }

        @Entity({ name: "tpc_warn_inc_bank" })
        @DiscriminatorValue("bank")
        class BankPaymentEntity extends PaymentEntity {
          @Column() bankCode!: string;
        }

        Payment = PaymentEntity;
        CardPayment = CardPaymentEntity;
        return {
          entities: [PaymentEntity, CardPaymentEntity, BankPaymentEntity],
        };
      },
    );

    const warnings = lines.filter(isTpcKeyWarning);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(`"${Payment.name}"`);
    expect(warnings[0]).toContain(`("id")`);
    expect(warnings[0]).toContain(`@PrimaryGeneratedColumn("uuid")`);

    // The key is unchanged: each subtype still numbers its own rows.
    const saved = await conn.em.save(CardPayment, { amount: 1, cardNumber: "c" });
    expect((saved as any).id).toBe(1);
  });

  it("does not warn for a TPC root with a UUID key", async () => {
    conn = await createTestConnection(
      { type: "sqlite", database: ":memory:", synchronize: true, logging: false },
      () => {
        clearScanners();

        @Entity({ name: "tpc_warn_uuid_pay" })
        @Inheritance({ strategy: "TABLE_PER_CLASS" })
        @DiscriminatorColumn({ name: "dtype", type: "varchar", length: 50 })
        class PaymentEntity {
          @PrimaryGeneratedColumn("uuid-v7") id!: string;
          @Column() amount!: number;
        }

        @Entity({ name: "tpc_warn_uuid_card" })
        @DiscriminatorValue("card")
        class CardPaymentEntity extends PaymentEntity {
          @Column() cardNumber!: string;
        }

        return { entities: [PaymentEntity, CardPaymentEntity] };
      },
    );

    expect(lines.filter(isTpcKeyWarning)).toHaveLength(0);
  });

  it("does not warn for a SINGLE_TABLE root with an auto-increment key", async () => {
    conn = await createTestConnection(
      { type: "sqlite", database: ":memory:", synchronize: true, logging: false },
      () => {
        clearScanners();

        @Entity({ name: "sti_warn_inc_pay" })
        @Inheritance({ strategy: "SINGLE_TABLE" })
        @DiscriminatorColumn({ name: "dtype", type: "varchar", length: 50 })
        class PaymentEntity {
          @PrimaryGeneratedColumn() id!: number;
          @Column() amount!: number;
        }

        @Entity({ name: "sti_warn_inc_pay" })
        @DiscriminatorValue("card")
        class CardPaymentEntity extends PaymentEntity {
          @Column({ nullable: true }) cardNumber?: string;
        }

        return { entities: [PaymentEntity, CardPaymentEntity] };
      },
    );

    expect(lines.filter(isTpcKeyWarning)).toHaveLength(0);
  });
});
