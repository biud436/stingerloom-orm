import { AsyncLocalStorage } from "async_hooks";

/**
 * Names the call the application made when the ORM serves it through another
 * public method, so an error raised on the way names that call.
 *
 * The write buffer links a `@ManyToMany` row through the public
 * `attachRelation()` (kept that way so test spies and plugin wrappers observe
 * it, as with `runInternalQuery()`). The application called `flush()`,
 * so a refusal from that link should say `flush()`, not `attachRelation()`.
 */
const callSiteStorage = new AsyncLocalStorage<string>();

/** Runs `fn` with `site` as the call that errors inside it name. */
export function runAtCallSite<R>(site: string, fn: () => R): R {
  return callSiteStorage.run(site, fn);
}

/** The call named by an enclosing {@link runAtCallSite}, or `fallback`. */
export function callSiteOr(fallback: string): string {
  return callSiteStorage.getStore() ?? fallback;
}
