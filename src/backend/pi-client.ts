import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { access, mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { agentProviderName, type KeyOnlyProviderId } from "@openbot/contracts/agent-providers";
import {
  CUSTOM_PROVIDER_REASONING_EFFORTS,
  customProviderOfModel,
  decodedModelId,
  encodedModelId,
  GITHUB_CONNECTOR_MCP_SERVER_ID,
  type McpServerConfig,
} from "@openbot/contracts/ipc";
import { type DynamicRecord, isBoolean, isString } from "@openbot/contracts/runtime-values";
import { sourceText } from "@openbot/i18n/source";
import { createOpenBotLogger, type LogValue, redactSecrets, redactText } from "@openbot/logging";
import { type CauseCode, classifyFailure, httpStatusCause, structuredCause } from "@openbot/telemetry";
import { Cause, Deferred, Effect, Exit, Fiber, Option, Schema, Scope, Semaphore } from "effect";
import { shownFailureDetail } from "./acp-flavor";
import { chineseAcceptedEfforts, contextOverflowText, endpointConnectionFailure } from "./acp-flavor-opencode";
import { CONTEXT_COMPACTION_THRESHOLD } from "./agent/context-compaction";
import { withoutTurnContext } from "./agent/developer-instructions";
import { LoopGuardRegistry } from "./agent/loop-guard";
import { secretElicitationField } from "./agent/prompts";
import { isContextTooSmallFailure, isModelServerContextFull, isPiCompactionNoOp } from "./agent/provider-diagnostics";
import { waitForSuccessfulProcess } from "./agent/provider-status";
import { RunawayRepetitionWatch } from "./agent/runaway-repetition";
import { holdsPicture, toolActivity, toolProgressText } from "./agent/thread-items";
import { dynamicToolsKey } from "./agent/tool-catalog";
import { TurnContext } from "./agent/turn-context";
import {
  type AgentClient,
  type CompactionPreparation,
  type DiagnosticOrigin,
  LOCAL_MODEL_COMPACTION_TIMEOUT_MS,
  MissingPiSessionError,
  ProviderTurnActiveError,
  RequestTimeoutError,
} from "./agent-client";
import { agentScopeLowMemoryStopText } from "./agent-process-scope";
import { type AgentCliInfo, cliPathEnvironment, cliSpawnTarget } from "./cli";
import { runCauseEffect } from "./effect-boundary";
import { isMissingFileError } from "./file-errors";
import { isDynamicToolNamespace, LocalMcpBridge, type LocalMcpSession } from "./local-mcp-bridge";
import {
  claudeMcpServers,
  type McpDropReporter,
  type McpEndpointSource,
  type McpServerSource,
  type McpSessionChat,
  type McpToolRuntimeSource,
  mcpAgentParam,
  mcpSessionChat,
  sessionMcpScope,
  sessionMcpServers,
  usableMcpServers,
} from "./mcp-provider-shapes";
import {
  isCurrentWatchedEnvironment,
  type ModelTextMask,
  mcpModelTextValues,
  mcpSecretValues,
  mcpShownServerOrigins,
  modelTextMask,
  redactMcpRecord,
  redactMcpValues,
  sameMcpServerConfigList,
  type WatchedMcpEnvironment,
  watchedMcpEnvironment,
  withJsonForms,
} from "./mcp-redaction";
import type { CustomProviderSource } from "./opencode-config";
import type { ModelServiceTiers } from "./openrouter-service-tiers";
import { PendingServerRequests } from "./pending-server-requests";
import { createPiCustomEndpointExtension, piCustomEndpointSecrets } from "./pi-custom-endpoints";
import { createPiKeyExtension, writePiServiceTier } from "./pi-key-providers";
import {
  createPiMcpExtension,
  PI_PREPARED_COMPACTION_COMMAND,
  PI_STOP_RESTORE_WAIT_COMMAND,
  type PiMcpExtension,
  piEnvironmentWithoutServers,
  piMcpServerKeys,
  piMcpStartFailures,
} from "./pi-mcp";
import { piMessageItems, piPrompt, piShellCommand, piText } from "./pi-messages";
import { writePiNulTextExtension } from "./pi-nul-text";
import { PI_REQUEST_TIMEOUT_MS, PiProcessClosedError, PiRpc } from "./pi-rpc";
import { PI_REFRESH_MODELS_COMMAND, scopedPiStartupDialogGuard, writePiStartupDialogGuard } from "./pi-startup-dialogs";
import { piWindowsShellArguments } from "./pi-windows-shell";
import { piAgentDirectory, type SpawnTarget } from "./process-confinement";
import {
  type AppServerNotification,
  type AppServerRequest,
  type DynamicToolResult,
  getArray,
  getRecord,
  getString,
  isRecord,
  type RequestId,
  type ResponseDecoder,
  type RpcError,
  type ThreadItem,
} from "./protocol";
import {
  CompactionCancelledError,
  ProviderClientOperationError,
  providerCall,
  providerFailure,
  providerSync,
  requiredString,
  toProviderClientOperationError,
} from "./provider-client-effects";
import type {
  ProviderHistoryConsumer,
  ProviderHistoryFragment,
  ProviderHistoryRequest,
  ReadProviderHistory,
} from "./provider-history";
import { skipSystemSleep, sleepMeasuringSystemSleep } from "./system-sleep";
import { TURN_SILENCE_NOTICE_MS, type TurnSilence, turnSilenceSince } from "./turn-silence";
import { withWindowsBlockNamed } from "./windows-file-block";
import { stopProcessTree } from "./windows-process-tree";

const logger = createOpenBotLogger("provider-runtime");

const EMPTY_MCP_SERVERS: readonly McpServerConfig[] = [];

const extensionModels = new Set<string>();

class PiSetupTimeoutError extends RequestTimeoutError {
  readonly code = "timeout";
}

function piSetupRequest(
  rpc: PiRpc,
  provider: "pi" | KeyOnlyProviderId,
  command: DynamicRecord,
  timeoutMs?: number,
): Effect.Effect<DynamicRecord, ProviderClientOperationError> {
  return rpc.request(command, timeoutMs).pipe(
    Effect.catch((failure) => {
      if (!(failure.cause instanceof RequestTimeoutError)) return Effect.fail(failure);
      logger.warn("Pi did not answer a request before the turn in time.", { provider, request: failure.cause.method });
      const message = sourceText("error.provider.acpSettingsTimedOut", { provider: agentProviderName(provider) });
      return Effect.fail(providerFailure(new PiSetupTimeoutError("Pi", failure.cause.method, message)));
    }),
  );
}

const requestPiModelRefresh = Effect.fn("PiAgentClient.requestModelRefresh")(
  function* (rpc: PiRpc, limitMs: number) {
    const known = yield* rpc.request({ type: "get_commands" }, PI_MODEL_REFRESH_LIMIT_MS);
    if (!getArray(known, "commands").some((command) => getString(command, "name") === PI_REFRESH_MODELS_COMMAND))
      return;
    yield* rpc.request(
      { type: "prompt", message: `/${PI_REFRESH_MODELS_COMMAND} ${limitMs}` },
      PI_MODEL_REFRESH_LIMIT_MS + PI_MODEL_REFRESH_ANSWER_MS,
    );
  },
  (request) => Effect.ignore(request),
);

function selectPiModel(
  rpc: PiRpc,
  provider: "pi" | KeyOnlyProviderId,
  selection: { provider: string; modelId: string },
  timeoutMs?: number,
) {
  const select = piSetupRequest(rpc, provider, { type: "set_model", ...selection }, timeoutMs);
  return select.pipe(
    Effect.catch((failure) =>
      provider === "pi" && failure.cause instanceof Error && PI_MODEL_NOT_FOUND.test(failure.cause.message)
        ? requestPiModelRefresh(rpc, PI_MODEL_REFRESH_LIMIT_MS).pipe(Effect.andThen(select))
        : Effect.fail(failure),
    ),
  );
}

function piModelSelection(provider: string, model: string) {
  if (provider !== "pi") return { provider, modelId: decodedModelId(model) };
  const separator = model.indexOf("/");
  if (separator < 1) return undefined;
  return { provider: model.slice(0, separator), modelId: decodedModelId(model.slice(separator + 1)) };
}

const PI_TURN_STALL_MS = 10 * 60_000;

const PI_STALL_CHECK_MS = 60_000;

const PI_THREAD_IDLE_RELEASE_MS = 30 * 60_000;

const PI_WORK_HOLD_MAX_MS = 4 * 60 * 60_000;

const PI_LONG_CACHE_TTL_MS = 60 * 60_000;

const PI_START_TIMEOUT_MS = 120_000;

const PI_START_TIMEOUT_FACTOR = PI_START_TIMEOUT_MS / PI_REQUEST_TIMEOUT_MS;

const PI_IDLE_THREAD_LIMIT = 4;

const PI_PROMPT_SUGGESTION_TIMEOUT_MS = 120_000;

const PI_PROMPT_SUGGESTION_MAX_SESSION_BYTES = 32 * 1024 * 1024;

const PI_PROMPT_SUGGESTION_FOLDER_PREFIX = "openbot-pi-suggestion-";

const PI_PROMPT_SUGGESTION_STALE_MS = 10 * 60_000;

const PI_PROMPT_SUGGESTION_GUARD = `export default function (pi) {
  pi.on("tool_call", () => ({ block: true, reason: "Tools are not available while OpenBot predicts the next message." }));
  pi.on("session_before_compact", () => ({ cancel: true }));
}
`;

const removeStaleSuggestionFolders = Effect.fn("PiAgentClient.removeStaleSuggestionFolders")(function* () {
  const root = tmpdir();
  const names = yield* providerCall(() => readdir(root));
  for (const name of names) {
    if (!name.startsWith(PI_PROMPT_SUGGESTION_FOLDER_PREFIX)) continue;
    const path = join(root, name);
    const folder = yield* providerCall(() => stat(path));
    if (Date.now() - folder.mtimeMs > PI_PROMPT_SUGGESTION_STALE_MS)
      yield* providerCall(() => rm(path, { recursive: true, force: true }));
  }
});

const PI_DIALOG_METHODS = ["confirm", "select", "input", "editor"];
const PI_CANCELLED_AFTER_STOP_LIMIT = 100;

const PI_CATALOG_REFRESH_TIMEOUT_MS = 4_000;
const PI_CATALOG_REFRESH_REUSE_MS = 10 * 60_000;
const PI_MODEL_LISTING_REUSE_MS = 60_000;
const PI_MODEL_REFRESH_LIMIT_MS = 4_000;
const PI_MODEL_REFRESH_ANSWER_MS = 500;
const PI_MODEL_NOT_FOUND = /^Model not found\b/;
const PI_LISTING_FILES = ["auth.json", "models.json", "settings.json"];

interface PiListedModel {
  id: string;
  model: string;
  displayName: string;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts: { reasoningEffort: string }[];
  reasoningEffortConfigurable: boolean;
}

interface KeptPiModelListing {
  inputs: string;
  catalogRefreshes: number;
  listedAt: number;
  models: PiListedModel[];
}

const PI_CATALOG_KEY_VARIABLES: Record<KeyOnlyProviderId, string | null> = {
  inception: null,
  deepseek: "DEEPSEEK_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
};

const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const PI_COMPACTION_CANCEL_TIMEOUT_MS = 5_000;
const PI_COPY_COMPACTION_TIMEOUT_MS = 20 * 60_000;

const PI_COPY_COMPACTION_SKIPPED =
  /^\s*(?:nothing to compact \(session too small\)|already compacted|compaction cancelled)\s*$/iu;

const PI_COMPACTION_CANCELLED = /^\s*compaction cancelled\s*$/iu;
const PI_SUMMARY_TIMED_OUT = /\bsummarization failed: request timed out\b/iu;

const PI_SUMMARY_NEEDS_TOOLS =
  /\bsummarization failed: 400\b.*(?:\brequires a non-empty \W*tools\b|\bcan only respond with a tool\b)/isu;

const PI_OVERFLOW_RECOVERY_PREFIX = /^Context overflow recovery failed:\s*/u;

function toPiStartTimeout(provider: string) {
  return (failure: ProviderClientOperationError): ProviderClientOperationError =>
    failure.cause instanceof RequestTimeoutError
      ? providerFailure(
          new RequestTimeoutError("Pi", "get_state", sourceText("error.provider.piStartTimeout", { provider })),
        )
      : failure;
}

function piThinkingLevels(model: unknown): string[] {
  if (!isRecord(model) || model.reasoning !== true) return [];
  const map = getRecord(model, "thinkingLevelMap");
  return PI_THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level];
    if (mapped === null) return false;
    return level === "xhigh" || level === "max" ? mapped !== undefined : true;
  });
}

const PiSessionUsage = Schema.Struct({
  tokens: Schema.Struct({
    input: Schema.Number,
    output: Schema.Number,
    cacheRead: Schema.Number,
    cacheWrite: Schema.Number,
  }),
});
const decodePiSessionUsage = Schema.decodeUnknownSync(PiSessionUsage);

const PiSessionHeader = Schema.Struct({ type: Schema.Literal("session"), cwd: Schema.optional(Schema.String) });
const decodePiSessionHeader = Schema.decodeUnknownOption(Schema.fromJsonString(PiSessionHeader));

const PI_SESSION_HEADER_BYTES = 65_536;

const PI_SESSION_WRITE_FAILURE = /^ENOENT: no such file or directory, open\b/u;

const PiSessionCost = Schema.Struct({ cost: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)) });
const decodePiSessionCost = Schema.decodeUnknownOption(PiSessionCost);

const PiContextUsage = Schema.Struct({
  tokens: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  contextWindow: Schema.Finite.check(Schema.isGreaterThan(0)),
});
const decodePiContextUsage = Schema.decodeUnknownOption(PiContextUsage);

const PiUnknownContextUsage = Schema.Struct({
  tokens: Schema.Null,
  contextWindow: Schema.Finite.check(Schema.isGreaterThan(0)),
});
const decodePiUnknownContextUsage = Schema.decodeUnknownOption(PiUnknownContextUsage);

function exceedsWindow(usage: typeof PiContextUsage.Type): boolean {
  return usage.tokens > usage.contextWindow;
}

export interface PiProviderOptions {
  requestTimeoutMs?: number;
  confine?: (target: SpawnTarget) => SpawnTarget;
  extraEnv?: () => Record<string, string>;
  keyProvider?: { id: KeyOnlyProviderId; apiKey: () => string | null };
  serviceTiers?: () => Effect.Effect<ModelServiceTiers>;
  customEndpoints?: CustomProviderSource;
  hostedEndpoint?: (endpointId: string) => boolean;
  localModel?: (modelId: string | null) => boolean;
  providerStateDirectory?: string;
  profileGeneration?: boolean;
  mcpServers?: McpServerSource;
  reportMcpDrops?: McpDropReporter;
  mcpToolRuntimes?: McpToolRuntimeSource;
  mcpEndpoint?: McpEndpointSource;
  history?: {
    read?: ReadProviderHistory;
    complete?: (request: ProviderHistoryRequest) => Effect.Effect<boolean, ProviderClientOperationError>;
    append?: (threadId: string, fragment: ProviderHistoryFragment) => Effect.Effect<void, ProviderClientOperationError>;
  };
}

