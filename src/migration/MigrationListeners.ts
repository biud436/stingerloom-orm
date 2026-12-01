import type { Logger } from "../utils";
import type { MigrationErrorEvent, MigrationRunnerEvents } from "./MigrationRunner";

/**
 * `value` as an `Error` for an `"error"` listener. An object with a string
 * `message` passes through as it is: a driver error from another realm (Jest
 * loads better-sqlite3 that way) fails `instanceof Error` but keeps its code.
 */
export function asError(value: unknown, fallbackMessage?: string): Error {
  if (value instanceof Error) return value;
  if (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { message?: unknown }).message === "string"
  ) {
    return value as Error;
  }
  return new Error(fallbackMessage ?? String(value));
}

/**
 * The listeners registered with `on()` / `once()` of a `MigrationRunner` or a
 * `MigrationCli`, and the way they are told about an error.
 */
export class MigrationListeners {
  private readonly listeners: {
    [K in keyof MigrationRunnerEvents]?: MigrationRunnerEvents[K][];
  } = {};
  /** The listener a `once()` wrapper stands for, so `off()` finds it. */
  private readonly onceListeners = new WeakMap<object, object>();

  /**
   * @param owner The class name a warning about a throwing listener names.
   */
  constructor(
    private readonly owner: string,
    private readonly logger: Logger,
  ) {}

  on<K extends keyof MigrationRunnerEvents>(
    event: K,
    listener: MigrationRunnerEvents[K],
  ): void {
    const registered = (this.listeners[event] ??=
      []) as MigrationRunnerEvents[K][];
    registered.push(listener);
  }

  off<K extends keyof MigrationRunnerEvents>(
    event: K,
    listener: MigrationRunnerEvents[K],
  ): void {
    const registered = this.listeners[event] as
      | MigrationRunnerEvents[K][]
      | undefined;
    if (!registered) return;
    const index = registered.findIndex(
      (l) => l === listener || this.onceListeners.get(l) === listener,
    );
    if (index >= 0) registered.splice(index, 1);
  }

  once<K extends keyof MigrationRunnerEvents>(
    event: K,
    listener: MigrationRunnerEvents[K],
  ): void {
    const wrapper = ((...args: unknown[]) => {
      this.off(event, wrapper);
      return (listener as (...a: unknown[]) => unknown)(...args);
    }) as MigrationRunnerEvents[K];
    this.onceListeners.set(wrapper, listener);
    this.on(event, wrapper);
  }

  /**
   * Tells the `"error"` listeners about a failure, one at a time. A listener
   * that throws is logged as a warning, and the next one still runs.
   */
  async emitError(event: MigrationErrorEvent): Promise<void> {
    const registered = this.listeners.error;
    if (!registered || registered.length === 0) return;
    // A copy, so a listener that removes itself does not skip the next one.
    for (const listener of registered.slice()) {
      try {
        await listener(event);
      } catch (e: unknown) {
        this.logger.warn(
          `${this.owner} "error" listener threw: ${asError(e).message}`,
        );
      }
    }
  }
}
