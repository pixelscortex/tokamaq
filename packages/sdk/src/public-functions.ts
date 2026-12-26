import type { ActionTarget, FunctionKind } from "./functions";
import { callHost, type HostBridge } from "./host";
import type { ValidatorDescription } from "./validators";
import { jsonSnapshot, type JsonValue } from "./values";

export interface PublicFunction {
  /** The qualified name, e.g. "notes/items:read". */
  readonly name: string;
  readonly kind: FunctionKind;
  readonly args: ValidatorDescription;
  readonly description?: string;
  /** The name its plugin gave it with `mcp.register`. Absent when it is not offered to agents. */
  readonly tool?: string;
  readonly visibility: "public";
  readonly on?: ActionTarget;
}

export interface PublicFunctions {
  /** Requires the functions:list manifest permission. */
  list(): Promise<readonly PublicFunction[]>;
  /** Requires the functions:call manifest permission and a signed-in caller. */
  call(name: string, args: JsonValue): Promise<JsonValue>;
}

declare const callerGrant: unique symbol;

/** A secret carried in the Tokamaq-Caller-Grant HTTP header. */
export type CallerGrant = string & { readonly [callerGrant]: true };

/** Requires the caller-grants:manage permission and an action with a signed-in caller. */
export interface CallerGrants {
  /** Lifetime in whole milliseconds, between 1 ms and 6 hours. */
  mint(ttlMs: number): Promise<CallerGrant>;
  /** True when a live grant belonging to this caller and plugin was revoked. */
  revoke(grant: CallerGrant): Promise<boolean>;
}

export function bindPublicFunctions(bridge: HostBridge): PublicFunctions {
  return Object.freeze({
    list: () => callHost(bridge, "functions.list", {}),
    call: (name: string, args: JsonValue) =>
      callHost(bridge, "functions.call", { name, args: jsonSnapshot(args, "public function args") }),
  });
}

export function bindCallerGrants(bridge: HostBridge): CallerGrants {
  return Object.freeze({
    mint: (ttlMs: number) => callHost(bridge, "callerGrant.mint", { ttlMs }),
    revoke: (grant: CallerGrant) => callHost(bridge, "callerGrant.revoke", { grant }),
  });
}