interface PiTurn {
  id: string;
  startedAt: number;
  messageIndex: number;
  items: Map<string, ThreadItem>;
  failedAnswerIds: string[];
  retried: boolean;
  stopped: boolean;
  failure: string | null;
  shownFailure: string | null;
  failureCause: CauseCode | null;
  providerForbidden: boolean;
  finishing: boolean;
  writesFileChange: boolean;
  lastActivityAt: number;
  openTools: Set<string>;
  waitingOnUser: number;
  stop: AbortController;
  dialogsAfterStop: number;
  compaction: { reason: string | null; startedAt: number } | null;
  runEnded: boolean;
  runAborted: boolean;
  compactionFailure: string | null;
  cutShort: boolean;
  overflowed: boolean;
  stalled: string | null;
  repeating: boolean;
  textWatch: RunawayRepetitionWatch;
  thinkingWatch: RunawayRepetitionWatch;
  unprompted: boolean;
}
interface PiThread {
  id: string;
  modelsAtStart: readonly PiListedModel[] | undefined;
  cwd: string;
  params: unknown;
  rpc: PiRpc;
  mcp: LocalMcpSession;
  extension: PiMcpExtension;
  keyExtension: PiMcpExtension | null;
  deferredMcp: boolean;
  turn: PiTurn | null;
  closed: boolean;
  gate: Semaphore.Semaphore;
  configured: boolean;
  idleRelease: ReturnType<typeof setTimeout> | null;
  idleSince: number;
  workSince: number | null;
  workCheck: symbol | null;
  heldRecords: DynamicRecord[] | null;
  compactions: number;
  compacting: boolean;
  compactedSizeUnread: boolean;
  preparedInstalled: boolean;
  preparing: Fiber.Fiber<boolean, ProviderClientOperationError> | null;
  handoff: Semaphore.Semaphore;
  launch: { args: readonly string[]; environment: Record<string, string>; refusedMcpServers: ReadonlySet<string> };
}
interface ClientEvents {
  notification: [AppServerNotification];
  request: [AppServerRequest];
  exit: [Error];
  diagnostic: [string, DiagnosticOrigin?];
}

