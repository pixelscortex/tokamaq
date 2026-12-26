// Public portable SDK. Build-time helpers stay in tools/ and are not exported,
// so importing the SDK in QuickJS cannot load Bun or Node tooling.
export { point } from "./points";
export { mcp, markTools } from "./tools";
export type { ToolSet } from "./tools";
export { hook, createHook, createHookRegistry, hookMetadata, invokeHook } from "./hooks";
export { trigger, createTrigger, createTriggerRegistry, triggerMetadata, invokeTrigger } from "./triggers";
export type { TriggerChange } from "./triggers";
export { v, validate } from "./validators";
export { contract, provide } from "./internal/contracts";
export type { Contract, ContractTarget, Provider } from "./internal/contracts";

export { definePlugin } from "./plugin";
export type { PluginDefinition } from "./plugin";
export type {
  Validator,
  ValidatorDescription,
  TableReference,
  TableDocument,
  Fields,
  Infer,
  ObjectValue,
} from "./validators";

export { defineSchema, defineTable, schemaMetadata } from "./schema";
export { published, type PublishedValue, type LocalPublishedValue, type PublicationState } from "./published";
export { extendSchema } from "./extend-schema";
export type {
  SchemaDefinition,
  TableDefinition,
  IndexDefinition,
  SearchIndexConfig,
  SearchIndexDefinition,
  DataModel,
  ModelFromSchema,
} from "./schema";

export { schema, table, t } from "./typed-schema";
export type {
  Placement,
  SyncOptions,
  SyncMetadata,
  FieldToken,
  FieldSelector,
  TypedValidator,
  TypedTableDefinition,
  RunnerTableDefinition,
  TableHandleTarget,
  UnplacedTableBuilder,
  TypedSchemaDefinition,
  TablesByPlacement,
  ModelForPlacement,
} from "./typed-schema";

export { server, runner, createServer, createRunner, createTypedFunctions } from "./typed-functions";
export type { PlacedDatabaseBuilder, PlacedActionBuilder, PlacedFunctionNamespace } from "./typed-functions";

export {
  query,
  mutation,
  action,
  internalQuery,
  internalMutation,
  internalAction,
  pluginOnly,
  fail,
  isFailure,
  createFunctions,
  createRegistry,
  functionMetadata,
  invokeFunction,
  FALLBACK_LOCAL_DEVICE,
  LOCAL_USER,
  SERVER_DEVICE_ID,
  isServerCall,
} from "./functions";
export type {
  FunctionDefinition,
  Failure,
  FunctionKind,
  FunctionBuilder,
  FunctionRegistry,
  QueryContext,
  User,
  Device,
  AuthContext,
  CallContext,
  MutationContext,
  ActionContext,
  CallerActionContext,
  ActionTarget,
  MachineId,
  ActionOptions,
  MachineFailure,
  PluginCalls,
  WireResult,
} from "./functions";
export type { LocalProcess, LocalProcessOptions, RunningProcess } from "./local";
export { within, TIMED_OUT } from "./within";

export type {
  DatabaseReader,
  DatabaseWriter,
  Doc,
  TableQuery,
  FilteredQuery,
  BaseQueryResult,
  QueryResult,
  IndexRange,
  IndexBounds,
  SearchFilter,
  SearchFilterBuilder,
  SearchFilterFinalizer,
} from "./database";

export type { Expression, ExpressionOrValue, FilterBuilder } from "./database-filter";

export type {
  HostBridge,
  ActionSignal,
  HostOperations,
  HostOperation,
  StoredDocument,
  EqualityClause,
  RangeClause,
  IndexQuery,
  FilterExpr,
  SearchQuery,
  PaginationOptions,
  PaginationResult,
  QueryRequest,
  PaginateRequest,
} from "./host";

export { createApi, functionName, functionPlacement } from "./api";
export type {
  FunctionReference,
  ApiFromModule,
  QualifiedPluginApi,
  InternalFromModule,
  PluginFunctionsFromModule,
  ReferenceFromDefinition,
  HookReferenceFromDefinition,
  PointReference,
  ArgsOf,
  ResultOf,
  PlacementOf,
  RunnerTargetOptions,
  CallOptionsFor,
} from "./api";

export { TokamaqClient } from "./client";
export { authCaller, memberFields, onMember } from "./auth";
export type { MemberHook } from "./auth";
export type { ClientTransport, LocalTransport, SubscriptionEvent } from "./client";
export { isLocalReloadTimeout, LocalReloadTimeout } from "./client";
export { InProcessTransport, WebSocketTransport, RemoteFunctionError } from "./transport";
export { threadRecordBytes, threadPrompt } from "./thread-context";
export type { MessageConnection, ClientWebSocket } from "./transport";
export type { Request, Event } from "./protocol";

export type { Id, JsonValue, JsonObject } from "./values";
export { httpAction, type HttpActionContext, type HttpActionDefinition } from "./http-action";

export type { ActionStorage, FileRecord, StorageReader, StorageWriter } from "./storage";
export type { CallerStorage } from "./caller-storage";

export type { CallerGrant, CallerGrants, PublicFunction, PublicFunctions } from "./public-functions";
