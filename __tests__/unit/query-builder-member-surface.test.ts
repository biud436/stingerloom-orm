import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

/**
 * Pins the public and protected members of the query builders, with their
 * types, against a checked-in fixture.
 *
 * Subclasses of `SelectQueryBuilder` and `RawQueryBuilder` read and write
 * their protected fields and call their protected helpers (#226), so those
 * members are part of the API as much as the public ones. The members are
 * read from the checker, not from the declaration text: a member that moves
 * to another file or a base class keeps its entry, and only a change a
 * subclass or caller can see changes the fixture. Types are printed as seen
 * from the class, by name, with `Array<X>` written as `X[]` and the members
 * of each union sorted: the checker qualifies a type the declaring file does
 * not import with its module path, reuses a member's written annotation only
 * when it prints from the member's own file, and prints a union in the order
 * its types were created, and moving a declaration changes all three.
 *
 * When a member changes on purpose, regenerate the fixture in the same
 * commit with `UPDATE_QUERY_BUILDER_SURFACE=1 npx jest
 * query-builder-member-surface`, so the diff shows the API change.
 */

const ROOT = path.resolve(__dirname, "../..");
const FIXTURE = path.join(__dirname, "__fixtures__/query-builder-member-surface.json");

/** Class name -> file that declares it. */
const CLASSES: Record<string, string> = {
  SelectQueryBuilder: "src/core/SelectQueryBuilder.ts",
  RawQueryBuilder: "src/core/RawQueryBuilder.ts",
};

const FORMAT = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.WriteArrowStyleSignature;
/** The node builder flags `typeToString(type, at, FORMAT)` builds with. */
const NODE_FORMAT =
  ((FORMAT & ts.TypeFormatFlags.NodeBuilderFlagsMask) as number as ts.NodeBuilderFlags) |
  ts.NodeBuilderFlags.IgnoreErrors |
  ts.NodeBuilderFlags.NoTruncation;
const printer = ts.createPrinter({ removeComments: true });

/**
 * `node` with every `import("…").Name` written as `Name`, every `Array<X>` as
 * `X[]`, and the members of every union sorted by their text.
 */
function normalizeTypeNode(node: ts.Node, source: ts.SourceFile): ts.Node {
  const text = (n: ts.Node) => printer.printNode(ts.EmitHint.Unspecified, n, source);
  const visit = (n: ts.Node): ts.Node => {
    const visited = ts.visitEachChild(n, visit, undefined);
    if (ts.isImportTypeNode(visited) && visited.qualifier && !visited.isTypeOf) {
      return ts.factory.createTypeReferenceNode(visited.qualifier, visited.typeArguments);
    }
    if (
      ts.isTypeReferenceNode(visited) &&
      ts.isIdentifier(visited.typeName) &&
      visited.typeName.text === "Array" &&
      visited.typeArguments?.length === 1
    ) {
      return ts.factory.createArrayTypeNode(visited.typeArguments[0]);
    }
    if (!ts.isUnionTypeNode(visited)) return visited;
    const sorted = [...visited.types].sort((a, b) => {
      const left = text(a);
      const right = text(b);
      return left < right ? -1 : left > right ? 1 : 0;
    });
    return ts.factory.updateUnionTypeNode(visited, ts.factory.createNodeArray(sorted));
  };
  return visit(node);
}

/** `type` as written from inside `enclosing`, normalized by {@link normalizeTypeNode}. */
function printType(checker: ts.TypeChecker, type: ts.Type, enclosing: ts.Node): string {
  const node = checker.typeToTypeNode(type, enclosing, NODE_FORMAT);
  if (!node) return checker.typeToString(type, enclosing, FORMAT);
  const source = enclosing.getSourceFile();
  return printer.printNode(ts.EmitHint.Unspecified, normalizeTypeNode(node, source), source);
}