export class PiAgentClient extends EventEmitter<ClientEvents> implements AgentClient {
  readonly contextCompaction = "request";
  readonly #cacheTtls = new Map<string, number>();
  readonly provisionalAnswers = true;
  readonly turnContext = true;
  readonly imageInput = (): boolean => true;
  readonly #turnContext = new TurnContext();
  readonly #loopGuards = new LoopGuardRegistry();
  readonly provider: "pi" | KeyOnlyProviderId;
  readonly #bridge = new LocalMcpBridge();
  readonly #requests = new PendingServerRequests((request) => this.emit("request", request));
  readonly #threads = new Map<string, PiThread>();
  readonly #released = new Map<string, unknown>();
  readonly #secrets = new Set<string>();
  readonly #mcpValues = new Set<string>();
  #keptRedaction: {
    configs: readonly McpServerConfig[];
    environment: WatchedMcpEnvironment;
    secretsSize: number;
    mcpValuesSize: number;
    secretValues: string[];
    modelTextMask: ModelTextMask | null;
  } | null = null;
  readonly #opening = Semaphore.makeUnsafe(1);
  readonly #starting = new Set<PiRpc>();
  #keptModelListing: KeptPiModelListing | null = null;
  #catalogRefreshes = 0;
  #modelRefreshLimitedAt = Number.NEGATIVE_INFINITY;
  #catalogRefresh: { inputs: string; refreshedAt: number } | null = null;
  #scope = Scope.makeUnsafe();
  #running = false;
  constructor(
    private readonly cli: AgentCliInfo,
    private readonly options: PiProviderOptions,
  ) {
    super();
    this.provider = options.keyProvider?.id ?? "pi";
  }
  turnSilence(threadId: string, turnId: string): TurnSilence | null {
    const turn = this.#threads.get(threadId)?.turn;
    if (!turn || turn.id !== turnId || turn.finishing || turn.stopped || turn.stalled) return null;
    if (turn.openTools.size > 0 || turn.waitingOnUser > 0 || turn.compaction) return null;
    const model = getString(this.#threads.get(threadId)?.params, "model");
    const service = customProviderOfModel(model, this.options.customEndpoints?.() ?? [])?.name;
    return { ...turnSilenceSince(turn.lastActivityAt, TURN_SILENCE_NOTICE_MS), ...(service ? { service } : {}) };
  }

  servesLocalModel(threadId: string): boolean {
    const thread = this.#threads.get(threadId);
    return thread !== undefined && this.options.localModel?.(getString(thread.params, "model")) === true;
  }

  #turnCompactionLimitMs(thread: PiThread): number {
    return this.servesLocalModel(thread.id) ? LOCAL_MODEL_COMPACTION_TIMEOUT_MS : PI_COPY_COMPACTION_TIMEOUT_MS;
  }

  get running(): boolean {
    return this.#running;
  }
  start(): void {
    if (!this.#running) {
      this.#scope = Scope.makeUnsafe();
      this.#running = true;
    }
  }
  deferredMcpTools = (id: string): boolean => this.#threads.get(id)?.deferredMcp ?? false;
  failedStartWasUnsent = (): boolean => true;
  canReleaseProcess = (): boolean =>
    !this.runsBackgroundWork() && [...this.#threads.values()].every((thread) => thread.turn === null);
  runsBackgroundWork = (): boolean =>
    [...this.#threads.values()].some((thread) => thread.workCheck !== null || thread.workSince !== null);
  backgroundWorkThreads = (): string[] =>
    [...this.#threads.values()].filter((thread) => thread.workSince !== null).map((thread) => thread.id);
  notify(): void {}
  respond(id: RequestId, value: unknown): void {
    this.#requests.resolve(id, value);
  }
  respondError(id: RequestId, error: RpcError): void {
    this.#requests.reject(id, error);
  }

  #redact = (text: string): string => redactMcpValues(redactText(text), this.#secretValues());

  #failureText(message: string | null, endpointId: string | null): string {
    if (message && this.provider !== "pi") {
      const provider = agentProviderName(this.provider);
      if (/^401\b/u.test(message)) return sourceText("error.provider.keyProviderRefused", { provider });
      if (/^402\b/u.test(message)) {
        if (this.provider === "openrouter") return openRouterCreditError(message);
        return /\bcan only afford\b/iu.test(message)
          ? sourceText("error.provider.keyProviderLowCredit", { provider })
          : sourceText("error.provider.keyProviderNoBalance", { provider });
      }
    }
    const refused = message === null ? null : PI_FORBIDDEN_REPLY.exec(message);
    if (refused) {
      const body = this.#redact(refused[1] ?? "");
      const guardrail = openRouterGuardrailPatterns(body);
      if (guardrail !== null) {
        return guardrail
          ? sourceText("error.provider.openrouterGuardrailBlockedPatterns", { patterns: guardrail })
          : sourceText("error.provider.openrouterGuardrailBlocked");
      }
      const reason = piRefusalReason(body);
      return reason
        ? sourceText("error.provider.modelServiceRefusedReason", { reason })
        : sourceText("error.provider.modelServiceRefused");
    }
    if (message && isContextTooSmallFailure(message)) return this.#contextTooSmall(message, endpointId);
    if (message && isModelServerContextFull(message)) {
      logger.warn("A model server had no free context for a Pi request.", {
        provider: this.provider,
        reason: this.#redact(message),
      });
      return sourceText("error.provider.modelServerContextFull");
    }
    if (message && isPiNetworkFailure(message)) return this.#networkFailure(message, endpointId);
    const effortRefusal = message && this.#effortRefusal(message, endpointId);
    if (effortRefusal) return effortRefusal;
    if (message && isUnexplainedRefusal(message)) return this.#requestRefused(message);
    return this.#redact(message ?? "Pi model request failed.");
  }

  #serviceFailure(message: string | null, endpointId: string | null): string | null {
    if (!message || !PI_SERVER_ERROR.test(message)) return null;
    if (isContextTooSmallFailure(message) || isModelServerContextFull(message)) return null;
    const provider =
      this.provider === "pi"
        ? this.options.customEndpoints?.().find((candidate) => candidate.id === endpointId)?.name
        : agentProviderName(this.provider);
    return provider ? sourceText("error.provider.modelServiceFailure", { provider }) : null;
  }

  #requestRefused(message: string): string {
    logger.warn("A model service refused a Pi request.", {
      provider: this.provider,
      reason: this.#redact(message),
    });
    return sourceText("error.provider.modelServiceRefused");
  }

  #effortRefusal(message: string, endpointId: string | null): string | null {
    const endpoint = this.options.customEndpoints?.().find((candidate) => candidate.id === endpointId);
    const levels = endpoint ? piAcceptedEfforts(message) : [];
    if (!endpoint || levels.length === 0) return null;
    logger.warn("A custom endpoint refused the reasoning effort.", {
      provider: this.provider,
      reason: this.#redact(message),
    });
    return sourceText("error.provider.customEndpointEffortNeeded", {
      levels: levels.join(", "),
      provider: endpoint.name,
    });
  }

  #networkFailure(message: string, endpointId: string | null): string {
    const detail = shownFailureDetail(this.#redact(message));
    const endpoint = this.options.customEndpoints?.().find((candidate) => candidate.id === endpointId);
    const host = endpoint ? URL.parse(endpoint.baseUrl)?.host : undefined;
    return endpoint && host
      ? endpointConnectionFailure({ name: endpoint.name, host }, message, detail)
      : sourceText("error.provider.piNetwork", { detail });
  }

  readonly #compactionFailure = Effect.fn("PiAgentClient.compactionFailure")(function* (
    this: PiAgentClient,
    thread: PiThread,
    failure: ProviderClientOperationError,
  ) {
    const message = failure.cause instanceof Error ? failure.cause.message : "";
    if (PI_COMPACTION_CANCELLED.test(message)) return yield* providerFailure(new CompactionCancelledError(message));
    if (PI_SUMMARY_TIMED_OUT.test(message)) {
      logger.warn("The model sent nothing for too long, so Pi stopped the compaction.", {
        provider: this.provider,
        reason: this.#redact(message),
      });
      return yield* providerFailure(new Error(sourceText("error.backend.contextCompactionTimedOut")));
    }
    const noOp = isPiCompactionNoOp(message);
    const tooSmall = isContextTooSmallFailure(message);
    if (!tooSmall && PI_SUMMARY_NEEDS_TOOLS.test(message)) {
      logger.warn("The model refused the Pi summary request because it has no tools.", {
        provider: this.provider,
        reason: this.#redact(message),
      });
      return yield* providerFailure(new Error(sourceText("error.provider.piSummaryRefused")));
    }
    if (!noOp && !tooSmall) return yield* failure;
    const reading = yield* thread.rpc.request({ type: "get_session_stats" }, 2_000).pipe(
      Effect.map((stats) => getRecord(stats, "contextUsage")),
      Effect.orElseSucceed(() => null),
    );
    const usage = decodePiContextUsage(reading);
    const compactedBefore = Option.isSome(decodePiUnknownContextUsage(reading));
    const full = Option.exists(
      usage,
      (value) => value.tokens / value.contextWindow >= CONTEXT_COMPACTION_THRESHOLD && !(noOp && exceedsWindow(value)),
    );
    if (full && tooSmall) {
      const model = yield* thread.rpc.request({ type: "get_state" }, 2_000).pipe(
        Effect.map(piStateModel),
        Effect.orElseSucceed(() => null),
      );
      return yield* providerFailure(new Error(this.#contextTooSmall(message, model?.provider ?? null)));
    }
    if (!noOp || full || (Option.isNone(usage) && !compactedBefore)) return yield* failure;
    logger.info("Pi has nothing to compact, so the session is already compact.", { provider: this.provider });
  });

  #contextTooSmall(reason: string, endpointId: string | null): string {
    logger.warn("A Pi request does not fit the model's context window.", {
      provider: this.provider,
      reason: this.#redact(reason),
    });
    const endpoint = this.options.customEndpoints?.().find((candidate) => candidate.id === endpointId);
    return contextOverflowText(
      endpoint ? { name: endpoint.name, hosted: this.options.hostedEndpoint?.(endpoint.id) === true } : null,
    );
  }

  readonly cancelCompaction = Effect.fn("PiAgentClient.cancelCompaction")(function* (
    this: PiAgentClient,
    externalThreadId: string,
  ) {
    const thread = this.#threads.get(externalThreadId);
    if (!thread || thread.turn) return;
    yield* thread.rpc.request({ type: "abort" }, PI_COMPACTION_CANCEL_TIMEOUT_MS).pipe(Effect.ignore);
  });

  #redactionCache(configs: readonly McpServerConfig[]) {
    const kept = this.#keptRedaction;
    if (
      kept &&
      kept.secretsSize === this.#secrets.size &&
      kept.mcpValuesSize === this.#mcpValues.size &&
      isCurrentWatchedEnvironment(kept.environment) &&
      (kept.configs === configs || sameMcpServerConfigList(kept.configs, configs))
    ) {
      kept.configs = configs;
      return kept;
    }
    const next: {
      configs: readonly McpServerConfig[];
      environment: WatchedMcpEnvironment;
      secretsSize: number;
      mcpValuesSize: number;
      secretValues: string[];
      modelTextMask: ModelTextMask | null;
    } = {
      configs,
      environment: watchedMcpEnvironment(configs),
      secretsSize: this.#secrets.size,
      mcpValuesSize: this.#mcpValues.size,
      secretValues: withJsonForms([...this.#secrets, ...this.#mcpValues, ...mcpSecretValues(configs)]),
      modelTextMask: null,
    };
    this.#keptRedaction = next;
    return next;
  }

  #secretValues(configs = this.options.mcpServers?.() ?? EMPTY_MCP_SERVERS): string[] {
    return this.#redactionCache(configs).secretValues;
  }

  #modelTextMask(configs: readonly McpServerConfig[]): ModelTextMask {
    const cache = this.#redactionCache(configs);
    if (cache.modelTextMask) return cache.modelTextMask;
    const shown = mcpShownServerOrigins(configs);
    const mcpValues = [...this.#mcpValues].filter((value) => !shown.has(value));
    cache.modelTextMask = modelTextMask(
      withJsonForms([...this.#secrets, ...mcpValues, ...mcpModelTextValues(configs)]),
    );
    return cache.modelTextMask;
  }

  readonly stop = Effect.fn("PiAgentClient.stop")(function* (this: PiAgentClient) {
    this.#running = false;
    this.#requests.rejectAll(sourceText("error.provider.piStopped"));
    for (const rpc of this.#starting) yield* rpc.stop();
    yield* this.#opening.withPermit(Effect.void);
    for (const thread of this.#threads.values()) yield* this.#close(thread);
    this.#threads.clear();
    this.#released.clear();
    yield* Scope.close(this.#scope, Exit.void);
    yield* this.#bridge.close().pipe(toProviderClientOperationError);
  }, Effect.uninterruptible);

  readonly #close = Effect.fn("PiAgentClient.closeThread")(function* (
    this: PiAgentClient,
    thread: PiThread,
    keepSession = true,
  ) {
    thread.closed = true;
    this.#disarmIdle(thread);
    if (thread.preparing) yield* Fiber.interrupt(thread.preparing);
    yield* Effect.gen(function* () {
      yield* thread.rpc.stop();
      if (keepSession) yield* keepEmptySession(thread.id);
      thread.mcp.close();
      yield* thread.extension.close();
    }).pipe(Effect.ensuring(thread.keyExtension ? thread.keyExtension.close().pipe(Effect.orDie) : Effect.void));
  });

  readonly releaseThread = Effect.fn("PiAgentClient.releaseThread")(function* (
    this: PiAgentClient,
    id: string,
    resumes = false,
  ) {
    const thread = this.#threads.get(id);
    if (!thread) {
      this.#released.delete(id);
      if (!resumes) this.#turnContext.forget(id);
      return;
    }
    if (thread.turn) return yield* providerFailure(new Error(sourceText("error.provider.piSessionBusy")));
    yield* this.#close(thread);
    this.#threads.delete(id);
    this.#released.delete(id);
    if (!resumes) {
      this.#turnContext.forget(id);
      this.#loopGuards.deleteSession(mcpAgentParam(thread.params) ?? null, id);
    }
  });

  readonly releaseIdleThreads = Effect.fn("PiAgentClient.releaseIdleThreads")(function* (this: PiAgentClient) {
    for (const thread of [...this.#threads.values()]) {
      if (thread.workSince !== null && !thread.turn)
        logger.warn("Memory is low, so OpenBot stops a Pi process with running background work.", {
          provider: this.provider,
          threadId: thread.id,
        });
      yield* this.#releaseIdle(thread, true);
    }
  });

  readonly #holdsWork = Effect.fn("PiAgentClient.holdsWork")(function* (this: PiAgentClient, thread: PiThread) {
    const now = Date.now();
    if (thread.workSince !== null && now - thread.workSince >= PI_WORK_HOLD_MAX_MS) {
      logger.warn("Pi background work ran past the hold limit, so OpenBot stops the Pi process.", {
        provider: this.provider,
        threadId: thread.id,
      });
      return false;
    }
    const runs = yield* thread.rpc.runsBackgroundChild();
    if (thread.turn || this.#threads.get(thread.id) !== thread) return false;
    if (thread.workCheck !== null) return true;
    if (!runs && thread.workSince === null) return false;
    thread.workSince = runs ? (thread.workSince ?? now) : null;
    this.#armIdle(thread);
    return true;
  });

  readonly #releaseIdle = Effect.fn("PiAgentClient.releaseIdle")(function* (
    this: PiAgentClient,
    thread: PiThread,
    force = false,
  ) {
    if (!force && (yield* this.#holdsWork(thread))) return;
    const done = yield* Effect.gen({ self: this }, function* () {
      if (thread.turn || this.#threads.get(thread.id) !== thread) return;
      if (thread.configured) this.#released.set(thread.id, thread.params);
      this.#threads.delete(thread.id);
      yield* this.#close(thread);
    }).pipe(thread.gate.withPermitsIfAvailable(1));
    if (Option.isNone(done) && !thread.turn && this.#threads.get(thread.id) === thread) this.#armIdle(thread);
  });

  readonly #threadExited = Effect.fn("PiAgentClient.threadExited")(function* (
    this: PiAgentClient,
    thread: PiThread,
    error: Error,
  ) {
    logger.warn("A Pi process exited. Only its thread ends.", { provider: this.provider, error: error.message });
    if (this.#threads.get(thread.id) !== thread) return;
    if (thread.configured) this.#released.set(thread.id, thread.params);
    this.#threads.delete(thread.id);
    if (thread.turn)
      yield* thread.turn.stopped || error instanceof PiProcessClosedError
        ? this.#endAfterExit(thread, error)
        : this.#finish(thread, "failed", error.message, "provider_exited");
    yield* this.#close(thread);
  });

  #endAfterExit(thread: PiThread, exit: unknown) {
    if (thread.turn?.stopped) return this.#finish(thread, "interrupted");
    const lowMemory = agentScopeLowMemoryStopText(exit, agentProviderName(this.provider));
    return this.#finish(thread, "failed", lowMemory ?? sourceText("error.provider.piThreadStopped"), "provider_exited");
  }

  readonly #markIdle = Effect.fn("PiAgentClient.markIdle")(function* (
    this: PiAgentClient,
    thread: PiThread,
    check: symbol,
  ) {
    const runs = yield* thread.rpc.runsBackgroundChild();
    if (thread.workCheck !== check) return;
    thread.workCheck = null;
    if (thread.turn || this.#threads.get(thread.id) !== thread) return;
    thread.workSince = runs ? thread.idleSince : null;
    this.#armIdle(thread);
    const idle = [...this.#threads.values()]
      .filter(
        (candidate) =>
          candidate.turn === null &&
          candidate.idleSince > 0 &&
          candidate.workCheck === null &&
          candidate.workSince === null,
      )
      .sort((left, right) => left.idleSince - right.idleSince);
    for (const candidate of idle.slice(0, Math.max(0, idle.length - PI_IDLE_THREAD_LIMIT)))
      yield* this.#releaseIdle(candidate);
  });

  #armIdle(thread: PiThread): void {
    this.#disarmIdle(thread);
    thread.idleRelease = setTimeout(() => {
      thread.idleRelease = null;
      this.#background(this.#releaseIdle(thread));
    }, PI_THREAD_IDLE_RELEASE_MS);
    thread.idleRelease.unref?.();
  }

  #disarmIdle(thread: PiThread): void {
    if (thread.idleRelease) clearTimeout(thread.idleRelease);
    thread.idleRelease = null;
  }

  readonly request = Effect.fn("PiAgentClient.request")(function* <T>(
    this: PiAgentClient,
    method: string,
    params: unknown,
    decoder: ResponseDecoder<T>,
    timeoutMs?: number,
  ): Effect.fn.Return<T, ProviderClientOperationError> {
    if (!this.running) return yield* providerFailure(new Error(sourceText("error.provider.piStopped")));
    let response: unknown;
    switch (method) {
      case "initialize":
        response = {};
        break;
      case "account/rateLimits/read":
        response = { rateLimits: null, rateLimitsByLimitId: null };
        break;
      case "plugin/list":
        response = { marketplaces: [] };
        break;
      case "account/read": {
        const models = yield* this.#models(timeoutMs, Math.max(timeoutMs ?? 0, this.#startTimeoutMs()));
        response = { account: models.length ? { type: this.provider, email: null } : null, requiresOpenaiAuth: false };
        break;
      }
      case "model/list": {
        if (!isRecord(params) || params.localPiModels !== true) yield* this.#refreshCatalog();
        const fullRead = (timeoutMs ?? PI_REQUEST_TIMEOUT_MS) >= this.#requestTimeoutMs();
        const startMs = fullRead ? Math.max(timeoutMs ?? 0, this.#startTimeoutMs()) : timeoutMs;
        response = { data: yield* this.#models(timeoutMs, startMs) };
        break;
      }
      case "thread/start":
      case "thread/resume": {
        const thread = yield* this.#opening.withPermit(this.#open(params, method === "thread/resume", true));
        const resumed = method === "thread/resume" && getString(params, "threadId") === thread.id;
        this.#turnContext.set(thread.id, params, resumed);
        response = { thread: { id: thread.id } };
        break;
      }
      case "thread/read": {
        const id = yield* providerSync(() => requiredString(params, "threadId"));
        const turns: Array<{ id: string; status?: string; startedAt?: number; items: ThreadItem[] }> = [];
        const cwd = getString(params, "cwd");
        if (isRecord(params) && params.includeTurns === true)
          yield* this.readHistory(
            {
              threadId: id,
              items: "full",
              ...(cwd ? { cwd } : {}),
            },
            (fragment) =>
              Effect.sync(() => {
                turns.unshift({
                  id: fragment.turnId,
                  ...(fragment.status ? { status: fragment.status } : {}),
                  ...(fragment.startedAt ? { startedAt: fragment.startedAt } : {}),
                  items: fragment.items,
                });
                return true;
              }),
          );
        else yield* this.#thread(id, params);
        response = { thread: { id, turns } };
        break;
      }
      case "turn/start":
      case "turn/steer": {
        const id = yield* providerSync(() => requiredString(params, "threadId"));
        const live = this.#threads.get(id);
        const model = getString(params, "model");
        if (
          method === "turn/start" &&
          this.provider === "pi" &&
          live?.configured &&
          !live.turn &&
          model &&
          (this.options.confine || this.#keptModelListing?.models !== live.modelsAtStart) &&
          !live.modelsAtStart?.some((entry) => entry.model === model)
        ) {
          const listed = this.options.confine
            ? yield* this.#models(this.#requestTimeoutMs()).pipe(Effect.orElseSucceed(() => []))
            : this.#keptModelListing?.models;
          if (listed?.some((entry) => entry.model === model)) yield* this.#releaseIdle(live, true);
        }
        const thread = yield* this.#thread(id, params);
        response = yield* thread.gate.withPermit(
          method === "turn/steer" ? this.#steer(thread, params) : this.#prompt(thread, params),
        );
        break;
      }
      case "turn/interrupt": {
        const id = yield* providerSync(() => requiredString(params, "threadId"));
        const thread = this.#threads.get(id);
        const turn = thread?.turn;
        if (thread && turn) {
          turn.stopped = true;
          yield* thread.rpc.request({ type: "clear_queue" }).pipe(Effect.ignore);
          const stopRestoreWait = thread.deferredMcp
            ? thread.rpc.request({ type: "prompt", message: `/${PI_STOP_RESTORE_WAIT_COMMAND}` }).pipe(Effect.ignore)
            : Effect.void;
          const cancelDialogs = Effect.sync(() => turn.stop.abort());
          yield* Effect.all([thread.rpc.request({ type: "abort" }), cancelDialogs, stopRestoreWait], {
            concurrency: "unbounded",
            discard: true,
          });
        }
        response = {};
        break;
      }
      case "thread/compact/start": {
        const id = yield* providerSync(() => requiredString(params, "threadId"));
        const thread = yield* this.#thread(id, params);
        yield* thread.gate
          .withPermit(thread.rpc.request({ type: "compact" }, timeoutMs ?? 120_000))
          .pipe(Effect.catch((failure) => this.#compactionFailure(thread, failure)));
        yield* thread.rpc.request({ type: "get_session_stats" }, 2_000).pipe(
          Effect.tap((stats) => Effect.sync(() => this.#notifyContextUsage(thread, stats))),
          Effect.ignore,
        );
        response = {};
        break;
      }
      default:
        return yield* providerFailure(new Error(`Pi adapter does not implement ${method}.`));
    }
    return yield* providerSync(() => decoder(response));
  });

  #requestTimeoutMs(): number {
    return this.options.requestTimeoutMs ?? PI_REQUEST_TIMEOUT_MS;
  }

  #startTimeoutMs(): number {
    return PI_START_TIMEOUT_FACTOR * this.#requestTimeoutMs();
  }

  readonly #models = Effect.fn("PiAgentClient.models")(function* (
    this: PiAgentClient,
    timeoutMs?: number,
    startMs = timeoutMs,
  ) {
    const keyProvider = this.options.keyProvider;
    if (keyProvider && !keyProvider.apiKey()) return [];
    const rpc = new PiRpc(this.#redact, this.provider);
    rpc.on("diagnostic", (text) => this.emit("diagnostic", text));
    rpc.on("record", (record) => cancelPiDialog(rpc, record));
    const inputs = yield* this.#modelListingInputs();
    const kept = this.#keptModelListing;
    const reusable =
      kept !== null &&
      kept.inputs === inputs &&
      kept.catalogRefreshes === this.#catalogRefreshes &&
      Date.now() - kept.listedAt < PI_MODEL_LISTING_REUSE_MS;
    const catalogRefreshes = this.#catalogRefreshes;
    const fresh = Effect.acquireUseRelease(
      Effect.gen({ self: this }, function* () {
        const dialogGuard = yield* scopedPiStartupDialogGuard(this.options.providerStateDirectory);
        const keyExtension = yield* this.#keyExtension();
        yield* providerSync(() =>
          this.#spawn(
            rpc,
            process.cwd(),
            [
              "--no-session",
              "--no-tools",
              "--extension",
              dialogGuard,
              ...(keyExtension ? ["--extension", keyExtension.path] : []),
            ],
            keyExtension?.environment ?? {},
          ),
        ).pipe(Effect.onError(() => (keyExtension ? keyExtension.close().pipe(Effect.orDie) : Effect.void)));
        return { connection: rpc, keyExtension };
      }),
      ({ connection }) =>
        Effect.gen({ self: this }, function* () {
          const state = yield* connection
            .request({ type: "get_state" }, startMs)
            .pipe(Effect.mapError(toPiStartTimeout(agentProviderName(this.provider))));
          const complete = keyProvider !== undefined || (yield* this.#refreshExtensionModels(connection));
          const listed = yield* connection.request({ type: "get_available_models" }, timeoutMs);
          const models: PiListedModel[] = [];
          for (const model of getArray(listed, "models")) {
            const provider = getString(model, "provider");
            const id = getString(model, "id");
            if (!provider || !id || (keyProvider && provider !== keyProvider.id)) continue;
            if (provider === "openrouter" && id.endsWith(":batch")) continue;
            const levels = piThinkingLevels(model).map((level) => (level === "off" ? "none" : level));
            const thinkingLevel = getString(state, "thinkingLevel");
            const preferred = thinkingLevel === "off" ? "none" : thinkingLevel;
            const defaultLevel =
              preferred && levels.includes(preferred)
                ? preferred
                : levels.includes("medium")
                  ? "medium"
                  : (levels.find((level) => level !== "none") ?? levels[0]);
            models.push({
              id,
              model: encodedModelId(keyProvider ? "" : `${provider}/`, id),
              displayName: getString(model, "name") ?? id,
              ...(defaultLevel === undefined ? {} : { defaultReasoningEffort: defaultLevel }),
              supportedReasoningEfforts: levels.map((reasoningEffort) => ({ reasoningEffort })),
              reasoningEffortConfigurable: levels.length > 0,
            });
          }
          if (!complete && kept?.inputs === inputs)
            models.push(...kept.models.filter((known) => !models.some(({ model }) => model === known.model)));
          return models;
        }),
      ({ connection, keyExtension }) =>
        connection
          .stop()
          .pipe(Effect.ensuring(keyExtension ? keyExtension.close().pipe(Effect.orDie) : Effect.void), Effect.orDie),
    ).pipe(
      Effect.scoped,
      Effect.tap((models) =>
        Effect.sync(() => {
          if (models.length > 0) this.#keptModelListing = { inputs, catalogRefreshes, listedAt: Date.now(), models };
        }),
      ),
    );
    const listing = reusable ? Effect.succeed(kept.models) : fresh;
    const [models, serviceTiers] = yield* Effect.all(
      [listing, this.options.serviceTiers?.() ?? Effect.succeed<ModelServiceTiers>(new Map())],
      { concurrency: "unbounded" },
    );
    return models.map(({ id, ...model }) => {
      const tiers = serviceTiers.get(id);
      return tiers ? { ...model, serviceTiers: tiers } : model;
    });
  });

  readonly #refreshExtensionModels = Effect.fn("PiAgentClient.refreshExtensionModels")(function* (
    this: PiAgentClient,
    rpc: PiRpc,
  ) {
    const startedAt = Date.now();
    const network = startedAt - this.#modelRefreshLimitedAt >= PI_CATALOG_REFRESH_REUSE_MS;
    yield* requestPiModelRefresh(rpc, network ? PI_MODEL_REFRESH_LIMIT_MS : 0);
    if (!network) return false;
    if (Date.now() - startedAt < PI_MODEL_REFRESH_LIMIT_MS) return true;
    this.#modelRefreshLimitedAt = Date.now();
    logger.warn("Pi did not finish its model refresh in time.", { provider: this.provider });
    return false;
  });

  readonly #refreshCatalog = Effect.fn("PiAgentClient.refreshCatalog")(function* (this: PiAgentClient) {
    const keyProvider = this.options.keyProvider;
    const environment: Record<string, string> = {};
    if (keyProvider) {
      const variable = PI_CATALOG_KEY_VARIABLES[keyProvider.id];
      const key = keyProvider.apiKey();
      if (!variable || !key) return;
      environment[variable] = key;
    }
    const inputs = JSON.stringify([environment, this.options.extraEnv?.() ?? {}, this.cli.executable]);
    const previous = this.#catalogRefresh;
    if (previous?.inputs === inputs && Date.now() - previous.refreshedAt < PI_CATALOG_REFRESH_REUSE_MS) return;
    const target = cliSpawnTarget(this.cli.executable, ["update", "--models"]);
    const env = { ...process.env, ...cliPathEnvironment(this.cli), ...this.options.extraEnv?.(), ...environment };
    yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* Effect.acquireRelease(
          Effect.sync(() =>
            spawn(target.command, target.args, {
              cwd: homedir(),
              env,
              stdio: "ignore",
              shell: false,
              windowsHide: process.platform === "win32",
              windowsVerbatimArguments: target.windowsVerbatimArguments,
            }),
          ),
          (child) => stopProcessTree(child).pipe(Effect.ignore),
        );
        yield* waitForSuccessfulProcess(child, PI_CATALOG_REFRESH_TIMEOUT_MS, "Pi model catalog refresh");
      }),
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          this.#catalogRefresh = { inputs, refreshedAt: Date.now() };
          this.#catalogRefreshes += 1;
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.sync(() =>
          logger.warn("Pi could not refresh its model catalog.", {
            provider: this.provider,
            error: this.#redact(String(Cause.squash(cause))),
          }),
        ),
      ),
    );
  });

  readonly #keyExtension = Effect.fn("PiAgentClient.keyExtension")(function* (this: PiAgentClient) {
    const keyProvider = this.options.keyProvider;
    const directory = this.options.providerStateDirectory;
    if (!keyProvider) {
      const endpoints = this.options.customEndpoints?.() ?? [];
      const extension = yield* createPiCustomEndpointExtension(endpoints, directory);
      for (const secret of extension?.secrets ?? []) this.#secrets.add(secret);
      return extension;
    }
    const key = keyProvider.apiKey();
    if (!key) return null;
    const extension = yield* createPiKeyExtension(keyProvider.id, key, directory);
    for (const secret of extension.secrets) this.#secrets.add(secret);
    return extension;
  });

  readonly #modelListingInputs = Effect.fn("PiAgentClient.modelListingInputs")(function* (this: PiAgentClient) {
    const keyProvider = this.options.keyProvider;
    const extraEnv = this.options.extraEnv?.() ?? {};
    const directory = piAgentDirectory({ ...process.env, ...extraEnv });
    const piFiles = yield* Effect.forEach(PI_LISTING_FILES, (name) =>
      Effect.promise(() =>
        stat(join(directory, name)).then(
          (stats) => `${stats.ino}:${stats.mtimeMs}:${stats.size}`,
          () => "missing",
        ),
      ),
    );
    return JSON.stringify([
      keyProvider?.id ?? null,
      keyProvider?.apiKey() ?? null,
      keyProvider ? null : (this.options.customEndpoints?.() ?? []),
      process.cwd(),
      extraEnv,
      this.cli.executable,
      piFiles,
    ]);
  });

  #environment(): Record<string, string> {
    const extra = this.options.extraEnv?.() ?? {};
    for (const value of Object.values(extra)) this.#secrets.add(value);
    const environment: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined) environment[key] = value;
    return { ...environment, ...cliPathEnvironment(this.cli), ...extra };
  }

  #spawn(rpc: PiRpc, cwd: string, args: string[], environment: Record<string, string>): void {
    const target = cliSpawnTarget(this.cli.executable, ["--mode", "rpc", ...args]);
    const confined = this.options.confine?.(target);
    rpc.start(confined ?? target, cwd, { ...this.#environment(), ...environment }, confined !== undefined);
  }

  readonly #open = Effect.fn("PiAgentClient.openThread")(function* (
    this: PiAgentClient,
    params: unknown,
    resume: boolean,
    configured: boolean,
  ): Effect.fn.Return<PiThread, ProviderClientOperationError> {
    const requestedId = getString(params, "threadId");
    if (resume && requestedId) {
      const live = this.#threads.get(requestedId);
      const nextTools = dynamicToolsKey(params);
      const toolsChanged = live !== undefined && nextTools !== null && nextTools !== dynamicToolsKey(live.params);
      if (live && (live.configured || !configured) && !toolsChanged) return live;
      if (live) {
        const replaced = yield* live.gate.withPermit(
          Effect.gen({ self: this }, function* () {
            if (live.turn) return false;
            this.#threads.delete(requestedId);
            yield* this.#close(live);
            return true;
          }),
        );
        if (!replaced) return live;
      }
      yield* requireSessionFile(requestedId);
    }
    const cwd = yield* providerSync(() => requiredString(params, "cwd"));
    let thread: PiThread | null = null;
    let extension: PiMcpExtension | null = null;
    let keyExtension: PiMcpExtension | null = null;
    const rpc = new PiRpc(this.#redact, this.provider);
    let retained = false;
    const mcp = yield* this.#bridge
      .createSession(
        requestedId ?? randomUUID(),
        getArray(params, "dynamicTools").filter(isDynamicToolNamespace),
        () => thread?.turn?.id ?? null,
        (call, signal, detachAfterMs) => this.#callTool(call, signal, detachAfterMs),
      )
      .pipe(toProviderClientOperationError);
    this.#starting.add(rpc);
    const model = getString(params, "model");
    const selection = model ? piModelSelection(this.provider, model) : undefined;
    const modelKey = selection ? `${selection.provider}/${selection.modelId}` : undefined;
    const opened = yield* Effect.gen({ self: this }, function* () {
      const usable = yield* usableMcpServers(
        sessionMcpServers(this.options.mcpServers, sessionMcpScope(params)),
        this.options.mcpToolRuntimes?.(),
        this.options.mcpEndpoint,
        mcpAgentParam(params),
      ).pipe(toProviderClientOperationError);
      const handoff = claudeMcpServers(usable);
      this.options.reportMcpDrops?.(this.provider, handoff.dropped);
      const boundHttpServers = new Set(
        usable.flatMap((server) =>
          server.error === undefined &&
          server.config.transport === "http" &&
          !server.proxied &&
          server.config.id !== GITHUB_CONNECTOR_MCP_SERVER_ID
            ? [server.config.name]
            : [],
        ),
      );
      const relay = this.options.profileGeneration
        ? undefined
        : {
            environment: this.#environment(),
            cwd,
            confine: this.options.confine !== undefined,
            boundHttpServers,
          };
      extension = yield* createPiMcpExtension(handoff.servers, mcp, this.options.providerStateDirectory, relay);
      for (const value of extension.secrets) this.#mcpValues.add(value);
      keyExtension = yield* this.#keyExtension();
      const mcpServerKeys = piMcpServerKeys(handoff.servers);
      const refusedMcpServers = new Set<string>();
      const chat = mcpSessionChat(sessionMcpScope(params));
      rpc.on("diagnostic", (text) => this.emit("diagnostic", text, { duringStop: thread?.closed ?? false }));
      rpc.on("record", (record) => {
        if (record.type === "extension_ui_request" && record.method === "notify")
          for (const name of this.#reportMcpStartFailures(mcpServerKeys, getString(record, "message") ?? "", chat))
            refusedMcpServers.add(name);
        if (thread && !thread.closed) this.#record(thread, record);
        else cancelPiDialog(rpc, record);
      });
      rpc.on("exit", (error) => {
        if (thread?.closed) return;
        if (thread && this.#threads.get(thread.id) === thread) {
          this.#background(this.#threadExited(thread, error));
          return;
        }
        if (thread?.turn) this.#background(this.#finish(thread, "failed", error.message, "provider_exited"));
        this.emit("exit", error);
      });
      const startsOnSession = resume && requestedId && (yield* piSessionOpensAtStart(requestedId));
      const switchesSession = resume && requestedId && !startsOnSession;
      const args = keyExtension ? ["--extension", keyExtension.path] : [];
      const withExtensions = modelKey !== undefined && extensionModels.has(modelKey);
      const dialogGuard = ["--extension", yield* writePiStartupDialogGuard(dirname(extension.path))];
      args.push(
        ...(this.options.profileGeneration
          ? ["--no-tools", ...(withExtensions ? dialogGuard : ["--no-extensions"]), "--no-mcp"]
          : [
              ...dialogGuard,
              "--extension",
              extension.path,
              "--extension",
              yield* writePiNulTextExtension(dirname(extension.path)),
            ]),
      );
      if (!this.options.profileGeneration && process.platform === "win32")
        args.push(...(yield* piWindowsShellArguments(cwd, this.#environment())));
      args.push(...(yield* piInstructionArguments(extension.path, getString(params, "developerInstructions"))));
      if (!this.#running) return yield* providerFailure(new Error(sourceText("error.provider.piStopped")));
      const environment = { ...extension?.environment, ...keyExtension?.environment };
      const sessionArgs = startsOnSession && requestedId ? ["--session", requestedId] : [];
      const modelsAtStart = this.#keptModelListing?.models;
      yield* providerSync(() =>
        withWindowsBlockNamed(agentProviderName(this.provider), () =>
          this.#spawn(rpc, cwd, [...sessionArgs, ...args], environment),
        ),
      );
      if (switchesSession) {
        const loaded = yield* piSetupRequest(
          rpc,
          this.provider,
          { type: "switch_session", sessionPath: requestedId },
          PI_START_TIMEOUT_MS,
        );
        if (loaded.cancelled === true)
          return yield* providerFailure(new Error(sourceText("error.provider.piResumeCancelled")));
      }
      const state = yield* piSetupRequest(
        rpc,
        this.provider,
        { type: "get_state" },
        switchesSession ? undefined : PI_START_TIMEOUT_MS,
      );
      const id = getString(state, "sessionFile");
      if (!id || (resume && id !== requestedId))
        return yield* providerFailure(new Error(sourceText("error.provider.piSessionIdentity")));
      if (this.options.profileGeneration && selection && modelKey && !withExtensions) {
        const listed = yield* piSetupRequest(rpc, this.provider, { type: "get_available_models" });
        const known = getArray(listed, "models").some(
          (item) => getString(item, "provider") === selection.provider && getString(item, "id") === selection.modelId,
        );
        if (!known) {
          extensionModels.add(modelKey);
          return null;
        }
      }
      mcp.setThreadId(id);
      thread = {
        id,
        modelsAtStart,
        cwd,
        params,
        rpc,
        mcp,
        extension,
        keyExtension,
        deferredMcp: !this.options.profileGeneration && Object.keys(handoff.servers).length > 0,
        turn: null,
        closed: false,
        gate: Semaphore.makeUnsafe(1),
        configured,
        idleRelease: null,
        idleSince: 0,
        workSince: null,
        workCheck: null,
        heldRecords: null,
        compactions: 0,
        compacting: false,
        compactedSizeUnread: resume,
        preparedInstalled: false,
        preparing: null,
        handoff: Semaphore.makeUnsafe(1),
        launch: { args, environment, refusedMcpServers },
      };
      yield* rpc.keepSessionChildren();
      yield* this.#configure(thread, params);
      this.#threads.set(id, thread);
      this.#released.delete(id);
      this.#armIdle(thread);
      retained = true;
      return thread;
    }).pipe(
      Effect.ensuring(
        Effect.gen({ self: this }, function* () {
          this.#starting.delete(rpc);
          if (retained) return;
          yield* rpc.stop().pipe(Effect.orDie);
          mcp.close();
          if (extension) yield* extension.close().pipe(Effect.orDie);
          if (keyExtension) yield* keyExtension.close().pipe(Effect.orDie);
        }),
      ),
    );
    if (opened) return opened;
    return yield* this.#open(params, resume, configured).pipe(
      Effect.tapError(() => Effect.sync(() => modelKey && extensionModels.delete(modelKey))),
    );
  });

  readonly samplePromptSuggestion = Effect.fn("PiAgentClient.samplePromptSuggestion")(
    function* (this: PiAgentClient, threadId: string, _turnId: string, prompt: string) {
      const thread = this.#threads.get(threadId);
      if (!thread || thread.closed || thread.turn || this.options.profileGeneration) return null;
      const live = yield* thread.rpc.request({ type: "get_state" });
      const model = getRecord(live, "model");
      const provider = getString(model, "provider");
      const modelId = getString(model, "id");
      if (getString(live, "sessionFile") !== threadId || !provider || !modelId) return null;
      const thinkingLevel = getString(live, "thinkingLevel");
      const session = yield* providerCall(() => stat(threadId));
      if (session.size > PI_PROMPT_SUGGESTION_MAX_SESSION_BYTES) return null;
      yield* removeStaleSuggestionFolders().pipe(Effect.ignore);
      const folder = yield* Effect.acquireRelease(
        providerCall(() => mkdtemp(join(tmpdir(), PI_PROMPT_SUGGESTION_FOLDER_PREFIX))),
        (path) => providerCall(() => rm(path, { recursive: true, force: true })).pipe(Effect.ignore),
      );
      const bytes = yield* providerCall(() => readFile(threadId));
      const end = bytes.lastIndexOf(10);
      if (end === -1) return null;
      const copy = join(folder, basename(threadId));
      const guard = join(folder, "guard.mjs");
      yield* providerCall(() => writeFile(copy, bytes.subarray(0, end + 1), { mode: 0o600 }));
      yield* providerCall(() => writeFile(guard, PI_PROMPT_SUGGESTION_GUARD, { mode: 0o600 }));
      const rpc = new PiRpc(this.#redact, this.provider);
      const reply = Deferred.makeUnsafe<string | null>();
      let replyText: string | null = null;
      rpc.on("record", (record) => {
        cancelPiDialog(rpc, record);
        if (record.type === "message_end") {
          const message = getRecord(record, "message");
          if (getString(message, "role") !== "assistant") return;
          replyText = getString(message, "stopReason") === "stop" ? piText(message?.content) : null;
        } else if (record.type === "agent_settled") Deferred.doneUnsafe(reply, Effect.succeed(replyText));
      });
      rpc.on("exit", () => Deferred.doneUnsafe(reply, Effect.succeed(null)));
      yield* Effect.acquireRelease(
        providerSync(() =>
          this.#spawn(
            rpc,
            thread.cwd,
            [...thread.launch.args, "--extension", guard, "--session", copy],
            piEnvironmentWithoutServers(thread.launch.environment, thread.launch.refusedMcpServers),
          ),
        ),
        () => rpc.stop().pipe(Effect.ignore),
      );
      yield* selectPiModel(rpc, this.provider, { provider, modelId }, this.#startTimeoutMs());
      if (thinkingLevel) yield* rpc.request({ type: "set_thinking_level", level: thinkingLevel });
      yield* rpc.request({ type: "prompt", message: prompt });
      return yield* Deferred.await(reply);
    },
    Effect.scoped,
    Effect.timeoutOrElse({ duration: PI_PROMPT_SUGGESTION_TIMEOUT_MS, orElse: () => Effect.succeed(null) }),
  );

  readonly #thread = Effect.fn("PiAgentClient.thread")(function* (
    this: PiAgentClient,
    id: string,
    params: unknown,
  ): Effect.fn.Return<PiThread, ProviderClientOperationError> {
    const existing = this.#threads.get(id);
    if (existing) return existing;
    const saved = this.#released.get(id);
    return yield* this.#opening.withPermit(
      this.#open(
        { ...(isRecord(saved) ? saved : {}), ...(isRecord(params) ? params : {}), threadId: id },
        true,
        isRecord(saved),
      ),
    );
  });

  readonly #lostSession = Effect.fn("PiAgentClient.lostSession")(function* (
    this: PiAgentClient,
    thread: PiThread,
    failure: ProviderClientOperationError,
  ) {
    const lost =
      failure.cause instanceof Error &&
      PI_SESSION_WRITE_FAILURE.test(failure.cause.message) &&
      (yield* sessionFileMissing(thread.id));
    if (!lost) return yield* failure;
    logger.warn("A Pi session file is gone. The chat continues in a new session.", { provider: this.provider });
    if (this.#threads.get(thread.id) === thread) this.#threads.delete(thread.id);
    this.#released.delete(thread.id);
    this.#turnContext.forget(thread.id);
    yield* this.#close(thread, false);
    return yield* providerFailure(new MissingPiSessionError());
  });

  readonly #configure = Effect.fn("PiAgentClient.configure")(function* (
    this: PiAgentClient,
    thread: PiThread,
    params: unknown,
  ) {
    const model = getString(params, "model");
    if (model) {
      const selection = piModelSelection(this.provider, model);
      if (!selection) return yield* providerFailure(new Error(sourceText("error.provider.piModelInvalid")));
      yield* selectPiModel(thread.rpc, this.provider, selection);
    }
    if (this.options.serviceTiers && thread.keyExtension && isRecord(params) && "serviceTier" in params)
      yield* writePiServiceTier(thread.keyExtension.path, params.serviceTier).pipe(
        Effect.catch((failure) =>
          Effect.sync(() =>
            logger.warn("Pi could not save the speed of the turn.", {
              provider: this.provider,
              error: this.#redact(String(failure)),
            }),
          ),
        ),
      );
    const effort = getString(params, "effort") ?? getString(params, "reasoningEffort");
    if (effort)
      yield* piSetupRequest(thread.rpc, this.provider, {
        type: "set_thinking_level",
        level: effort === "none" ? "off" : effort,
      });
    if (!model && !effort) return;
    const saved = isRecord(thread.params) ? thread.params : {};
    thread.params = { ...saved, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  });

  readonly #modelReadsImages = Effect.fn("PiAgentClient.modelReadsImages")(function* (
    this: PiAgentClient,
    thread: PiThread,
  ) {
    const state = yield* piSetupRequest(thread.rpc, this.provider, { type: "get_state" });
    const input = getArray(getRecord(state, "model"), "input");
    return input.length === 0 || input.includes("image");
  });

  readonly #prompt = Effect.fn("PiAgentClient.prompt")(function* (
    this: PiAgentClient,
    thread: PiThread,
    params: unknown,
  ) {
    if (thread.turn) return yield* providerFailure(this.#turnActiveError(thread.turn));
    yield* this.#configure(thread, params).pipe(Effect.catch((failure) => this.#lostSession(thread, failure)));
    const prompt = yield* piPrompt(params);
    if (this.options.profileGeneration && prompt.images && !(yield* this.#modelReadsImages(thread)))
      return yield* providerFailure(new Error(sourceText("error.workflow.modelImageUnsupported")));
    if (!this.#running) return yield* providerFailure(new Error(sourceText("error.provider.piStopped")));
    if (thread.turn) return yield* providerFailure(this.#turnActiveError(thread.turn));
    const context = this.#turnContext.take(thread.id, params, prompt.message.startsWith("/"));
    const message = context.length > 0 ? [...context, prompt.message].join("\n\n") : prompt.message;
    const turn = this.#openTurn(
      thread,
      getString(params, "clientTurnId") ?? getString(params, "clientUserMessageId") ?? randomUUID(),
    );
    this.#addUserMessage(turn, prompt.message);
    this.#notify("turn/started", thread, { turn: { id: turn.id, status: "inProgress" } });
    const fail = (failure: ProviderClientOperationError) =>
      thread.turn !== turn
        ? Effect.void
        : turn.stopped || failure.cause instanceof PiProcessClosedError
          ? this.#endAfterExit(thread, failure.cause)
          : this.#finish(thread, "failed", this.#redact(String(failure.cause)), classifyFailure(failure.cause));
    let answered = false;
    yield* Effect.forkIn(
      thread.rpc.request({ type: "prompt", ...prompt, message }, null).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            answered = true;
          }),
        ),
        Effect.flatMap((response) =>
          response.disposition === "handled" && thread.turn === turn
            ? this.#finish(thread, "completed", undefined, undefined, true)
            : Effect.void,
        ),
        Effect.catch(fail),
      ),
      this.#scope,
      { startImmediately: true },
    );
    yield* Effect.forkIn(
      Effect.sleep(this.options.requestTimeoutMs ?? PI_REQUEST_TIMEOUT_MS).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            answered || thread.turn !== turn
              ? Effect.void
              : thread.rpc.request({ type: "get_state" }, this.options.requestTimeoutMs).pipe(
                  Effect.flatMap((state) =>
                    answered || turn.waitingOnUser > 0 || state.isStreaming === true || state.isCompacting === true
                      ? Effect.void
                      : fail(providerFailure(new RequestTimeoutError("Pi", "prompt"))),
                  ),
                  Effect.catch((failure) => (answered ? Effect.void : fail(failure))),
                ),
          ),
        ),
      ),
      this.#scope,
    );
    yield* Effect.forkIn(this.#watchStall(thread, turn), this.#scope);
    return { turn: { id: turn.id, status: "inProgress" }, turnId: turn.id };
  });

  #turnActiveError(turn: PiTurn): Error {
    return turn.unprompted
      ? new ProviderTurnActiveError(agentProviderName(this.provider))
      : new Error(sourceText("error.provider.piSessionBusy"));
  }

  #openTurn(thread: PiThread, id: string, unprompted = false): PiTurn {
    const turn: PiTurn = {
      id,
      startedAt: Date.now() / 1_000,
      messageIndex: 0,
      items: new Map(),
      failedAnswerIds: [],
      retried: false,
      stopped: false,
      failure: null,
      shownFailure: null,
      failureCause: null,
      providerForbidden: false,
      finishing: false,
      writesFileChange: false,
      lastActivityAt: Date.now(),
      openTools: new Set(),
      waitingOnUser: 0,
      stop: new AbortController(),
      dialogsAfterStop: 0,
      compaction: null,
      runEnded: false,
      runAborted: false,
      compactionFailure: null,
      cutShort: false,
      overflowed: false,
      stalled: null,
      repeating: false,
      textWatch: new RunawayRepetitionWatch(),
      thinkingWatch: new RunawayRepetitionWatch(),
      unprompted,
    };
    thread.turn = turn;
    this.#disarmIdle(thread);
    return turn;
  }

  #openSelfStartedTurn(thread: PiThread): void {
    const turn = this.#openTurn(thread, randomUUID(), true);
    this.#notify("turn/started", thread, { turn: { id: turn.id, status: "inProgress" }, unprompted: true });
    this.#background(this.#watchStall(thread, turn));
  }

  readonly #watchStall = Effect.fn("PiAgentClient.watchStall")(function* (
    this: PiAgentClient,
    thread: PiThread,
    turn: PiTurn,
  ) {
    while (thread.turn === turn && !turn.finishing && !turn.stopped) {
      const limitedCompaction = turn.compaction?.reason === "manual" ? null : turn.compaction;
      const compactionLeft = limitedCompaction
        ? limitedCompaction.startedAt + this.#turnCompactionLimitMs(thread) - Date.now()
        : Number.POSITIVE_INFINITY;
      if (compactionLeft <= 0) {
        yield* this.#endStalledCompaction(thread, turn);
        continue;
      }
      const silentFor = Date.now() - turn.lastActivityAt;
      if (silentFor < PI_TURN_STALL_MS || turn.openTools.size > 0 || turn.waitingOnUser > 0 || turn.compaction) {
        const untilLimit = silentFor < PI_TURN_STALL_MS ? PI_TURN_STALL_MS - silentFor : PI_TURN_STALL_MS;
        const asleep = yield* sleepMeasuringSystemSleep(Math.min(untilLimit, compactionLeft, PI_STALL_CHECK_MS));
        turn.lastActivityAt = skipSystemSleep(turn.lastActivityAt, asleep);
        if (turn.compaction) turn.compaction.startedAt = skipSystemSleep(turn.compaction.startedAt, asleep);
        continue;
      }
      this.emit("diagnostic", `Pi sent nothing for ${silentFor} ms; ending turn ${turn.id}.`);
      yield* this.#endStalledTurn(thread, turn, true);
    }
  });

  readonly #endStalledTurn = Effect.fn("PiAgentClient.endStalledTurn")(function* (
    this: PiAgentClient,
    thread: PiThread,
    turn: PiTurn,
    stopPi: boolean,
  ) {
    const failure = this.#turnStalledText();
    turn.stalled = failure;
    if (stopPi) {
      yield* thread.rpc.request({ type: "clear_queue" }).pipe(Effect.ignore);
      yield* thread.rpc.request({ type: "abort" }).pipe(Effect.ignore);
    }
    if (thread.turn !== turn) return;
    yield* this.#finish(thread, "failed", failure, "stalled");
  });

  #turnStalledText(): string {
    return sourceText("error.agent.turnStalled", { provider: agentProviderName(this.provider) });
  }

  readonly #endStalledCompaction = Effect.fn("PiAgentClient.endStalledCompaction")(function* (
    this: PiAgentClient,
    thread: PiThread,
    turn: PiTurn,
  ) {
    const { reason, startedAt } = turn.compaction ?? { reason: null, startedAt: Date.now() };
    this.emit("diagnostic", `Pi compacted for ${Date.now() - startedAt} ms; stopping it in turn ${turn.id}.`);
    this.#notify("openbot/context-compaction", thread, { status: "running", startedAt });
    this.#notify("openbot/context-compaction", thread, { status: "failed" });
    turn.compaction = null;
    if (!turn.runEnded) return yield* this.#abortUnansweredRun(thread, turn);
    thread.heldRecords ??= [];
    const queueWasEmpty = yield* this.#clearQueue(thread);
    const stopped = yield* thread.rpc.request({ type: "abort" }).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (thread.turn !== turn) return;
    thread.compacting = false;
    if (turn.stopped) return yield* this.#finish(thread, "interrupted");
    if (reason === "overflow" || !queueWasEmpty || !stopped) return yield* this.#endStalledTurn(thread, turn, false);
    if (turn.failure) return yield* this.#finish(thread, "failed", turn.failure, turn.failureCause ?? undefined);
    yield* this.#finish(thread, "completed");
  });

  readonly #abortUnansweredRun = Effect.fn("PiAgentClient.abortUnansweredRun")(function* (
    this: PiAgentClient,
    thread: PiThread,
    turn: PiTurn,
  ) {
    turn.runAborted = true;
    turn.lastActivityAt = Date.now();
    if (!(yield* this.#clearQueue(thread))) turn.stalled = this.#turnStalledText();
    yield* thread.rpc.request({ type: "abort" }).pipe(Effect.ignore);
  });

  readonly #clearQueue = Effect.fn("PiAgentClient.clearQueue")(function* (this: PiAgentClient, thread: PiThread) {
    const cleared = yield* thread.rpc.request({ type: "clear_queue" }).pipe(Effect.option);
    return Option.match(cleared, {
      onNone: () => false,
      onSome: (queue) => getArray(queue, "steering").length + getArray(queue, "followUp").length === 0,
    });
  });

  readonly #stopRepetition = Effect.fn("PiAgentClient.stopRepetition")(function* (
    this: PiAgentClient,
    thread: PiThread,
    turn: PiTurn,
  ) {
    if (thread.turn !== turn || turn.finishing || turn.stopped || turn.stalled) return;
    this.emit("diagnostic", `Pi repeated the same output; ending turn ${turn.id}.`);
    const failure = sourceText("error.agent.repetitionStopped", { provider: agentProviderName(this.provider) });
    turn.stalled = failure;
    turn.repeating = true;
    yield* thread.rpc.request({ type: "clear_queue" }).pipe(Effect.ignore);
    yield* thread.rpc.request({ type: "abort" }).pipe(Effect.ignore);
    yield* this.#finish(thread, "failed", failure, "turn_limit");
  });

  readonly #steer = Effect.fn("PiAgentClient.steer")(function* (
    this: PiAgentClient,
    thread: PiThread,
    params: unknown,
  ) {
    const turn = thread.turn;
    if (!turn || turn.id !== getString(params, "expectedTurnId") || turn.stopped || turn.finishing)
      return yield* providerFailure(new Error(sourceText("error.backend.steerTurnChanged")));
    const prompt = yield* piPrompt(params);
    yield* thread.rpc
      .request({ type: "steer", ...prompt }, this.options.requestTimeoutMs)
      .pipe(
        Effect.tapError((failure) =>
          failure.cause instanceof RequestTimeoutError ? this.#dropSteer(thread, turn, prompt.message) : Effect.void,
        ),
      );
    if (thread.turn !== turn || turn.finishing || turn.stopped) {
      yield* thread.rpc.request({ type: "clear_queue" }).pipe(Effect.ignore);
      return yield* providerFailure(new Error(sourceText("error.backend.steerTurnChanged")));
    }
    this.#turnContext.rememberUserLanguage(thread.id, params);
    if (isRecord(params) && Array.isArray(params.input)) this.#turnContext.noteSteer(thread.id, params.input);
    this.#addUserMessage(turn, withoutTurnContext(prompt.message));
    return { turn: { id: turn.id, status: "inProgress" }, turnId: turn.id };
  });

  readonly #dropSteer = Effect.fn("PiAgentClient.dropSteer")(
    function* (this: PiAgentClient, thread: PiThread, turn: PiTurn, message: string) {
      const cleared = yield* thread.rpc.request({ type: "clear_queue" });
      const steering = getArray(cleared, "steering").filter(isString);
      const index = steering.indexOf(message);
      if (index >= 0) steering.splice(index, 1);
      for (const text of steering) {
        if (thread.turn !== turn || turn.stopped || turn.finishing) return;
        yield* thread.rpc
          .request({ type: "steer", message: text })
          .pipe(
            Effect.catch((failure) => Effect.sync(() => this.emit("diagnostic", this.#redact(String(failure.cause))))),
          );
      }
    },
    (effect) => Effect.ignore(effect),
  );

  #addUserMessage(turn: PiTurn, message: string): void {
    const id = `${turn.id}:user:${randomUUID()}`;
    const text = redactMcpValues(redactSecrets(message), this.#secretValues(), redactSecrets);
    turn.items.set(id, { id, type: "userMessage", content: [{ type: "text", text }] });
  }

  promptCacheTtlMs(externalThreadId: string): number | null {
    return this.#cacheTtls.get(externalThreadId) ?? null;
  }

  #observeCacheWrite(threadId: string, usage: DynamicRecord | null): void {
    const written = typeof usage?.cacheWrite === "number" ? usage.cacheWrite : 0;
    const writtenForHour = typeof usage?.cacheWrite1h === "number" ? usage.cacheWrite1h : 0;
    if (written <= 0) return;
    if (writtenForHour >= written) this.#cacheTtls.set(threadId, PI_LONG_CACHE_TTL_MS);
    else this.#cacheTtls.delete(threadId);
  }

  readonly #readCompactedSize = Effect.fn("PiAgentClient.readCompactedSize")(function* (
    this: PiAgentClient,
    thread: PiThread,
    turn: PiTurn,
  ) {
    thread.compactedSizeUnread = false;
    const stats = yield* thread.rpc
      .request({ type: "get_session_stats" }, 2_000)
      .pipe(Effect.orElseSucceed(() => null));
    const measured = Option.exists(
      decodePiContextUsage(getRecord(stats, "contextUsage")),
      (usage) => !exceedsWindow(usage),
    );
    if (measured && thread.turn === turn && !turn.finishing) this.#notifyContextUsage(thread, stats);
    else thread.compactedSizeUnread = true;
  });

  #notifyContextUsage(thread: PiThread, stats: unknown): void {
    const reading = getRecord(stats, "contextUsage");
    const context = decodePiContextUsage(reading);
    if (Option.isSome(context)) {
      if (exceedsWindow(context.value)) return;
      this.#notify("thread/tokenUsage/updated", thread, {
        tokenUsage: {
          last: { totalTokens: context.value.tokens },
          modelContextWindow: context.value.contextWindow,
          estimated: true,
        },
      });
      return;
    }
    const unknown = decodePiUnknownContextUsage(reading);
    if (Option.isNone(unknown)) return;
    this.#notify("thread/tokenUsage/updated", thread, {
      tokenUsage: { last: { totalTokens: null }, modelContextWindow: unknown.value.contextWindow },
    });
  }

  #showFileChangeBeingWritten(thread: PiThread, turn: PiTurn, tool: string | null): void {
    if (tool !== "write" && tool !== "edit") return;
    const item = { type: "dynamicToolCall", tool };
    const detail = toolProgressText(item, false);
    if (!detail) return;
    turn.writesFileChange = true;
    this.#notify("openbot/turn-progress", thread, { detail, activity: toolActivity(item, false), running: true });
  }

  #completeUnendedText(thread: PiThread, turn: PiTurn): void {
    const unended = `${turn.id}:message:${turn.messageIndex}:`;
    const answers: ThreadItem[] = [];
    for (const [id, item] of turn.items)
      if (id.startsWith(unended) && item.type === "agentMessage" && item.text?.trim())
        answers.push({ ...item, phase: "final_answer" });
    const replacedAnswerIds = this.#replaceFailedAnswers(turn, answers, false);
    this.#completeFailedAnswers(thread, turn);
    for (const item of answers) {
      if (item.id) turn.items.set(item.id, item);
      this.#notify("item/completed", thread, { item: item === answers[0] ? { ...item, replacedAnswerIds } : item });
    }
  }

  #replaceFailedAnswers(turn: PiTurn, answers: readonly ThreadItem[], complete: boolean): string[] {
    const [answer, ...rest] = answers;
    if (!answer || !turn.retried) return [];
    const failedText = answersText(turn.failedAnswerIds.flatMap((id) => turn.items.get(id) ?? []));
    if (!complete && failedText.length > answersText(answers).length) {
      answer.text = failedText;
      for (const item of rest) item.phase = "commentary";
    }
    const replaced = turn.failedAnswerIds;
    turn.failedAnswerIds = [];
    for (const id of replaced) turn.items.delete(id);
    return replaced;
  }

  #completeFailedAnswers(thread: PiThread, turn: PiTurn): void {
    for (const id of turn.failedAnswerIds) {
      const item = turn.items.get(id);
      if (item) this.#notify("item/completed", thread, { item });
    }
    turn.failedAnswerIds = [];
  }

  #notify(method: string, thread: PiThread, params: DynamicRecord): void {
    const safe =
      method === "openbot/usage" ||
      method === "thread/tokenUsage/updated" ||
      method === "turn/started" ||
      method === "turn/completed"
        ? params
        : this.#safeParams(method, params);
    this.emit("notification", {
      method,
      params: {
        threadId: thread.id,
        ...(thread.turn ? { turnId: thread.turn.id } : {}),
        ...(isRecord(safe) ? safe : {}),
      },
    });
  }
  #background(effect: Effect.Effect<void, ProviderClientOperationError>): void {
    void runCauseEffect(
      Effect.forkIn(
        effect.pipe(
          Effect.catch((failure) => Effect.sync(() => this.emit("diagnostic", this.#redact(String(failure.cause))))),
        ),
        this.#scope,
      ),
    ).catch(() => undefined);
  }

  #reportMcpStartFailures(keys: ReadonlyMap<string, string>, message: string, chat: McpSessionChat | null): string[] {
    const failures = piMcpStartFailures(message, keys);
    for (const failure of failures)
      this.emit("notification", {
        method: "mcpServer/startupStatus/updated",
        params: { ...failure, error: this.#redact(failure.error), chat },
      });
    return failures.flatMap(({ name, failureReason }) => (failureReason === "reauthenticationRequired" ? [name] : []));
  }

  #record(thread: PiThread, record: DynamicRecord): void {
    if (record.type === "extension_ui_request") {
      this.#background(this.#ui(thread, record));
      return;
    }
    if (record.type === "compaction_start") {
      thread.compactions += 1;
      thread.compacting = true;
    } else if (record.type === "compaction_end") {
      thread.compacting = false;
      if (isRecord(record.result)) thread.compactedSizeUnread = true;
      if (thread.preparedInstalled) this.#background(this.#clearPreparedCompaction(thread));
    }
    if (thread.heldRecords) {
      thread.heldRecords.push(record);
      return;
    }
    if (record.type === "compaction_end") this.#turnContext.noteCompaction(thread.id);
    if (record.type === "agent_start" && !this.options.profileGeneration && this.#threads.get(thread.id) === thread) {
      if (thread.turn?.finishing) {
        thread.heldRecords = [record];
        return;
      }
      if (!thread.turn) this.#openSelfStartedTurn(thread);
    }
    const turn = thread.turn;
    if (!turn || turn.finishing) return;
    turn.lastActivityAt = Date.now();
    if (record.type === "agent_settled") {
      const failure = turn.stalled ?? turn.failure;
      thread.heldRecords ??= [];
      this.#background(
        this.#finish(
          thread,
          turn.stalled || (!turn.stopped && failure) ? "failed" : turn.stopped ? "interrupted" : "completed",
          failure ?? undefined,
          turn.repeating ? "turn_limit" : turn.stalled ? "stalled" : (turn.failureCause ?? undefined),
        ),
      );
    } else if (record.type === "agent_start" || record.type === "agent_end") {
      turn.runEnded = record.type === "agent_end";
    } else if (record.type === "auto_retry_start") {
      turn.retried = true;
    } else if (record.type === "compaction_start") {
      turn.compaction = { reason: getString(record, "reason") ?? null, startedAt: Date.now() };
    } else if (record.type === "compaction_end") {
      turn.compaction = null;
      this.#noteCompactionEnd(turn, record);
    } else if (record.type === "message_update") {
      const update = getRecord(record, "assistantMessageEvent");
      const kind = getString(update, "type");
      if (kind === "toolcall_start") {
        this.#showFileChangeBeingWritten(thread, turn, getString(update, "toolName"));
        return;
      }
      if (kind !== "text_delta" && kind !== "thinking_delta") return;
      const delta = getString(update, "delta") ?? "";
      const index = isRecord(update) && typeof update.contentIndex === "number" ? update.contentIndex : 0;
      const id = `${turn.id}:message:${turn.messageIndex}:${kind === "text_delta" ? "text" : "thinking"}:${index}`;
      const item =
        turn.items.get(id) ??
        (kind === "text_delta"
          ? { id, type: "agentMessage", phase: "commentary", text: "" }
          : { id, type: "reasoning", text: "" });
      if (!turn.items.has(id)) this.#notify("item/started", thread, { item });
      item.text = (item.text ?? "") + delta;
      turn.items.set(id, item);
      this.#notify(kind === "text_delta" ? "item/agentMessage/delta" : "item/reasoning/summaryTextDelta", thread, {
        itemId: id,
        delta,
        summaryIndex: 0,
      });
      if ((kind === "text_delta" ? turn.textWatch : turn.thinkingWatch).feed(delta))
        this.#background(this.#stopRepetition(thread, turn));
    } else if (record.type === "message_end") {
      const message = getRecord(record, "message");
      if (getString(message, "role") !== "assistant") return;
      this.#observeCacheWrite(thread.id, getRecord(message, "usage"));
      const id = `${turn.id}:message:${turn.messageIndex++}`;
      turn.textWatch = new RunawayRepetitionWatch();
      turn.thinkingWatch = new RunawayRepetitionWatch();
      for (const key of turn.items.keys()) if (key.startsWith(`${id}:`)) turn.items.delete(key);
      const stop = getString(message, "stopReason");
      const toolsWillRun = stop !== "error" && stop !== "aborted";
      if (toolsWillRun && thread.compactedSizeUnread) this.#background(this.#readCompactedSize(thread, turn));
      turn.cutShort = stop === "length";
      turn.overflowed = false;
      if (turn.writesFileChange && !toolsWillRun)
        this.#notify("openbot/turn-progress", thread, { detail: sourceText("status.messaging.working") });
      turn.writesFileChange = false;
      const items = piMessageItems(message, id);
      const complete = toolsWillRun && !items.some((item) => item.type === "dynamicToolCall");
      const answers = items.filter(isPiAnswer);
      const replacedAnswerIds = this.#replaceFailedAnswers(turn, answers, complete);
      if (complete) {
        this.#completeFailedAnswers(thread, turn);
        turn.retried = false;
      }
      for (const item of items) {
        if (item.id) turn.items.set(item.id, item);
        if (toolsWillRun && item.type === "dynamicToolCall") continue;
        const failedAttempt = stop === "error" && isPiAnswer(item);
        if (failedAttempt && item.id) turn.failedAnswerIds.push(item.id);
        this.#notify("item/completed", thread, {
          item: {
            ...item,
            ...(item === answers[0] ? { replacedAnswerIds } : {}),
            ...(failedAttempt ? { failedAttempt } : {}),
          },
        });
      }
      turn.failure =
        stop === "error" ? this.#failureText(getString(message, "errorMessage"), getString(message, "provider")) : null;
      turn.shownFailure =
        stop === "error"
          ? this.#serviceFailure(getString(message, "errorMessage"), getString(message, "provider"))
          : null;
      turn.failureCause = stop === "error" ? piFailureCause(getString(message, "errorMessage")) : null;
      turn.providerForbidden = stop === "error" && isPiForbiddenReply(getString(message, "errorMessage"));
      if (stop === "aborted" && turn.runAborted && !turn.stopped) turn.stalled = this.#turnStalledText();
      else if (stop === "aborted") turn.stopped = true;
    } else if (record.type === "tool_execution_start" || record.type === "tool_execution_end") {
      const id = getString(record, "toolCallId");
      if (!id) return;
      const done = record.type === "tool_execution_end";
      if (done) turn.openTools.delete(id);
      else turn.openTools.add(id);
      const tool = getString(record, "toolName");
      const args = record.args ?? turn.items.get(id)?.arguments;
      const item: ThreadItem = {
        ...turn.items.get(id),
        id,
        type: "dynamicToolCall",
        tool,
        arguments: args,
        ...piShellCommand(tool, args),
        status: done ? (record.isError === true ? "failed" : "completed") : "inProgress",
        ...(done && typeof record.durationMs === "number" ? { toolDurationMs: record.durationMs } : {}),
        ...(done
          ? {
              contentItems: [{ type: "inputText", text: piText(getRecord(record, "result")?.content) }],
              returnedPicture: holdsPicture(getRecord(record, "result")?.content),
            }
          : {}),
      };
      turn.items.set(id, item);
      const filePaths = piToolFilePaths(item.tool, item.arguments, thread.cwd);
      this.#notify(done ? "item/completed" : "item/started", thread, {
        item,
        filePaths,
      });
      if (done) {
        this.#handleLoopGuard(thread, turn, item, filePaths, record.isError === true ? "failed" : "completed");
      }
    }
  }

  #noteCompactionEnd(turn: PiTurn, record: DynamicRecord): void {
    const message = getString(record, "errorMessage");
    const failure = message ? this.#redact(message) : null;
    const reason = getString(record, "reason");
    turn.compactionFailure = failure?.replace(PI_OVERFLOW_RECOVERY_PREFIX, "") ?? null;
    turn.overflowed = reason === "overflow";
    if (failure)
      logger.warn("Pi could not compact a chat during a turn.", {
        provider: this.provider,
        reason,
        error: failure,
      });
  }

  #handleLoopGuard(
    thread: PiThread,
    turn: PiTurn,
    item: ThreadItem,
    filePaths: readonly string[] | undefined,
    status: "completed" | "failed",
  ): void {
    if (turn.unprompted || turn.stopped || turn.finishing) return;
    const errorText =
      status === "failed" && Array.isArray(item.contentItems)
        ? item.contentItems.map((part) => getString(part, "text") ?? "").join(" ")
        : undefined;
    const decision = this.#loopGuards.get(mcpAgentParam(thread.params) ?? null, thread.id).record({
      name: typeof item.tool === "string" ? item.tool : "tool",
      arguments: item.arguments,
      filePaths,
      status,
      errorText,
    });
    if (decision.action === "allow") return;

    if (decision.action === "steer") {
      Effect.runFork(
        thread.rpc
          .request({ type: "steer", message: decision.message }, this.options.requestTimeoutMs)
          .pipe(Effect.ignore, Effect.forkIn(this.#scope)),
      );
      return;
    }

    Effect.runFork(
      Effect.gen({ self: this }, function* () {
        turn.failureCause = "turn_limit";
        yield* thread.rpc.request({ type: "abort" }).pipe(Effect.ignore);
        yield* this.#finish(
          thread,
          "failed",
          sourceText("error.agent.toolLoopStopped", { provider: agentProviderName(this.provider) }),
          "turn_limit",
        );
      }).pipe(Effect.forkIn(this.#scope)),
    );
  }

  readonly #finish = Effect.fn("PiAgentClient.finishTurn")(function* (
    this: PiAgentClient,
    thread: PiThread,
    status: string,
    failure?: string,
    causeCode?: CauseCode,
    handledCommand = false,
  ) {
    const turn = thread.turn;
    if (!turn || turn.finishing) return;
    turn.finishing = true;
    this.#completeUnendedText(thread, turn);
    if (status === "failed") this.#turnContext.resend(thread.id);
    const shownMessage = failure === turn.failure ? turn.shownFailure : null;
    if (failure && shownMessage !== null)
      logger.warn("A model service failed a Pi request.", {
        provider: this.provider,
        reason: this.#redact(failure),
      });
    if (failure)
      this.#notify("error", thread, {
        error: { message: this.#redact(failure) },
        ...(shownMessage === null ? {} : { shownMessage }),
        willRetry: false,
        ...(causeCode ? { causeCode } : {}),
        ...(causeCode === "permission" && turn.providerForbidden ? { httpStatus: 403 } : {}),
        ...(turn.repeating ? { stoppedBy: "openbot", openBotStop: "repetition" } : {}),
      });
    yield* thread.rpc.request({ type: "get_session_stats" }, 2_000).pipe(
      Effect.flatMap((stats) => {
        this.#notifyContextUsage(thread, stats);
        const cost = decodePiSessionCost(stats);
        return providerSync(() => ({
          ...decodePiSessionUsage(stats),
          cost: Option.isSome(cost) ? cost.value.cost : null,
        }));
      }),
      Effect.map(({ tokens, cost }) =>
        this.#notify("openbot/usage", thread, {
          modelRequests: turn.messageIndex,
          usage: {
            inputTokens: tokens.input + tokens.cacheRead + tokens.cacheWrite,
            outputTokens: tokens.output,
            cachedReadTokens: tokens.cacheRead,
            cachedWriteTokens: tokens.cacheWrite,
          },
          ...(cost === null ? {} : { cost }),
        }),
      ),
      Effect.catch((error) =>
        Effect.sync(() => {
          logger.warn("Pi could not report the usage of a turn.", {
            provider: this.provider,
            error: this.#redact(String(error.cause)),
          });
          this.#notify("openbot/usage", thread, { modelRequests: turn.messageIndex });
        }),
      ),
    );
    const keepsHistory = !isRecord(thread.params) || thread.params.persistSession !== false;
    const append = keepsHistory ? this.options.history?.append : undefined;
    if (append) {
      const saved = yield* Effect.exit(
        append(thread.id, {
          turnId: turn.id,
          startedAt: turn.startedAt,
          status,
          items: this.#safeItems([...turn.items.values()]),
          complete: true,
        }),
      );
      if (Exit.isFailure(saved)) {
        const failure = Cause.squash(saved.cause);
        logger.warn("Pi could not save a finished turn to its history.", {
          provider: this.provider,
          status,
          error: this.#redact(String(failure instanceof ProviderClientOperationError ? failure.cause : failure)),
        });
      }
    }
    if (thread.turn === turn) thread.turn = null;
    thread.idleSince = Date.now();
    const check = Symbol("work check");
    thread.workCheck = check;
    this.#notify("turn/completed", thread, {
      turn: {
        id: turn.id,
        status,
        ...(handledCommand ? { handledCommand } : {}),
        ...(turn.compactionFailure !== null && (turn.overflowed || endsUnfinished(turn))
          ? { compactionFailure: turn.compactionFailure, mayBeFinished: !endsUnfinished(turn) }
          : {}),
      },
    });
    const held = thread.heldRecords ?? [];
    thread.heldRecords = null;
    for (const record of held) this.#record(thread, record);
    this.#background(this.#markIdle(thread, check));
  });

  readonly #ui = Effect.fn("PiAgentClient.userInput")(function* (
    this: PiAgentClient,
    thread: PiThread,
    record: DynamicRecord,
  ) {
    const id = getString(record, "id");
    const method = getString(record, "method");
    if (!id || !method || !PI_DIALOG_METHODS.includes(method)) return;
    if (this.options.profileGeneration) {
      thread.rpc.send({ type: "extension_ui_response", id, cancelled: true });
      return;
    }
    const confirm = sourceText("status.provider.confirmContinue");
    const options =
      method === "confirm"
        ? [confirm, sourceText("status.provider.confirmCancel")]
        : getArray(record, "options").filter(isString);
    const question = getString(record, "message") ?? getString(record, "title") ?? "Pi";
    const turn = thread.turn;
    if (turn) turn.waitingOnUser += 1;
    const result = yield* this.#requests
      .call(
        "item/tool/requestUserInput",
        {
          threadId: thread.id,
          turnId: thread.turn?.id ?? randomUUID(),
          questions: [
            {
              id,
              header: "Pi",
              question: this.#redact(question),
              isSecret: secretElicitationField(question, undefined),
              options: options.length ? options.map((label) => ({ label, description: label })) : null,
            },
          ],
        },
        turn ? dialogStopSignal(turn) : undefined,
      )
      .pipe(
        Effect.catch(() => Effect.succeed(null)),
        Effect.ensuring(
          Effect.sync(() => {
            if (!turn) return;
            turn.waitingOnUser -= 1;
            turn.lastActivityAt = Date.now();
          }),
        ),
      );
    const answer = getArray(getRecord(getRecord(result, "answers"), id), "answers").find(isString);
    yield* providerSync(() =>
      thread.rpc.send({
        type: "extension_ui_response",
        id,
        ...(answer === undefined
          ? { cancelled: true }
          : method === "confirm"
            ? { confirmed: answer === confirm }
            : { value: answer }),
      }),
    );
  });

  readonly #callTool = Effect.fn("PiAgentClient.callTool")(function* (
    this: PiAgentClient,
    params: { threadId: string; turnId: string; callId: string; namespace: string; tool: string; arguments: unknown },
    signal: AbortSignal,
    detachAfterMs: number | undefined,
  ): Effect.fn.Return<DynamicToolResult, ProviderClientOperationError> {
    const result = yield* this.#requests.call("item/tool/call", params, signal, detachAfterMs);
    if (!isToolResult(result)) return yield* providerFailure(new Error(sourceText("error.provider.piToolInvalid")));
    return result;
  });

  readonly readHistory = Effect.fn("PiAgentClient.readHistory")(function* (
    this: PiAgentClient,
    request: ProviderHistoryRequest,
    consume: ProviderHistoryConsumer,
  ) {
    const stored = this.options.history;
    if (!request.providerOnly && stored?.read && stored.complete && (yield* stored.complete(request))) {
      yield* stored.read(request, consume);
      return;
    }
    const messages = yield* this.#readMessages(request.threadId, request.cwd ?? process.cwd());
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      const fragment: ProviderHistoryFragment = {
        turnId: `${request.threadId}:history:${index}`,
        recordsOnly: true,
        status: "completed",
        ...(isRecord(message) && typeof message.timestamp === "number" ? { startedAt: message.timestamp / 1_000 } : {}),
        items: request.items === "none" ? [] : this.#safeItems(piMessageItems(message, `pi-history:${index}`)),
        complete: true,
      };
      if (!(yield* consume(fragment))) break;
    }
  });

  readonly #readMessages = Effect.fn("PiAgentClient.readMessages")(function* (
    this: PiAgentClient,
    sessionFile: string,
    cwd: string,
  ) {
    const fromThread = (thread: PiThread) =>
      thread.rpc.request({ type: "get_messages" }).pipe(Effect.map((response) => getArray(response, "messages")));
    const live = this.#threads.get(sessionFile);
    if (live) return yield* fromThread(live);
    return yield* this.#opening.withPermit(
      Effect.suspend(() => {
        const opened = this.#threads.get(sessionFile);
        return opened ? fromThread(opened) : this.#readOnShortProcess(sessionFile, cwd);
      }),
    );
  });

  readonly #readOnShortProcess = Effect.fn("PiAgentClient.readOnShortProcess")(function* (
    this: PiAgentClient,
    sessionFile: string,
    cwd: string,
  ) {
    yield* requireSessionFile(sessionFile);
    if (!this.#running) return yield* providerFailure(new Error(sourceText("error.provider.piStopped")));
    const keyProvider = this.options.keyProvider;
    const key = keyProvider?.apiKey();
    if (key) this.#secrets.add(key);
    if (!keyProvider)
      for (const secret of piCustomEndpointSecrets(this.options.customEndpoints?.() ?? [])) this.#secrets.add(secret);
    const rpc = new PiRpc(this.#redact, this.provider);
    let stopping = false;
    rpc.on("diagnostic", (text) => this.emit("diagnostic", text, { duringStop: stopping }));
    return yield* Effect.acquireUseRelease(
      providerSync(() => {
        this.#spawn(rpc, cwd, ["--no-tools", "--no-extensions", "--no-mcp"], {});
        this.#starting.add(rpc);
      }),
      () =>
        Effect.gen(function* () {
          const loaded = yield* rpc.request({ type: "switch_session", sessionPath: sessionFile });
          if (loaded.cancelled === true)
            return yield* providerFailure(new Error(sourceText("error.provider.piResumeCancelled")));
          return getArray(yield* rpc.request({ type: "get_messages" }), "messages");
        }),
      () =>
        Effect.sync(() => {
          stopping = true;
        }).pipe(
          Effect.andThen(rpc.stop()),
          Effect.ensuring(Effect.sync(() => this.#starting.delete(rpc))),
          Effect.orDie,
        ),
    );
  });

  readonly prepareCompaction = Effect.fn("PiAgentClient.prepareCompaction")(function* (
    this: PiAgentClient,
    id: string,
    limitTokens: number,
  ): Effect.fn.Return<CompactionPreparation, ProviderClientOperationError> {
    const thread = this.#threads.get(id);
    if (this.options.profileGeneration) return { status: "unsupported", reason: "This session writes a profile." };
    if (!thread || thread.closed || thread.preparing) return { status: "later", reason: null };
    const fiber = yield* Effect.forkIn(this.#prepareOnCopy(thread, limitTokens), this.#scope);
    thread.preparing = fiber;
    const prepared = yield* Fiber.join(fiber).pipe(
      Effect.onInterrupt(() => Fiber.interrupt(fiber)),
      Effect.ensuring(
        Effect.sync(() => {
          if (thread.preparing === fiber) thread.preparing = null;
        }),
      ),
    );
    return prepared
      ? { status: "ready" }
      : { status: "failed", reason: "Pi did not make a compacted copy that fits the session." };
  });

  readonly discardPreparedCompaction = Effect.fn("PiAgentClient.discardPreparedCompaction")(function* (
    this: PiAgentClient,
    id: string,
  ) {
    const thread = this.#threads.get(id);
    if (thread) yield* this.#clearPreparedCompaction(thread);
  });

  readonly #prepareOnCopy = Effect.fn("PiAgentClient.prepareOnCopy")(function* (
    this: PiAgentClient,
    thread: PiThread,
    limitTokens: number,
  ) {
    const live = yield* thread.rpc.request({ type: "get_state" });
    const model = piStateModel(live);
    if (getString(live, "sessionFile") !== thread.id || !model) return false;
    const compactionsAtCopy = thread.compactions;
    let handed = false;
    return yield* Effect.gen({ self: this }, function* () {
      const copied = yield* this.#compactCopy(thread, model);
      if (!copied) return false;
      const summary = getString(copied.result, "summary");
      const firstKeptEntryId = getString(copied.result, "firstKeptEntryId");
      const tokensBefore = finiteNumber(copied.result.tokensBefore);
      const estimatedTokensAfter = finiteNumber(copied.result.estimatedTokensAfter);
      if (!summary || !firstKeptEntryId || tokensBefore === null || estimatedTokensAfter === null) return false;
      const now = yield* thread.rpc.request({ type: "get_state" });
      const sessionFile = getString(now, "sessionFile");
      if (thread.closed || sessionFile !== thread.id || piStateModel(now)?.key !== model.key) return false;
      handed = true;
      return yield* this.#handPreparedCompaction(
        thread,
        {
          sessionFile,
          model: model.key,
          leafId: copied.leafId,
          summary,
          firstKeptEntryId,
          tokensBefore,
          estimatedTokensAfter,
          limitTokens,
          ...(copied.result.usage === undefined ? {} : { usage: copied.result.usage }),
          ...(copied.result.details === undefined ? {} : { details: copied.result.details }),
        },
        compactionsAtCopy,
      );
    }).pipe(
      Effect.onExit((exit) =>
        handed && !(Exit.isSuccess(exit) && exit.value) ? this.#clearPreparedCompaction(thread) : Effect.void,
      ),
    );
  });

  readonly #compactCopy = Effect.fn("PiAgentClient.compactCopy")(function* (
    this: PiAgentClient,
    thread: PiThread,
    model: PiStateModel,
  ) {
    const root = this.options.providerStateDirectory ?? tmpdir();
    yield* providerCall(() => mkdir(root, { recursive: true, mode: 0o700 }));
    const folder = yield* scopedCompactionFolder(root);
    const sessionFolder = this.options.confine ? yield* scopedCompactionFolder(tmpdir()) : folder;
    const snapshot = yield* snapshotPiSession(thread.id, join(folder, "snapshot.jsonl"));
    if (!snapshot) return null;
    const keyExtension = yield* Effect.acquireRelease(this.#keyExtension(), (extension) =>
      extension ? extension.close().pipe(Effect.ignore) : Effect.void,
    );
    const nulText = yield* writePiNulTextExtension(folder);
    const rpc = new PiRpc(this.#redact, this.provider);
    let stopping = false;
    rpc.on("diagnostic", (text) => this.emit("diagnostic", text, { duringStop: stopping }));
    rpc.on("record", (record) => cancelPiDialog(rpc, record));
    yield* Effect.acquireRelease(
      providerSync(() =>
        this.#spawn(
          rpc,
          thread.cwd,
          [
            "--offline",
            "--no-extensions",
            "--no-tools",
            "--no-mcp",
            ...(keyExtension ? ["--extension", keyExtension.path] : []),
            "--extension",
            nulText,
            "--session-dir",
            sessionFolder,
            "--fork",
            snapshot.path,
          ],
          keyExtension?.environment ?? {},
        ),
      ),
      () =>
        Effect.sync(() => {
          stopping = true;
        }).pipe(Effect.andThen(rpc.stop()), Effect.ignore),
    );
    const selected = yield* rpc.request({ type: "set_model", provider: model.provider, modelId: model.id }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!selected) return null;
    if (model.thinkingLevel) yield* rpc.request({ type: "set_thinking_level", level: model.thinkingLevel });
    return yield* rpc.request({ type: "compact" }, PI_COPY_COMPACTION_TIMEOUT_MS).pipe(
      Effect.map((result) => ({ result, leafId: snapshot.leafId })),
      Effect.catch((failure) =>
        failure.cause instanceof Error && PI_COPY_COMPACTION_SKIPPED.test(failure.cause.message)
          ? Effect.succeed(null)
          : Effect.fail(failure),
      ),
    );
  }, Effect.scoped);

  readonly #handPreparedCompaction = Effect.fn("PiAgentClient.handPreparedCompaction")(function* (
    this: PiAgentClient,
    thread: PiThread,
    payload: DynamicRecord | null,
    compactionsAtCopy = thread.compactions,
  ) {
    return yield* thread.handoff.withPermit(
      Effect.gen(function* () {
        if (payload) {
          if (thread.compacting || thread.compactions !== compactionsAtCopy) return false;
          thread.preparedInstalled = true;
        }
        const encoded = payload ? Buffer.from(JSON.stringify(payload)).toString("base64") : "";
        const response = yield* thread.rpc.request({
          type: "prompt",
          message: `/${PI_PREPARED_COMPACTION_COMMAND} ${encoded}`.trimEnd(),
        });
        const handled = response.disposition === "handled";
        if (!payload && handled) thread.preparedInstalled = false;
        return handled;
      }),
    );
  });

  readonly #clearPreparedCompaction = Effect.fn("PiAgentClient.clearPreparedCompaction")(
    function* (this: PiAgentClient, thread: PiThread) {
      if (thread.closed || thread.compacting || !thread.preparedInstalled) return;
      yield* this.#handPreparedCompaction(thread, null);
    },
    (effect) => Effect.ignore(effect),
  );

  #safeParams(method: string, params: DynamicRecord): LogValue {
    const configs = this.options.mcpServers?.() ?? EMPTY_MCP_SERVERS;
    if (
      MODEL_TEXT_DELTAS.has(method) &&
      isString(params.delta) &&
      isString(params.itemId) &&
      typeof params.summaryIndex === "number" &&
      Number.isInteger(params.summaryIndex) &&
      params.summaryIndex > -100 &&
      params.summaryIndex < 1000 &&
      Object.keys(params).length === 3
    ) {
      return {
        itemId: params.itemId,
        delta: this.#modelTextMask(configs).mask(params.delta),
        summaryIndex: params.summaryIndex,
      };
    }
    const delta = MODEL_TEXT_DELTAS.has(method) && isString(params.delta) ? params.delta : null;
    const record = delta === null ? params : (({ delta: _delta, ...rest }) => rest)(params);
    const safe = withOwnIds(redactMcpRecord(record, this.#secretValues(configs)), params);
    if (!isRecord(safe)) return safe;
    if (delta === null && !isModelTextItem(params.item)) return safe;
    const mask = this.#modelTextMask(configs);
    return {
      ...safe,
      ...(delta === null ? {} : { delta: mask.mask(delta) }),
      ...(isRecord(safe.item) ? { item: withSafeModelText(safe.item, params.item, mask) } : {}),
    };
  }

  #safeItems(items: ThreadItem[]): ThreadItem[] {
    const configs = this.options.mcpServers?.() ?? EMPTY_MCP_SERVERS;
    const values = this.#secretValues(configs);
    const mask = this.#modelTextMask(configs);
    return items.flatMap((item) => {
      const value = withSafeModelText(withOwnIds(redactMcpRecord(item, values), item), item, mask);
      return isRecord(value) && isString(value.type) ? [{ ...value, type: value.type }] : [];
    });
  }
}

