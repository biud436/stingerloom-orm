/**
 * class-transformer ships no types for its internal cjs/storage module.
 * ClassTransformerDeserializer reaches into it for the fast-path metadata
 * probe (same approach as @nestjs/swagger) and validates the shape at runtime.
 * It is imported by file name, extension included, because the package has
 * no `exports` map and Node's ESM loader needs the full path.
 */
declare module "class-transformer/cjs/storage.js";