/** `signature` as an arrow type written from inside `enclosing`, normalized like {@link printType}. */
function printSignature(
  checker: ts.TypeChecker,
  signature: ts.Signature,
  enclosing: ts.Node,
): string {
  const node = checker.signatureToSignatureDeclaration(
    signature,
    ts.SyntaxKind.FunctionType,
    enclosing,
    NODE_FORMAT,
  );
  if (!node) return checker.signatureToString(signature, enclosing, FORMAT);
  const source = enclosing.getSourceFile();
  return printer.printNode(ts.EmitHint.Unspecified, normalizeTypeNode(node, source), source);
}

function collectMembers(): Record<string, Record<string, string>> {
  const configPath = path.join(ROOT, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT);

  const files = Object.values(CLASSES).map((f) => path.join(ROOT, f));
  const program = ts.createProgram(files, { ...parsed.options, noEmit: true });
  const checker = program.getTypeChecker();

  const result: Record<string, Record<string, string>> = {};
  for (const [className, file] of Object.entries(CLASSES)) {
    const source = program.getSourceFile(path.join(ROOT, file));
    if (!source) throw new Error(`source not found: ${file}`);
    const declaration = source.statements.find(
      (s): s is ts.ClassDeclaration =>
        ts.isClassDeclaration(s) && s.name?.text === className,
    );
    if (!declaration?.name) throw new Error(`${className} is not declared in ${file}`);
    const symbol = checker.getSymbolAtLocation(declaration.name);
    if (!symbol) throw new Error(`no symbol for ${className}`);

    const members: Record<string, string> = {};
    const record = (type: ts.Type, prefix: string) => {
      for (const property of checker.getPropertiesOfType(type)) {
        if (property.name === "prototype") continue;
        const at = property.valueDeclaration ?? property.declarations?.[0] ?? declaration;
        const flags = ts.getCombinedModifierFlags(at);
        if (flags & ts.ModifierFlags.Private) continue;
        if (property.name.startsWith("#")) continue;
        const parts = [flags & ts.ModifierFlags.Protected ? "protected" : "public"];
        if (flags & ts.ModifierFlags.Readonly) parts.push("readonly");
        if (property.flags & ts.SymbolFlags.Optional) parts.push("optional");
        const memberType = checker.getTypeOfSymbolAtLocation(property, at);
        members[`${prefix}${property.name}`] =
          `${parts.join(" ")}: ${printType(checker, memberType, declaration)}`;
      }
    };
    const constructorType = checker.getTypeOfSymbolAtLocation(symbol, declaration);
    record(checker.getDeclaredTypeOfSymbol(symbol), "");
    record(constructorType, "static ");
    members["constructor"] = checker
      .getSignaturesOfType(constructorType, ts.SignatureKind.Construct)
      .map((signature) => printSignature(checker, signature, declaration))
      .join(" | ");

    result[className] = Object.fromEntries(
      Object.entries(members).sort(([a], [b]) => a.localeCompare(b)),
    );
  }
  return result;
}

describe("query builder member surface", () => {
  const actual = collectMembers();

  if (process.env.UPDATE_QUERY_BUILDER_SURFACE) {
    fs.writeFileSync(FIXTURE, JSON.stringify(actual, null, 2) + "\n");
  }

  const expected: Record<string, Record<string, string>> = JSON.parse(
    fs.readFileSync(FIXTURE, "utf8"),
  );

  it.each(Object.keys(CLASSES))("%s keeps its public and protected members", (className) => {
    const recorded = expected[className] ?? {};
    const current = actual[className];

    const added = Object.keys(current).filter((name) => !(name in recorded));
    const removed = Object.keys(recorded).filter((name) => !(name in current));
    const changed = Object.keys(current)
      .filter((name) => name in recorded && recorded[name] !== current[name])
      .map((name) => ({ name, recorded: recorded[name], current: current[name] }));

    expect({ added, removed, changed }).toEqual({ added: [], removed: [], changed: [] });
  });

  it("records protected members, which subclasses depend on", () => {
    const protectedCount = Object.values(actual.SelectQueryBuilder).filter((entry) =>
      entry.startsWith("protected"),
    ).length;
    // Guards the collector itself: getPropertiesOfType() must keep
    // reporting non-public members for the class instance type.
    expect(protectedCount).toBeGreaterThan(50);
  });
});
