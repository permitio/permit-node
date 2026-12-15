export interface Context {
  [id: string]: any;
}

export interface CheckConfig {
  /**
   * Use OPA for check(); discovery/filtering/URL checks reject true regardless of error policy.
   * Existing bulk/permission queries retain their configured throw/deny policy.
   */
  useOpa?: boolean;
  /**
   * Request timeout in milliseconds; zero disables the timeout for this call. A value that is not
   * whole milliseconds from 0 to 2147483647, such as 0.5, rejects with `PermitError` before any
   * request is sent, regardless of `throwOnError`.
   */
  timeout?: number;
  throwOnError?: boolean;
}

/** Options for a permission query, including its request-specific context. */
export interface GetUserPermissionsConfig extends CheckConfig {
  context?: Context;
}

/** Per-call URL authorization options for a compatible container PDP. */
export interface CheckUrlConfig extends CheckConfig {
  /** Tenant key; omitted or empty uses the configured default when default tenancy is enabled. */
  tenant?: string;
  /** Request context overriding the existing global context. */
  context?: Context;
}

/**
 * Stores global context merged into each authorization query.
 */
export class ContextStore {
  /** Global context, added to every query. */
  private baseContext: Context = {};

  /**
   * add context to the base context
   */
  public add(context: Context): void {
    this.baseContext = { ...this.baseContext, ...context };
  }

  /**
   * merges the global context (this.context) with the context
   * provided for this specific query (context). the specific
   * context overrides the base (global) context.
   */
  public getDerivedContext(context: Context): Context {
    return { ...this.baseContext, ...context };
  }
}
