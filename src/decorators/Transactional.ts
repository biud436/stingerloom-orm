/* eslint-disable @typescript-eslint/no-explicit-any */
import { AsyncLocalStorage } from "async_hooks";
import { TransactionSessionManager } from "../dialects/TransactionSessionManager";
import { runInTransactionFlow } from "../dialects/TransactionFlow";
import { rollbackFailure, rollbackToSavepoint } from "../dialects/rollbackFailure";
import { TRANSACTION_ISOLATION_LEVEL } from "../dialects/IsolationLevel";
import { OrmError } from "../errors/OrmError";
import { OrmErrorCode } from "../errors/OrmErrorCode";
import { closestIdentifier } from "../utils/closestIdentifier";
import { validateIsolationLevel } from "../utils/validateIsolationLevel";
import { isNonNegativeInteger, isNonNegativeNumber } from "../utils/optionRules";

/**
 * Transaction propagation strategies.
 *
 * - REQUIRED: Join the existing transaction if present; otherwise create a new one. (default)
 * - REQUIRES_NEW: Always create a new, independent transaction (new connection/session).
 * - NESTED: Create a savepoint within the existing transaction; rollback only the savepoint on failure.
 */
export enum TransactionPropagation {
  REQUIRED = "REQUIRED",
  REQUIRES_NEW = "REQUIRES_NEW",
  NESTED = "NESTED",
}

export interface TransactionalOptions {
  isolationLevel?: TRANSACTION_ISOLATION_LEVEL;
  /** A `TransactionPropagation` member or its string value, e.g. `"REQUIRES_NEW"`. */
  propagation?: TransactionPropagation | `${TransactionPropagation}`;
  connectionName?: string;
}

const PROPAGATIONS: readonly string[] = Object.values(TransactionPropagation);

/**
 * Rejects an isolation level or propagation the transaction would not
 * honor. A propagation typo used to run as REQUIRED, and SQLite ignored any
 * isolation level, so neither showed up until the behavior differed.
 *
 * @internal Package-internal — not a public API.
 */
export function validateTransactionOptions(options: {
  isolationLevel?: unknown;
  propagation?: unknown;
  maxRetries?: unknown;
  retryDelayMs?: unknown;
}): void {
  const problems: string[] = [];
  if (options.maxRetries !== undefined) isNonNegativeInteger(options.maxRetries, "maxRetries", problems);
  if (options.retryDelayMs !== undefined) isNonNegativeNumber(options.retryDelayMs, "retryDelayMs", problems);
  if (problems.length > 0) {
    throw new OrmError(OrmErrorCode.INVALID_CONFIG, `Invalid transaction options: ${problems.join(" ")}`);
  }
  if (options.isolationLevel !== undefined) {
    validateIsolationLevel(options.isolationLevel as string);
  }
  const propagation = options.propagation;
  if (propagation !== undefined && !PROPAGATIONS.includes(propagation as string)) {
    const suggestion =
      typeof propagation === "string" ? closestIdentifier(propagation, PROPAGATIONS) : null;
    throw new OrmError(
      OrmErrorCode.INVALID_CONFIG,
      `Invalid transaction propagation: ${JSON.stringify(propagation)}.` +
        (suggestion ? ` Did you mean "${suggestion}"?` : ""),
      `Use one of: ${PROPAGATIONS.join(", ")}.`,
    );
  }
}

/**
 * AsyncLocalStorage instance that holds the active TransactionSessionManager
 * for the current async context. This allows nested calls within a
 * @Transactional method to access the same transaction session.
 */
export const transactionStorage =
  new AsyncLocalStorage<TransactionSessionManager>();

/**
 * One ambient session and the ones it was opened inside. A transaction on a
 * second connection becomes the ambient session for its callback, and the
 * chain keeps the first connection's transaction reachable from there.
 */
interface AmbientFrame {
  session: TransactionSessionManager;
  /** The manager whose `em.transaction({ connectionName })` runs this frame. */
  manager?: object;
  outer?: AmbientFrame;
}

const ambientFrames = new AsyncLocalStorage<AmbientFrame>();

const DEFAULT_CONNECTION = "default";

/**
 * Runs `fn` with `session` as the ambient transaction, keeping the sessions
 * it was opened inside reachable for {@link ambientSessionFor}. `manager`
 * names the EntityManager whose `em.transaction({ connectionName })` opened
 * the frame on another connection: its work joins `session` too.
 *
 * @internal Package-internal — not a public API.
 */
export function runInSession<R>(
  session: TransactionSessionManager,
  fn: () => R,
  manager?: object,
): R {
  const frame: AmbientFrame = { session, manager, outer: currentFrame() };
  return ambientFrames.run(frame, () => transactionStorage.run(session, fn));
}

/**
 * The ambient transaction that work on `connectionName` joins: the innermost
 * session of the current async context opened on that connection, or the
 * one `manager`'s own `em.transaction({ connectionName })` runs. A session
 * whose connection is unknown (a caller-built one) is joined by everyone, as
 * every ambient session used to be. Undefined when none applies — the work
 * then runs in a session of its own instead of on another database.
 *
 * @internal Package-internal — not a public API.
 */