function dialogStopSignal(turn: PiTurn): AbortSignal | undefined {
  if (turn.stop.signal.aborted) turn.dialogsAfterStop += 1;
  return turn.dialogsAfterStop > PI_CANCELLED_AFTER_STOP_LIMIT ? undefined : turn.stop.signal;
}

function cancelPiDialog(rpc: PiRpc, record: DynamicRecord): void {
  if (
    record.type === "extension_ui_request" &&
    isString(record.id) &&
    PI_DIALOG_METHODS.includes(String(record.method))
  )
    rpc.send({ type: "extension_ui_response", id: record.id, cancelled: true });
}

const piInstructionArguments = Effect.fn("PiAgentClient.instructionArguments")(function* (
  extensionPath: string,
  content: string | null,
) {
  if (!content) return [];
  const file = join(dirname(extensionPath), "instructions.md");
  yield* providerCall(() => writeFile(file, content, { mode: 0o600 }));
  return ["--append-system-prompt", file];
});

const MODEL_TEXT_ITEMS = new Set(["agentMessage", "reasoning"]);
const MODEL_TEXT_DELTAS = new Set(["item/agentMessage/delta", "item/reasoning/summaryTextDelta"]);

function isModelTextItem(item: unknown): item is DynamicRecord {
  return isRecord(item) && isString(item.type) && MODEL_TEXT_ITEMS.has(item.type);
}

