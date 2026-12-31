import { catalogName, fitGeneratedIndexName } from "../../core/generators/catalogName";
import { DefaultNamingStrategy } from "../../core/generators/NamingStrategy";
import type { IndexIR, TableIR } from "../SchemaIR";
import type { IntrospectionDialect } from "../TypeMapper";

const strategy = new DefaultNamingStrategy();

/**
 * Tells which indexes can be declared on their property. Such an index is
 * created under the name the ORM generates, and that name may be taken:
 * `INDEX_order_item_status` stands for `status` of `order_item` and for
 * `item_status` of `order`. The second of the two would not be created.
 */
export class IndexNaming {
  private readonly byName = new Map<string, Set<IndexIR>>();

  constructor(
    tables: Iterable<TableIR>,
    private readonly dialect: IntrospectionDialect,
  ) {
    for (const table of tables) {
      for (const index of table.indexes) {
        this.add(table.name, index.name, index);
        const generated = this.generatedName(table.name, index);
        if (generated !== undefined) this.add(table.name, generated, index);
      }
    }
  }

  /** Whether `index`, an index of `table`, is on one column and its generated name is no other's. */
  fitsProperty(table: string, index: IndexIR): boolean {
    const generated = this.generatedName(table, index);
    if (generated === undefined) return false;
    const holders = this.byName.get(this.key(table, generated));
    return !holders || [...holders].every((holder) => holder === index);
  }

  private generatedName(table: string, index: IndexIR): string | undefined {
    if (index.unique || index.columns.length !== 1 || index.unsupported.length > 0) return undefined;
    return fitGeneratedIndexName(strategy.indexName(table, index.columns[0]), this.dialect);
  }

  private add(table: string, name: string, index: IndexIR): void {
    const key = this.key(table, name);
    const holders = this.byName.get(key);
    if (holders) holders.add(index);
    else this.byName.set(key, new Set([index]));
  }

  /** MySQL and MariaDB keep index names apart by table, the others by schema. */
  private key(table: string, name: string): string {
    return JSON.stringify([this.dialect === "mysql" ? table : "", catalogName(name, this.dialect)]);
  }
}
