import type { ConstraintIR } from "../SchemaIR";

/** What a `CREATE TABLE` statement says that no PRAGMA of SQLite reports. */
export interface SqliteTableClauses {
  checks: ConstraintIR[];
  /** Collation by column name in lower case, as SQLite compares names. */
  collations: Map<string, string>;
  /** The columns of each foreign key that is checked at COMMIT, in lower case. */
  deferredKeys: string[][];
  withoutRowid: boolean;
  autoincrement: boolean;
}

interface Token {
  text: string;
  start: number;
  end: number;
  /** 1 between the table's own parentheses. A parenthesis has the depth around it. */
  depth: number;
}

/** A comment, a string, a quoted name, a word, or any other character. */
const TOKEN =
  /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|(?:[\w$]|[^\x00-\x7f])+|\S/g;

const TABLE_CONSTRAINT = new Set(["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN"]);

/** Reads the statement `sqlite_master` keeps for a table. */
export function readSqliteTableSql(statement: string): SqliteTableClauses {
  const result: SqliteTableClauses = {
    checks: [],
    collations: new Map(),
    deferredKeys: [],
    withoutRowid: isWithoutRowid(statement),
    autoincrement: false,
  };
  for (const definition of definitionsOf(statement)) {
    // A quoted name keeps its quotes here, so it is never taken for a keyword.
    const word = (i: number) => definition[i]?.text.toUpperCase();
    const closing = (from: number) =>
      definition.findIndex((token, i) => i > from && token.depth === 1 && token.text === ")");
    const column = TABLE_CONSTRAINT.has(word(0)) ? undefined : nameOf(definition[0]);

    definition.forEach((token, i) => {
      if (token.depth !== 1) return;
      if (word(i) === "CHECK" && word(i + 1) === "(") {
        const end = closing(i + 1);
        if (end < 0) return;
        const expression = statement.slice(definition[i + 1].start, definition[end].end);
        const check: ConstraintIR = {
          definition: `CHECK ${expression.replace(TOKEN, (text) => (isComment(text) ? " " : text))}`,
        };
        if (word(i - 2) === "CONSTRAINT") check.name = nameOf(definition[i - 1]);
        result.checks.push(check);
      } else if (word(i) === "AUTOINCREMENT") {
        result.autoincrement = true;
      } else if (column && word(i) === "COLLATE" && definition[i + 1]) {
        result.collations.set(column.toLowerCase(), nameOf(definition[i + 1]));
      } else if (
        // Every other spelling is checked at the end of the statement.
        word(i) === "DEFERRED" &&
        word(i - 1) === "INITIALLY" &&
        word(i - 2) === "DEFERRABLE" &&
        word(i - 3) !== "NOT"
      ) {
        const open = definition.findIndex((t) => t.text === "(");
        const columns = column
          ? [column]
          : definition.slice(open + 1, closing(open)).filter((t) => t.text !== ",").map(nameOf);
        result.deferredKeys.push(columns.map((name) => name.toLowerCase()));
      }
    });
  }
  return result;
}

/** Whether the options after the table's parentheses include `WITHOUT ROWID`. */
function isWithoutRowid(statement: string): boolean {
  let depth = 0;
  let options: string[] = [];
  for (const [text] of statement.matchAll(TOKEN)) {
    if (isComment(text)) continue;
    if (text === "(") depth++;
    else if (text === ")") {
      depth--;
      options = [];
    } else if (depth === 0) options.push(text.toUpperCase());
  }
  return options.some((word, i) => word === "WITHOUT" && options[i + 1] === "ROWID");
}

/** The column and constraint definitions between the table's parentheses. */
function definitionsOf(statement: string): Token[][] {
  const definitions: Token[][] = [[]];
  let depth = 0;
  for (const match of statement.matchAll(TOKEN)) {
    const [text] = match;
    if (isComment(text)) continue;
    if (text === ")") depth--;
    if (depth === 1 && text === ",") definitions.push([]);
    else if (depth > 0) {
      definitions[definitions.length - 1].push({
        text,
        start: match.index,
        end: match.index + text.length,
        depth,
      });
    }
    if (text === "(") depth++;
  }
  return definitions.filter((definition) => definition.length > 0);
}

function isComment(text: string): boolean {
  return text.startsWith("--") || text.startsWith("/*");
}

function nameOf({ text }: Token): string {
  const quote = text[0];
  if (quote === "[") return text.slice(1, -1);
  if (quote !== '"' && quote !== "`" && quote !== "'") return text;
  return text.slice(1, -1).split(quote + quote).join(quote);
}