function withSafeModelText(safe: LogValue, original: unknown, mask: ModelTextMask): LogValue {
  if (!isRecord(safe) || !isModelTextItem(original)) return safe;
  const text = isString(original.text) ? { text: mask.mask(original.text) } : {};
  const summary =
    Array.isArray(original.summary) && original.summary.every(isString)
      ? { summary: original.summary.map((part) => mask.mask(part)) }
      : {};
  return { ...safe, ...text, ...summary };
}

function endsUnfinished(turn: PiTurn): boolean {
  return turn.cutShort || ![...turn.items.values()].some((item) => item.type === "dynamicToolCall");
}

function isPiAnswer(item: ThreadItem): boolean {
  return item.type === "agentMessage" && item.phase === "final_answer" && Boolean(item.text?.trim());
}

function answersText(answers: readonly ThreadItem[]): string {
  return answers.map((answer) => answer.text ?? "").join("\n\n");
}

function withOwnIds(safe: LogValue, original: DynamicRecord | ThreadItem): LogValue {
  if (!isRecord(safe)) return safe;
  const restored = { ...safe };
  if (isString(original.id)) restored.id = original.id;
  if (isString(original.itemId)) restored.itemId = original.itemId;
  const item = getRecord(original, "item");
  const itemId = getString(item, "id");
  if (itemId !== undefined && isRecord(restored.item)) {
    const replacedAnswerIds = getArray(item, "replacedAnswerIds").filter(isString);
    restored.item = { ...restored.item, id: itemId, ...(replacedAnswerIds.length > 0 ? { replacedAnswerIds } : {}) };
  }
  return restored;
}