export function ambientSessionFor(
  connectionName: string = DEFAULT_CONNECTION,
  manager?: object,
): TransactionSessionManager | undefined {
  const top = transactionStorage.getStore();
  if (!top) return undefined;
  const matches = (session: TransactionSessionManager, frameManager?: object) =>
    session.connectionName === undefined ||
    session.connectionName === connectionName ||
    (manager !== undefined && frameManager === manager);

  const frame = currentFrame();
  // A session set with transactionStorage.run() directly carries no chain.
  if (!frame) return matches(top) ? top : undefined;
  for (let f: AmbientFrame | undefined = frame; f; f = f.outer) {
    if (matches(f.session, f.manager)) return f.session;
  }
  return undefined;
}

/** The ambient frame, unless the ambient session was set without one. */
function currentFrame(): AmbientFrame | undefined {
  const frame = ambientFrames.getStore();
  return frame && frame.session === transactionStorage.getStore() ? frame : undefined;
}

let savepointCounter = 0;

/**
 * Gives `wrapper` what other code reads off the method it stands in for: the
 * metadata the decorators below `@Transactional()` stored on the function,
 * and its name and length. NestJS keeps the route, the guards, the pipes and
 * the interceptors of a method there, so without them a guard was skipped.
 */
function standInFor(
  wrapper: (...args: any[]) => unknown,
  method: (...args: any[]) => unknown,
): void {
  // Absent without reflect-metadata, and then no decorator stored any.
  if (typeof Reflect.getOwnMetadataKeys === "function") {
    for (const key of Reflect.getOwnMetadataKeys(method)) {
      Reflect.defineMetadata(key, Reflect.getOwnMetadata(key, method), wrapper);
    }
  }
  Object.defineProperty(wrapper, "name", { value: method.name, configurable: true });
  Object.defineProperty(wrapper, "length", { value: method.length, configurable: true });
}

/**
 * Method decorator that wraps the decorated method in a database transaction.
 *
 * - Creates a TransactionSessionManager, connects, and starts a transaction.
 * - On success: COMMITs the transaction.
 * - On error: ROLLBACKs the transaction, then rethrows.
 * - Uses AsyncLocalStorage so nested calls can join the same transaction.
 * - Keeps the metadata other decorators store on the method, so it can stand
 *   above or below them.
 *
 * Supports three signatures:
 * - @Transactional()
 * - @Transactional("SERIALIZABLE")
 * - @Transactional({ isolationLevel: "SERIALIZABLE", propagation: TransactionPropagation.NESTED })
 */
export function Transactional(
  options?: TRANSACTION_ISOLATION_LEVEL | TransactionalOptions,
): MethodDecorator {
  const resolved: TransactionalOptions =
    typeof options === "string"
      ? { isolationLevel: options }
      : options ?? {};
  validateTransactionOptions(resolved);

  const isolationLevel = resolved.isolationLevel;
  const propagation = resolved.propagation ?? TransactionPropagation.REQUIRED;
  const connectionName = resolved.connectionName;

  return (_target, _propertyKey, descriptor: PropertyDescriptor) => {
    const originalMethod = descriptor.value;

    descriptor.value = async function (this: any, ...args: any[]) {
      // Only a transaction on this decorator's connection is joined: one on
      // another database neither takes its work nor makes this one nested.
      const existingSession = ambientSessionFor(connectionName);

      // ──── REQUIRES_NEW: Always start a fresh transaction ────
      if (propagation === TransactionPropagation.REQUIRES_NEW) {
        return runInNewTransaction(connectionName, isolationLevel, () =>
          originalMethod.apply(this, args),
        );
      }

      // ──── NESTED: Use savepoint within existing transaction ────
      if (propagation === TransactionPropagation.NESTED && existingSession) {
        const savepointName = `sp_${++savepointCounter}`;
        await existingSession.savepoint(savepointName);

        try {
          const result = await originalMethod.apply(this, args);
          return result;
        } catch (error) {
          await rollbackToSavepoint(existingSession, savepointName, error);
          throw error;
        }
      }

      // ──── REQUIRED (default): Join existing or create new ────
      if (existingSession) {
        return originalMethod.apply(this, args);
      }

      return runInNewTransaction(connectionName, isolationLevel, () =>
        originalMethod.apply(this, args),
      );
    };
    standInFor(descriptor.value, originalMethod);

    return descriptor;
  };
}

/**
 * Runs `fn` in a transaction on a connection of its own, committed when `fn`
 * resolves and rolled back when it throws. The connection goes back to the
 * pool however it ends — including when BEGIN itself fails, which used to
 * leave it checked out. The transaction runs in a flow of its own (see
 * `runInTransactionFlow`).
 */
function runInNewTransaction(
  connectionName: string | undefined,
  isolationLevel: TRANSACTION_ISOLATION_LEVEL | undefined,
  fn: () => Promise<unknown>,
): Promise<unknown> {
  return runInTransactionFlow(() => openTransaction(connectionName, isolationLevel, fn));
}

async function openTransaction(
  connectionName: string | undefined,
  isolationLevel: TRANSACTION_ISOLATION_LEVEL | undefined,
  fn: () => Promise<unknown>,
): Promise<unknown> {
  const session = new TransactionSessionManager();
  await session.connect(connectionName);
  try {
    await session.startTransaction(isolationLevel);
  } catch (error) {
    await session.close();
    throw error;
  }

  try {
    const result = await runInSession(session, fn);
    await session.commit();
    return result;
  } catch (error) {
    try {
      await session.rollback();
    } catch (rollbackError) {
      throw rollbackFailure(error, rollbackError);
    }
    throw error;
  } finally {
    await session.close();
  }
}
