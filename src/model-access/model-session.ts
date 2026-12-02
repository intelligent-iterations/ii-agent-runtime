export interface ModelSession {
  respond(modelRequest: unknown): Promise<Response>;
  /** Usage so far; `billingMode` says how the provider charges for it, for example `metered_api`. */
  snapshot(): { usageComplete: boolean; billingMode: string } & Record<string, unknown>;
}
/** Which model service answers the harness, with spend limits enforced outside the worker. */
export interface ModelProvider { open(signal: AbortSignal): ModelSession }