interface PiStateModel {
  provider: string;
  id: string;
  key: string;
  thinkingLevel: string | null;
}

function piStateModel(state: unknown): PiStateModel | null {
  const model = getRecord(state, "model");
  const provider = getString(model, "provider");
  const id = getString(model, "id");
  if (!provider || !id) return null;
  return { provider, id, key: `${provider}/${id}`, thinkingLevel: getString(state, "thinkingLevel") };
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

const PiSessionEntryId = Schema.fromJsonString(Schema.Struct({ id: Schema.String }));
const decodePiSessionEntryId = Schema.decodeUnknownOption(PiSessionEntryId);

const scopedCompactionFolder = (root: string) =>
  Effect.acquireRelease(
    providerCall(() => mkdtemp(join(root, "openbot-pi-compaction-"))),
    (path) => providerCall(() => rm(path, { recursive: true, force: true })).pipe(Effect.ignore),
  );

function snapshotPiSession(
  sessionFile: string,
  path: string,
): Effect.Effect<{ path: string; leafId: string } | null, ProviderClientOperationError> {
  return providerCall(async () => {
    const bytes = await readFile(sessionFile);
    const end = bytes.lastIndexOf(10);
    if (end < 1) return null;
    const last = bytes.subarray(bytes.lastIndexOf(10, end - 1) + 1, end).toString("utf8");
    const entry = decodePiSessionEntryId(last);
    if (Option.isNone(entry)) return null;
    await writeFile(path, bytes.subarray(0, end + 1), { mode: 0o600 });
    return { path, leafId: entry.value.id };
  });
}

function requireSessionFile(sessionFile: string): Effect.Effect<void, ProviderClientOperationError> {
  if (!isAbsolute(sessionFile)) return Effect.fail(providerFailure(new MissingPiSessionError()));
  return providerCall(() => access(sessionFile)).pipe(
    Effect.mapError(({ cause }) =>
      providerFailure(
        isMissingFileError(cause)
          ? new MissingPiSessionError()
          : new Error(sourceText("error.provider.piSessionMissing")),
      ),
    ),
  );
}

function sessionFileMissing(sessionFile: string): Effect.Effect<boolean> {
  return providerCall(() => access(sessionFile)).pipe(
    Effect.map(() => false),
    Effect.catch(({ cause }) => Effect.succeed(isMissingFileError(cause))),
  );
}

function piSessionOpensAtStart(sessionFile: string): Effect.Effect<boolean> {
  return providerCall(async () => {
    const handle = await open(sessionFile, "r");
    try {
      const { buffer, bytesRead } = await handle.read(
        Buffer.alloc(PI_SESSION_HEADER_BYTES),
        0,
        PI_SESSION_HEADER_BYTES,
        0,
      );
      if (bytesRead === 0) return true;
      const text = buffer.toString("utf8", 0, bytesRead);
      const end = text.indexOf("\n");
      if (end < 0) return false;
      const header = decodePiSessionHeader(text.slice(0, end));
      if (Option.isNone(header)) return false;
      const cwd = header.value.cwd;
      if (!cwd) return true;
      return access(cwd).then(
        () => true,
        () => false,
      );
    } finally {
      await handle.close();
    }
  }).pipe(Effect.orElseSucceed(() => false));
}

function keepEmptySession(sessionFile: string): Effect.Effect<void> {
  return providerCall(() => writeFile(sessionFile, "", { flag: "wx", mode: 0o600 })).pipe(Effect.ignore);
}

function isToolResult(value: unknown): value is DynamicToolResult {
  return (
    isRecord(value) &&
    isBoolean(value.success) &&
    Array.isArray(value.contentItems) &&
    value.contentItems.every(
      (item) =>
        isRecord(item) &&
        ((item.type === "inputText" && isString(item.text)) || (item.type === "inputImage" && isString(item.imageUrl))),
    )
  );
}

const PI_NETWORK_FAILURE =
  /\bConnection error\b|\b(?:cannot|unable to|could not) connect\b|\bfetch failed\b|\bfailed to fetch\b|\bgetaddrinfo\b|\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ConnectionRefused)\b|\bsocket hang up\b/iu;

function isPiNetworkFailure(message: string): boolean {
  return !/^[1-5]\d\d\b/u.test(message) && PI_NETWORK_FAILURE.test(message);
}

const PI_PROVIDER_STOP =
  /^(?:Provider finish_reason: error\b|Stream ended without finish_reason\b|Provider returned (?:an? )?error\b)/u;

const PiErrorBody = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ error: Schema.Union([Schema.String, Schema.Struct({ message: Schema.String })]) }),
    Schema.Struct({ message: Schema.String }),
    Schema.Struct({ detail: Schema.String }),
  ]),
);
const decodePiErrorBody = Schema.decodeUnknownOption(PiErrorBody);

const PI_REFUSAL_REASON_LIMIT = 120;

const OPENROUTER_GUARDRAIL_BLOCK = /\bprompt injection patterns detected\b/iu;

const OpenRouterGuardrailMetadata = Schema.Struct({
  metadata: Schema.Struct({ patterns: Schema.Array(Schema.String) }),
});

const OpenRouterGuardrailBody = Schema.fromJsonString(
  Schema.Union([OpenRouterGuardrailMetadata, Schema.Struct({ error: OpenRouterGuardrailMetadata })]),
);
const decodeOpenRouterGuardrailBody = Schema.decodeUnknownOption(OpenRouterGuardrailBody);

const GUARDRAIL_PATTERN_LIST_LIMIT = 60;

function openRouterGuardrailPatterns(body: string): string | null {
  if (!OPENROUTER_GUARDRAIL_BLOCK.test(body)) return null;
  const decoded = decodeOpenRouterGuardrailBody(body.trim());
  const metadata = Option.isSome(decoded) ? ("error" in decoded.value ? decoded.value.error : decoded.value) : null;
  let list = "";
  for (const pattern of metadata?.metadata.patterns ?? []) {
    if (!/^[\w -]+$/u.test(pattern)) continue;
    const next = list ? `${list}, ${pattern}` : pattern;
    if (next.length > GUARDRAIL_PATTERN_LIST_LIMIT) break;
    list = next;
  }
  return list;
}

const PI_FORBIDDEN_REPLY = /^403\b:?\s*([\s\S]*)$/u;

function isPiForbiddenReply(message: string | null): boolean {
  const body = message === null ? undefined : PI_FORBIDDEN_REPLY.exec(message)?.[1];
  return body !== undefined && openRouterGuardrailPatterns(body) === null;
}

const PI_EFFORT_REFUSAL =
  /^400\b[\s\S]*?\bunsupported value:\s*[\\'"`]*(\w+)[\s\S]*?\bsupported values are:([^.\n]*)/iu;

function piAcceptedEfforts(message: string): readonly string[] {
  const chinese = /^400\b/u.test(message) ? chineseAcceptedEfforts(message) : null;
  if (chinese) return chinese;
  const [, refused = "", accepted = ""] = PI_EFFORT_REFUSAL.exec(message) ?? [];
  if (!isEffortName(refused) || /\bverbosity\b/iu.test(message)) return [];
  const names = new Set(accepted.toLowerCase().match(/[a-z]+/gu));
  return CUSTOM_PROVIDER_REASONING_EFFORTS.filter((effort) => names.has(effort));
}

function isEffortName(name: string): boolean {
  return CUSTOM_PROVIDER_REASONING_EFFORTS.some((effort) => effort === name.toLowerCase());
}

const PI_GRAMMAR_LIMIT =
  /\b(?:guided_decoding|structural_tag)\b[^"\n]*\bgrammar\b[^"\n]*\b(?:over|exceeds?|too large)\b/iu;
const PI_SERVER_ERROR = /^5\d\d\b/u;
const PI_NO_BODY = /^(?:status code \(no body\))?$/iu;
const PI_BARE_REFUSAL = /^provider returned (?:an )?error\.?$/iu;

const PiErrorWithoutReason = Schema.fromJsonString(
  Schema.Struct({
    message: Schema.String,
    code: Schema.optionalKey(Schema.Number),
    metadata: Schema.optionalKey(Schema.Struct({ provider_name: Schema.optionalKey(Schema.String) })),
  }),
);
const decodePiErrorWithoutReason = Schema.decodeUnknownOption(PiErrorWithoutReason, { onExcessProperty: "error" });

function isUnexplainedRefusal(message: string): boolean {
  const body = /^400\b:?\s*([\s\S]*)$/u.exec(message)?.[1]?.trim();
  if (body === undefined) return false;
  if (PI_NO_BODY.test(body) || PI_GRAMMAR_LIMIT.test(body)) return true;
  const wrapper = decodePiErrorWithoutReason(body);
  return PI_BARE_REFUSAL.test(Option.isSome(wrapper) ? wrapper.value.message : body);
}

function piRefusalReason(body: string): string | null {
  const decoded = decodePiErrorBody(body.trim());
  const text = Option.isSome(decoded)
    ? "error" in decoded.value
      ? typeof decoded.value.error === "string"
        ? decoded.value.error
        : decoded.value.error.message
      : "message" in decoded.value
        ? decoded.value.message
        : decoded.value.detail
    : /^\s*[{[]/u.test(body)
      ? ""
      : body;
  const reason = text
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[.\s]+$/u, "");
  if (PI_NO_BODY.test(reason)) return null;
  return reason.length <= PI_REFUSAL_REASON_LIMIT
    ? reason
    : `${reason.slice(0, PI_REFUSAL_REASON_LIMIT - 1).trimEnd()}…`;
}

function openRouterCreditError(message: string): string {
  if (/\b(?:openrouter_in_flight_budget|in[- ]flight (?:spending )?budget)\b/iu.test(message))
    return sourceText("error.provider.openrouterInFlightBudget");
  if (/\b(?:openrouter_key_limit|key (?:spending |credit )?limit (?:exceeded|reached|exhausted))\b/iu.test(message))
    return sourceText("error.provider.openrouterKeyLimit");
  return sourceText("error.provider.openrouterCreditLimit");
}

function piFailureCause(message: string | null): CauseCode {
  if (!message) return "unknown";
  const status = /^([1-5]\d\d):? /u.exec(message)?.[1];
  const cause = structuredCause(
    status === undefined ? null : httpStatusCause(Number(status)),
    classifyFailure(message),
  );
  return cause === "unknown" && PI_PROVIDER_STOP.test(message) ? "provider_unavailable" : cause;
}

function piToolFilePaths(tool: unknown, args: unknown, cwd: string): string[] | undefined {
  if (tool !== "read" && tool !== "write" && tool !== "edit") return undefined;
  const path = isRecord(args) && typeof args.path === "string" ? args.path.replace(/^@/u, "") : "";
  if (!path) return undefined;
  const home = path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"));
  if (path === "~" || home) return [resolve(homedir(), path.slice(2))];
  return [resolve(cwd, path)];
}
