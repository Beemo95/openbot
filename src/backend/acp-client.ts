import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile, rm, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
  CLIENT_METHODS,
  type ClientSideConnection,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type ElicitationContentValue,
  type InitializeResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type McpServer,
  type PermissionOption,
  PROTOCOL_METHODS,
  type PromptResponse,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type SessionUpdate,
  type ToolCallLocation,
} from "@agentclientprotocol/sdk";
import { agentProviderName } from "@openbot/contracts/agent-providers";
import { attachmentMimeTypeForName } from "@openbot/contracts/attachment-files";
import { compareReleases, isVersion, olderVersion } from "@openbot/contracts/cli-version";
import { acpNoteIdBeforeSteers } from "@openbot/contracts/conversation-narration";
import {
  AGENT_REASONING_EFFORTS,
  type AgentSessionSettingsSnapshot,
  type AgentSessionSettingValue,
  COMPUTER_USE_MCP_SERVER_ID,
  COMPUTER_USE_MCP_SERVER_NAME,
  decodedModelId,
  encodedModelId,
  GITHUB_CONNECTOR_MCP_SERVER_ID,
  isReasoningEffort,
  type McpServerConfig,
} from "@openbot/contracts/ipc";
import { type DynamicRecord, isBoolean, isString } from "@openbot/contracts/runtime-values";
import { isUuidV4 } from "@openbot/contracts/validation";
import { type SourceMessages, sourceText } from "@openbot/i18n/source";
import { createOpenBotLogger, redactText } from "@openbot/logging";
import {
  type CauseCode,
  classifyFailure,
  httpStatusCause,
  isForbiddenReply,
  structuredCause,
} from "@openbot/telemetry";
import { classifyUserError } from "@openbot/user-errors";
import { Deferred, Effect, Exit, Fiber, Option, Result, Schedule, Scope, Semaphore } from "effect";
import {
  AcpConfiguration,
  type AcpModel,
  currentModelFromSessionSetup,
  listedEffort,
  modelsFromSessionSetup,
  plainChatRefusal,
  sessionListsModel,
} from "./acp-configuration";
import { AcpConnection, type AcpConnectionOptions, type AcpFailureContext } from "./acp-connection";
import {
  ACP_WORK_HOLD_MAX_MS,
  type AcpAgentRetryCause,
  type AcpChatProcess,
  type AcpCompactionNotice,
  type AcpConnectionFailure,
  type AcpContextUse,
  type AcpCustomEndpoint,
  type AcpFlavor,
  type AcpMcpServerFailure,
  type AcpProviderRefusal,
  type AcpReplyEvent,
  type AcpRetryCause,
  type AcpRetryNotice,
  type AcpSessionMcpState,
  HERMES_AGENT_NAME,
  PARTIAL_LIST_RECHECK_MS,
  shownFailureDetail,
  startsHermesBackgroundWork,
} from "./acp-flavor";
import { acpPermissionQuestion } from "./acp-permission-question";
import { acpSessionIsIdle, acpSessionRunsTurn } from "./acp-session-steering";
import {
  contentText,
  foldAcpSubagentTool,
  foldOpenCodeChildUpdate,
  foldOpenCodeLaunch,
  OPENCODE_CHILD_SESSION_UPDATES,
  OPENCODE_CHILD_UPDATE_METHOD,
  type OpenCodeLaunches,
} from "./agent/acp-subagent-updates";
import {
  BACKGROUND_WAKE_NOTE,
  CONTINUED_REQUEST_NOTE,
  DECLINED_ACTION_NOTE,
  geminiCommandSteerNote,
  isTurnContextBlock,
  REPEATED_REQUEST_NOTE,
  SELF_WAKE_NOTE,
  SESSION_RELOAD_NOTE,
  withoutTurnContext,
} from "./agent/developer-instructions";
import type { GeneratedMediaKind } from "./agent/image-generation";
import { damagedPictureNote, type ImageFitter } from "./agent/image-reader";
import { LoopGuardRegistry } from "./agent/loop-guard";
import { readableToolName } from "./agent/mcp-asker";
import { onlyAnnouncesNextStep } from "./agent/plan-continuation";
import { acpPlanSteps, PLAN_UPDATED_METHOD, type PlanUpdateStep } from "./agent/plan-updates";
import { acpElicitationQuestions, elicitationValue, isElicitationChoiceAnswer } from "./agent/prompts";
import {
  isMcpSessionClosingDiagnostic,
  isPlanLimitDiagnostic,
  MCP_PROVIDER_FAILURE_TEXT,
  mcpProviderFailureKind,
} from "./agent/provider-diagnostics";
import { withKnownModels } from "./agent/provider-models";
import {
  QUIET_TURN_EMPTY_ANSWER_METHOD,
  ROUTINE_NO_UPDATE_TOOL,
  ROUTINE_REPORT_FAILURE_TOOL,
} from "./agent/routine-quiet-runs";
import { SessionSubagents } from "./agent/session-subagents";
import {
  endSubagentTurn,
  newSubagentState,
  SUBAGENTS_UPDATED_METHOD,
  type SubagentChange,
  stopSubagents,
  subagentFor,
} from "./agent/subagent-updates";
import { toolProgressText } from "./agent/thread-items";
import {
  dynamicToolsKey,
  visibleDynamicTools,
  withCatalogTools,
  withChannelTools,
  withCompactDiscoveryTools,
} from "./agent/tool-catalog";
import { TurnContext } from "./agent/turn-context";
import { RATE_LIMIT_RETRY_METHOD, USAGE_LIMIT_METHOD } from "./agent/usage-limit-gate";
import {
  type AgentClient,
  AgentProcessExitError,
  type AgentProvider,
  type DiagnosticOrigin,
  LOCAL_MODEL_COMPACTION_TIMEOUT_MS,
  type ModelResponseSignal,
  ProviderModelNotOfferedError,
  ProviderSavedSessionOpenTimedOutError,
  ProviderSessionBusyError,
  ProviderSessionOpenTimedOutError,
  ProviderSignInUnreachableError,
  ProviderStoppedError,
  ProviderToolsNotLoadedError,
  ProviderTurnActiveError,
  processStoppedTurnText,
  RetryableSessionSetupError,
  type ThreadMcpTools,
  type UnsentPrompt,
} from "./agent-client";
import { agentScopeLowMemoryStopText } from "./agent-process-scope";
import { CLOSE_WAIT_TOOL } from "./agent-waits/agent-waits";
import { type AgentCliInfo, cliPathEnvironment } from "./cli";
import type { AcpSessionWork } from "./copilot-session-events";
import { runCauseEffect } from "./effect-boundary";
import { encodedAfterProvider, providerModelValueAfterProvider } from "./encoded-model-id";
import { IdleThreadPool } from "./idle-thread-pool";
import { imageMimeTypeOfBytes } from "./image-size";
import { InventedPromptFilter } from "./invented-prompt";
import { isPythonKimiCli } from "./kimi-region";
import { LeadingThoughtSplitter, splitLeadingThought } from "./leading-thought";
import {
  type DynamicToolNamespace,
  isDynamicToolNamespace,
  LocalMcpBridge,
  type LocalMcpSession,
} from "./local-mcp-bridge";
import type { McpApprovalHandler } from "./mcp-oauth-proxy";
import { isSilentMcpServer, type McpToolArguments, mcpServerFingerprint } from "./mcp-probe";
import {
  type AcpMcpServer,
  type AcpStdioRelay,
  acpMcpServerName,
  acpMcpServers,
  chatThreadParam,
  computerUseParam,
  forwardedMcpServer,
  MCP_RECONNECT_HEADER,
  type McpDropReporter,
  type McpEndpointSource,
  type McpForwarder,
  type McpForwarderSource,
  type McpReconnectSource,
  type McpServerSource,
  type McpSessionChat,
  type McpToolFilter,
  type McpToolRuntimeSource,
  mcpAgentParam,
  mcpSessionChat,
  type ResolvedMcpServer,
  relaysAcpStdioServer,
  type SessionMcpScope,
  sessionMcpScope,
  sessionMcpServers,
  type UsableMcpServer,
  usableMcpServers,
  withoutMcpServersParam,
  withoutPeerMcpServersParam,
} from "./mcp-provider-shapes";
import { mcpSecretValues, redactMcpValues, withJsonForms } from "./mcp-redaction";
import type { StdioMcpForms } from "./mcp-stdio-forms";
import {
  type RelayedMcpToolOutcome,
  type StdioMcpLaunch,
  type StdioMcpRelay,
  startStdioMcpRelay,
} from "./mcp-stdio-relay";
import { McpToolCheck } from "./mcp-tool-check";
import { startMcpToolFilterRelay } from "./mcp-tool-filter-relay";
import { OPENBOT_DYNAMIC_TOOLS } from "./openbot-tools";
import type { McpAddresses, McpAddressLease } from "./opencode-host";
import { insideFoldersOnDisk } from "./path-containment";
import { PendingServerRequests } from "./pending-server-requests";
import type { SpawnTarget } from "./process-confinement";
import {
  type AccountRateLimitsReadResult,
  type AppServerNotification,
  type AppServerRequest,
  calledToolName,
  type DynamicToolCallParams,
  type DynamicToolResult,
  decodeRequestedTurnId,
  getArray,
  getRecord,
  getString,
  isRecord,
  PROVIDER_STOPPED_WAITING,
  qualifiedToolName,
  type RequestId,
  type ResponseDecoder,
  type RpcError,
  TEXT_ONLY_MODEL_IMAGE_NOTE,
  type ThreadItem,
} from "./protocol";
import {
  type ProviderClientOperationError,
  ProviderSignInError,
  ProviderUnreachableError,
  providerCall,
  providerFailure,
  providerResult,
  providerSync,
  requiredString,
  toProviderClientOperationError,
} from "./provider-client-effects";
import {
  ACP_HISTORY_SLICE_MS,
  collectHistoryTurns,
  type ProviderHistoryConsumer,
  type ProviderHistoryFragment,
  type ProviderHistoryRequest,
  type ReadProviderHistory,
} from "./provider-history";
import { isSlashCommand } from "./slash-command";
import { skipSystemSleep, sleepMeasuringSystemSleep } from "./system-sleep";
import { type TurnSilence, turnSilenceSince } from "./turn-silence";
import type { AcpOwnWorkItem } from "./vibe-background-work";
import { TimeoutError } from "./with-timeout";

const logger = createOpenBotLogger("acp-client");
const CLEARED_BY_ANSWER: ReadonlySet<CauseCode | null> = new Set(["network", "rate_limit", "provider_internal_error"]);

const RESTORE_LIST_RETRY_MS = 500;

const RESTORE_START_RETRY_MS = 2_000;

const SESSION_SIGN_IN_RETRY_MS = 2_000;

export const SESSION_MODELS_RETRY_DELAYS_MS: readonly number[] = [0, 5_000, 15_000];

const SESSION_TOOLS_RETRY_DELAYS_MS: readonly number[] = [0, 5_000, 15_000];

const SESSION_TOOLS_GIVEN_UP_MS = 30_000;

const RESTORE_REFUSAL_RETRY_MS = 2_000;

const SESSION_LIST_PAGES = 50;

const NO_SESSION_ID = "00000000-0000-0000-0000-000000000000";

const UNCLAIMED_MCP_FAILURE_MS = 60_000;
const SESSION_MCP_LIST_TIMEOUT_MS = 5_000;
const UNCLAIMED_MCP_FAILURE_LIMIT = 50;

const ACP_HISTORY_REPLAY_QUEUE_LIMIT = 256;
const ACP_HISTORY_BATCH_SIZE = 32;
const ACP_BACKGROUND_REPLAY_MAX_UPDATES = 4_096;
const ACP_BACKGROUND_REPLAY_MAX_BYTES = 16 * 1024 * 1024;

interface BackgroundReplayBuffer {
  readonly thread: AcpThread;
  updates: SessionUpdate[];
  bytes: number;
  hasUpdates: boolean;
  seenShown: boolean;
  overflowed: boolean;
  afterTool: string | null;
  chunks: number;
}

function isToolSessionUpdate(update: SessionUpdate): boolean {
  return update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update";
}

function compactToolUpdate(update: SessionUpdate): SessionUpdate {
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return update;
  if (update.rawOutput === undefined && update.rawInput === undefined && update.content === undefined) return update;
  const { rawOutput: _rawOutput, rawInput: _rawInput, content: _content, ...rest } = update;
  return rest;
}

function truncateTextUpdate(update: SessionUpdate, maxBytes: number): SessionUpdate | null {
  if (maxBytes <= 0) return null;
  if (update.sessionUpdate !== "agent_message_chunk" && update.sessionUpdate !== "agent_thought_chunk") return null;
  if (update.content.type !== "text") return null;
  const emptyUpdate: SessionUpdate = { ...update, content: { ...update.content, text: "" } };
  const maxChars = Math.floor((maxBytes - estimateUpdateBytes(emptyUpdate)) / 2);
  if (maxChars <= 0) return null;
  if (update.content.text.length <= maxChars) return update;
  return { ...update, content: { ...update.content, text: update.content.text.slice(0, maxChars) } };
}

function trimBackgroundTail(
  buffer: BackgroundReplayBuffer,
  keepForOpen: (candidate: SessionUpdate) => boolean,
  isShownEntry: (candidate: SessionUpdate) => boolean,
  neededUpdates: number,
  neededBytes: number,
  preserveLast: boolean,
): void {
  const maxUpdates = Math.max(0, ACP_BACKGROUND_REPLAY_MAX_UPDATES - neededUpdates);
  const maxBytes = Math.max(0, ACP_BACKGROUND_REPLAY_MAX_BYTES - neededBytes);
  const targetUpdates = Math.min(maxUpdates, Math.floor(ACP_BACKGROUND_REPLAY_MAX_UPDATES * 0.75));
  const targetBytes = Math.min(maxBytes, Math.floor(ACP_BACKGROUND_REPLAY_MAX_BYTES * 0.75));
  const entryBytes = new Array<number>(buffer.updates.length);
  let totalBytes = 0;
  for (let index = 0; index < buffer.updates.length; index += 1) {
    const existing = buffer.updates[index];
    if (!existing) continue;
    const compacted = compactToolUpdate(existing);
    buffer.updates[index] = compacted;
    const size = estimateUpdateBytes(compacted);
    entryBytes[index] = size;
    totalBytes += size;
  }
  buffer.bytes = totalBytes;
  if (buffer.updates.length <= maxUpdates && buffer.bytes <= maxBytes) return;
  let lastShownIndex = -1;
  for (let index = buffer.updates.length - 1; index >= 0; index -= 1) {
    const existing = buffer.updates[index];
    if (existing && isShownEntry(existing)) {
      lastShownIndex = index;
      break;
    }
  }
  const protectedLast = preserveLast ? buffer.updates.length - 1 : -1;
  const dropped = new Array<boolean>(buffer.updates.length).fill(false);
  let remainingUpdates = buffer.updates.length;
  let remainingBytes = buffer.bytes;
  const dropPass = (canDrop: (entry: SessionUpdate, index: number) => boolean): void => {
    for (let index = 0; index < buffer.updates.length; index += 1) {
      if (remainingUpdates <= targetUpdates && remainingBytes <= targetBytes) break;
      if (dropped[index] || index === lastShownIndex || index === protectedLast) continue;
      const existing = buffer.updates[index];
      if (!existing || !canDrop(existing, index)) continue;
      dropped[index] = true;
      remainingUpdates -= 1;
      remainingBytes -= entryBytes[index] ?? 0;
    }
  };
  dropPass((entry) => !keepForOpen(entry) && isToolSessionUpdate(entry));
  if (remainingUpdates > maxUpdates || remainingBytes > maxBytes) {
    dropPass((entry) => !keepForOpen(entry));
  }
  if (remainingUpdates > maxUpdates || remainingBytes > maxBytes) {
    dropPass(() => true);
  }
  const nextUpdates: SessionUpdate[] = [];
  let nextBytes = 0;
  for (let index = 0; index < buffer.updates.length; index += 1) {
    if (dropped[index]) continue;
    const existing = buffer.updates[index];
    if (!existing) continue;
    nextUpdates.push(existing);
    nextBytes += entryBytes[index] ?? 0;
  }
  buffer.updates = nextUpdates;
  buffer.bytes = nextBytes;
}

function estimateUpdateBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 8;
  if (typeof value === "string") return 16 + value.length * 2;
  if (typeof value !== "object" || depth > 8) return 16;
  if (Array.isArray(value)) {
    let bytes = 32;
    for (const item of value) bytes += estimateUpdateBytes(item, depth + 1);
    return bytes;
  }
  let bytes = 48;
  for (const [key, nested] of Object.entries(value)) bytes += key.length * 2 + estimateUpdateBytes(nested, depth + 1);
  return bytes;
}

function coalesceTextChunk(previous: SessionUpdate | undefined, next: SessionUpdate): SessionUpdate | null {
  if (!previous || previous.sessionUpdate !== next.sessionUpdate) return null;
  if (
    (next.sessionUpdate !== "agent_message_chunk" && next.sessionUpdate !== "agent_thought_chunk") ||
    (previous.sessionUpdate !== "agent_message_chunk" && previous.sessionUpdate !== "agent_thought_chunk")
  )
    return null;
  if (previous.content.type !== "text" || next.content.type !== "text") return null;
  const previousId = contentMessageId(previous);
  const nextId = contentMessageId(next);
  if (previousId === null || previousId !== nextId) return null;
  return {
    ...previous,
    content: { ...previous.content, text: previous.content.text + next.content.text },
  };
}
const ACP_UNSAVED_HISTORY_LIMIT = 8;

const ACP_PROMPT_AUDIO_BASE64_BYTES = 19 * 1024 * 1024;

const ACP_PROMPT_MEDIA_BASE64_BYTES = 24 * 1024 * 1024;

const ACP_PROMPT_IMAGE_FIT_BYTES = 1024 * 1024;

const ACP_TURN_STALL_MS = 5 * 60_000;

const ACP_COMPACTION_STALL_MS = 60 * 60_000;
const ACP_COMPACTION_SILENCE_NOTICE_MS = 5 * 60_000;

const ACP_MODEL_RETRY_GRACE = 1.2;
const ACP_ENDPOINT_CHECK_MS = 60_000;
const ACP_ENDPOINT_RECHECK_MS = 5_000;

const ACP_FIRST_UPDATE_MS = 3 * 60_000;

const ACP_STEER_FIRST_UPDATE_WAIT_MS = 10_000;

const SESSION_MCP_REFUSAL = /\bMCP\b|\bmcpServers\b/iu;
const SESSION_MCP_TRANSPORT_REFUSAL =
  /\bonly\b[^.]*\bstdio\b|\bstdio\b[^.]*\bonly\b|\b(?:http|sse|transports?)\b[^.]*\b(?:not support(?:ed)?|unsupported)\b|\bunsupported\b[^.]*\b(?:http|sse|transports?)\b/iu;
const URL_TEXT = /\bhttps?:\/\/\S+/giu;

const OPENBOT_TOOLS_REFUSED_NOTE =
  "This agent refused OpenBot's MCP servers, so no openbot.* tool and no MCP server above is available in this session. Do not call them. When a request needs one, tell the user that this agent cannot do it in OpenBot.";

const MCP_TOOL_CALL_ANSWER_MARGIN_MS = 15_000;

const MCP_TOOL_CALL_CUT_OFF_MARGIN_MS = 5_000;

const SILENT_PROMPT = Symbol("silent prompt");

const SESSION_STATE_UPDATES: ReadonlySet<SessionUpdate["sessionUpdate"]> = new Set([
  "available_commands_update",
  "current_mode_update",
  "session_info_update",
  "user_message_chunk",
]);

const PROMPT_CONFIRMING_UPDATES: ReadonlySet<SessionUpdate["sessionUpdate"]> = new Set([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
]);

const MODEL_RETRY_STATUS = {
  unreachable: "status.provider.modelRetryUnreachable",
  outOfMemory: "status.provider.modelRetryOutOfMemory",
  serverError: "status.provider.modelRetryServerError",
  rateLimited: "status.provider.modelRetryRateLimited",
} as const satisfies Record<AcpRetryCause, keyof SourceMessages>;

const AGENT_RETRY_STATUS = {
  unreachable: "status.provider.retryUnreachable",
  serverError: "status.provider.retryServerError",
  emptyAnswer: "status.provider.retryEmptyAnswer",
} as const satisfies Record<AcpAgentRetryCause, keyof SourceMessages>;

const AGENT_RETRY_AGAIN_STATUS = {
  unreachable: "status.provider.retryUnreachableAgain",
  serverError: "status.provider.retryServerErrorAgain",
  emptyAnswer: "status.provider.retryEmptyAnswerAgain",
} as const satisfies Record<AcpAgentRetryCause, keyof SourceMessages>;

const ENDPOINT_RETRY_STATUS = {
  notFound: "status.provider.endpointRetryNotFound",
  refused: "status.provider.endpointRetryRefused",
  certificate: "status.provider.endpointRetryCertificate",
  unknown: "status.provider.endpointRetryUnreachable",
} as const satisfies Record<AcpConnectionFailure, keyof SourceMessages>;

const ACP_STOP_GRACE_MS = 10_000;

const ACP_STOP_CHECK_MS = 2_000;

const ACP_FAILED_RUN_QUIET_MS = 5_000;

const ACP_FAILED_RUN_CHECK_MS = 500;

const ACP_STOP_SETTLE_MS = 250;

const ACP_SUBAGENT_STOP_MS = 3_000;

const ACP_SUBAGENT_STOP_POLL_MS = 50;

const SIGN_IN_RECHECK_FIRST_MS = 30_000;

const SIGN_IN_RECHECK_LONGEST_MS = 5 * 60_000;

export const ACP_SIGNED_IN_AFTER_START = "openbot/acp/signedInAfterStart";

const ACP_SESSION_DELETE_COMMAND_MS = 60_000;

const ACP_SESSION_DELETE_RETRY = "10 seconds";

const sessionDeleteCommands = Semaphore.makeUnsafe(1);

const ACP_STOPPED_BUSY_RESTART_REFUSALS = 3;

const ACP_STOPPED_BUSY_RESTART_MS = 40_000;

const ACP_REPEATED_TOOL_FAILURES = 5;

const ACP_REPEATED_STEPS = 8;

const ACP_REPEATED_STEP_CYCLE = 3;

const ACP_REPEATED_TEXT_MIN_LENGTH = 40;

const ACP_CODE_MODE_TOOL = "execute";

const ACP_WAITING_TOOL = /(?:^|[^a-z])(?:sleep|wait|waiting|poll|polling|status)(?:[^a-z]|$)/iu;

const ACP_WAITING_COMMAND = /(?:^|[^a-z])(?:sleep|wait|poll)(?:[^a-z]|$)/iu;

const ACP_TOOL_IDENTIFIER = /^[\w-]+$/u;

const ACP_STEER_ANSWER_MS = 3_000;

const HTML_COMMENT_START = "<!-- ";

const STREAMED_REPLY_END_UPDATES: ReadonlySet<string> = new Set(["usage_update", "user_message_chunk"]);

const STEER_READ_UPDATES: ReadonlySet<string> = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call"]);

const OWN_REPLY_UPDATES: ReadonlySet<string> = new Set([...STEER_READ_UPDATES, "plan"]);

const ACP_SESSION_DELETE_MS = 3_000;

const ACP_OPEN_WAIT_REPEATS = 3;

const ACP_LOST_SERVER_PAUSE_MS = 5_000;

const ACP_REPEAT_CLOSE_MS = 5_000;
const ACP_QUICK_MCP_START_MS = 1_000;
const ACP_SHARED_PROCESS_CLOSED_SESSIONS = 200;

const ACP_REPEAT_REOPEN_MS = 45_000;

const ACP_BACKGROUND_POLL_MS = 2_000;
const ACP_BACKGROUND_TURN_OPEN_MS = 1_000;
const ACP_BACKGROUND_TURN_OPEN_POLL_MS = 20;
const ACP_OWN_WORK_POLL_MS = 5_000;

const ACP_BACKGROUND_WATCH_MS = 30 * 60_000;

const ACP_OWN_REPLY_WAIT_MS = 30_000;

const ACP_OWN_REPLY_SETTLE_MS = 3_000;
const ACP_QUIET_RUN_SETTLE_MS = 20_000;
const CHANNEL_RESULT_NAMES: ReadonlySet<string> = new Set(["channel_result", "openbot.channel_result"]);

const ACP_REPLY_IDLE_SETTLE_MS = 250;

const ACP_DECLINE_CONTINUES = 5;

const ACP_OWN_REPLY_QUIET_MS = 2 * 60_000;

const ACP_LATE_REPLY_TEXT_MS = 1_000;

const ACP_WORK_HOLD_POLL_MS = 60_000;

const ACP_SILENT_MCP_CHECK_MS = 20_000;

const idleStoppedSessions = new Set<string>();

const stoppedUnsentPrompts = new Map<string, { blocks: ContentBlock[]; handoff: string | undefined }>();

type StoppedSessionPrompts = Pick<AcpThread, "instructionsSent" | "contextUsed" | "promptsSinceInstructions">;

const STOPPED_SESSION_PROMPTS_LIMIT = 200;

const stoppedSessionPrompts = new Map<string, StoppedSessionPrompts>();

const toolsUnreachedShown = new Set<string>();

const ACP_WORK_HOLD_QUIET_RELEASE_MS = 10 * 60_000;

const ACP_BACKGROUND_TURN_QUIET_MS = 15_000;

interface ShownTail {
  readonly text: string;
  readonly thought: string;
}

const EMPTY_SHOWN_TAIL: ShownTail = { text: "", thought: "" };

const ACP_STOPPED_OUTPUT_MS = 30_000;

const ACP_STALL_CHECK_MS = 60_000;

interface ClientEvents {
  notification: [notification: AppServerNotification];
  request: [request: AppServerRequest];
  exit: [error: Error];
  diagnostic: [message: string, origin?: DiagnosticOrigin];
}

type AcpEventReply = Omit<AcpReplyEvent, "sessionId">;

type RepeatedStepStop = "error.agent.toolLoopStopped" | "error.agent.repeatedStepStopped";

interface AcpStep {
  readonly key: string;
  readonly output: string;
  readonly failed: boolean;
  readonly order: number;
}

type AcpTextKind = "thought" | "commentary";

interface AcpToolFailures {
  readonly name: string;
  readonly callIds: readonly string[];
  readonly checkAt: number;
}

interface HeldCommand {
  quiet: boolean;
  startedAt: number;
  origins: readonly string[];
}

interface AcpTurn {
  id: string;
  startedAt: number;
  itemId: string;
  thoughtItemId: string;
  text: string;
  thought: string;
  thoughtStarted: boolean;
  thoughtPart: string | null;
  receivedOutput: boolean;
  promptConfirmed: boolean;
  reasoned: boolean;
  showedPlanOrCompaction: boolean;
  compactionRequested?: true;
  contextCompacted?: true;
  nothingToCompact?: true;
  compactionTokens?: number;
  interruptedAnswer: string | null;
  providerError: string | null;
  signInLost: boolean;
  failureCause: CauseCode | null;
  stoppedByOpenBot: boolean;
  quietStop: boolean;
  stoppedAtUsageLimit: boolean;
  refusedTool: boolean;
  endpointCheckedAt?: number;
  seenIdle?: boolean;
  needsFreshSession: boolean;
  accountLink: string | null;
  accountVerification: boolean;
  providerForbidden: boolean;
  sessionLost: boolean;
  sdkFailureAt: number | null;
  runFailure: { readonly at: number; readonly text: string } | null;
  failedRunOpen: boolean;
  retryNotices: string;
  eventReplies: AcpEventReply[];
  replyFailure: AcpEventReply | null;
  eventRetries: number;
  textToolCallAt: number | null;
  quietCallText: boolean;
  answerMarkerTail: string;
  answerMarkerMessageId: string | null;
  answerMarkerDropped: boolean;
  inventedPrompt: InventedPromptFilter | null;
  answerPaused: boolean;
  answerOptional: boolean;
  continuesWhenCut: boolean;
  handedOver: boolean;
  answerCut: boolean;
  allowEmptyTaskUpdate?: boolean;
  messages: ThreadItem[];
  toolNames: Map<string, string>;
  toolKinds: Map<string, string>;
  mediaKinds: Map<string, GeneratedMediaKind>;
  toolItems: Map<string, ThreadItem>;
  declinedToolCalls: Set<string>;
  toolLocations: Map<string, ToolCallLocation[]>;
  unshownTools: Set<string>;
  heldToolFailures: Map<string, AcpToolCallUpdate>;
  attemptText: boolean;
  retriedAttemptItemId: string | null;
  retryNoteShown: boolean;
  waitTextItemId: string | null;
  approvedEdits: { id: string; paths: readonly string[] }[];
  approvedEditRuns: Map<string, string>;
  approvedEditsRan: Set<string>;
  recentSteps: AcpStep[];
  countedSteps: number;
  endedStepIds: Set<string>;
  stepsCountedAtCall: Map<string, number>;
  repeatedTexts: Map<AcpTextKind, { key: string; count: number }>;
  toolFailures: AcpToolFailures | null;
  quietNoUpdate: boolean;
  channelResultPosted: boolean;
  stopped: boolean;
  readonly stop: AbortController;
  promptSent: Deferred.Deferred<void> | null;
  completing: boolean;
  task: Fiber.Fiber<void, ProviderClientOperationError> | null;
  readonly steerReplies: Deferred.Deferred<Result.Result<PromptResponse, ProviderClientOperationError>>[];
  lastPrompt: Deferred.Deferred<void> | null;
  readonly steerLock: Semaphore.Semaphore;
  readonly unreadSteers: Map<string, boolean>;
  readonly unansweredPromptSteers: Map<string, AcpPromptSteer>;
  steersAfterResponse: { ids: string[]; ended: boolean } | null;
  readonly subagentSteps: Set<string>;
  lastActivityAt: number;
  modelRetries: number;
  continuedWithoutEffort: boolean;
  answered: boolean;
  answer: Deferred.Deferred<void>;
  retrying?: "agent" | "model";
  retryWaitMs?: number;
  compacting?: true;
  waitingOnUser: number;
  userAnswered: Deferred.Deferred<void> | null;
  openbotToolCalls: number;
  awaitingCommands: boolean;
  awaitedOwnReply: boolean;
  commandReplyPending: boolean;
  replyDuringCommands: ReplyDuringCommands | null;
  openPrompt: AcpOpenPrompt | null;
  replyEnd: symbol | null;
  declined: boolean;
  answeredTextLength: number;
  lastResponse: { start: number; end: number; background: boolean };
  backgroundEnded: boolean;
  toolStartedAt: Map<string, number>;
  ownReply: "none" | "reported" | "open" | "ended";
  abandoned: boolean;
  stallCancel: "waiting" | "answered" | null;
  reportedCost: number | null;
  usageReportedAt: number | null;
  unprompted: boolean;
  textMessageId: string | null;
  textMessageStart: number;
  leadingThought: LeadingThoughtSplitter;
  steerUndecided: boolean;
  steeredReplyId: string | null;
  replyStreaming: boolean;
  steerCut: "none" | "pending" | "closed";
  modelResponseId: string | null;
  modelResponseEnded: boolean;
  steered: boolean;
  readonly heldReplies: ThreadItem[];
  messageChunks: number;
  lastChunkAt: number | null;
  wake: boolean;
  wakeOrigins: string[];
  beforeWakeEcho: SessionUpdate[] | null;
}

interface ReplyDuringCommands {
  readonly commands: Set<string>;
  lastNote: ThreadItem | null;
  textOpenAtEnd: boolean;
}

interface AcpPromptSteer {
  accepted: boolean;
  readonly earlierPrompt: Deferred.Deferred<void> | null;
}

interface AcpOpenPrompt {
  readonly replied: Deferred.Deferred<void>;
  readonly answered: Deferred.Deferred<void>;
  outlivesTurn: boolean;
}

type AcpSessionRestore = Omit<LoadSessionRequest, "sessionId">;

interface RelayGeneration<T> {
  launch: string;
  readonly relay: Deferred.Deferred<T, ProviderClientOperationError>;
  users: number;
}

type SharedRelay<T> = RelayGeneration<T>[];

interface UsedRelay<T> {
  key: string | null;
  entry: SharedRelay<T>;
  generation: RelayGeneration<T>;
}

interface HttpMcpRelay {
  readonly server: Extract<AcpMcpServer, { type: "http" }>;
  readonly close: Effect.Effect<void>;
}

function takeUnusedGenerations<T>(entry: SharedRelay<T>): RelayGeneration<T>[] {
  const firstUsed = entry.findIndex((generation) => generation.users > 0);
  return entry.splice(0, firstUsed < 0 ? entry.length : firstUsed);
}

interface RelayedMcpServers {
  own: readonly string[];
  byName: ReadonlyMap<string, StdioMcpRelay>;
}

interface AcpThread {
  id: string;
  cwd: string;
  developerInstructions: string;
  instructionsSent: string | null;
  contextUsed: number | null;
  reportedWindow: { readonly model: string | null; readonly size: number } | null;
  promptsSinceInstructions: number;
  configOptions: SessionConfigOption[];
  currentModelId: string | null;
  requestedEffort?: string | null;
  mcp: LocalMcpSession;
  mcpListed: boolean;
  mcpListedFrom: number;
  mcpSentAt: number;
  mcpDropped: boolean;
  toolsGivenUpAt: number;
  toolsMissingWarning: boolean;
  mcpStartup: Deferred.Deferred<void> | null;
  relays: Effect.Effect<void>;
  relayed: RelayedMcpServers;
  activeTurn: AcpTurn | null;
  lastTurnId: string | null;
  needsResume: boolean;
  abandonedTurn: boolean;
  openPrompts: number;
  promptsOutlivingTurn: number;
  outlivingPrompt: Deferred.Deferred<void> | null;
  promptHeldSince: number;
  replyIdle: symbol | null;
  subagents: SessionSubagents;
  toolIdentities: Map<string, { title: string } | { kind: "search" }>;
  responseEndedAt: number | null;
  transport: AcpConnection | null;
  computerUseProcess: boolean;
  dynamicTools: DynamicToolNamespace[];
  workspaceRoots: string[];
  computerUse: boolean;
  withoutMcpServers: boolean;
  withoutPeerMcpServers: boolean;
  agentId: string | null;
  chatThreadId: string | null;
  toolWaitThreadId: string | null;
  idleRelease: ReturnType<typeof setTimeout> | null;
  idleSince: number;
  restore: AcpSessionRestore;
  shownIds: Set<string>;
  shownTail: ShownTail;
  backgroundUntil: number;
  backgroundSince: number;
  backgroundUpdatedAt: string | null;
  backgroundSkipUntil: number;
  backgroundTurnsLive: boolean;
  backgroundOrigin: string | null;
  stoppedEntries: Set<string>;
  promptUnconfirmed: boolean;
  backgroundReplay: Deferred.Deferred<void> | null;
  bookedTotals: AcpSessionTotals | null;
  lastBookedRequestAt: number | null;
  workHold: { since: number; changedAt: number; commands: Map<string, HeldCommand> } | null;
  endedCommandOrigins: string[];
  ownWork: Map<string, AcpOwnWorkItem>;
  ownWorkWatch: symbol | null;
  wakesAfterCommands: boolean;
  subagentsMayRun: boolean;
  showsCommandWait: boolean;
  leftOutMcpServers: Map<McpServer, string>;
  slowStartMcpServers: ReadonlyMap<string, ResolvedMcpServer>;
  stepOutlivedTurn: boolean;
  throwaway: boolean;
  keepsHistory: boolean;
  unsavedHistory: ProviderHistoryFragment[];
}

type ReleasedAcpThread = Pick<
  AcpThread,
  | "cwd"
  | "developerInstructions"
  | "dynamicTools"
  | "workspaceRoots"
  | "computerUse"
  | "withoutMcpServers"
  | "withoutPeerMcpServers"
  | "agentId"
  | "chatThreadId"
  | "toolWaitThreadId"
  | "instructionsSent"
  | "contextUsed"
  | "promptsSinceInstructions"
  | "throwaway"
  | "unsavedHistory"
>;

function turnStopped(turn: AcpTurn): Effect.Effect<void> {
  return Effect.callback<void>((resume) => {
    const stop = () => resume(Effect.void);
    if (turn.stop.signal.aborted) stop();
    else turn.stop.signal.addEventListener("abort", stop, { once: true });
    return Effect.sync(() => turn.stop.signal.removeEventListener("abort", stop));
  });
}

export interface AcpHistoryPersistence {
  readonly read?: ReadProviderHistory;
  readonly complete?: (request: ProviderHistoryRequest) => Effect.Effect<boolean, ProviderClientOperationError>;
  readonly append?: (
    threadId: string,
    fragment: ProviderHistoryFragment,
  ) => Effect.Effect<void, ProviderClientOperationError>;
}

const ACP_SESSION_IDLE_RELEASE_MS = 15 * 60_000;

export const ACP_SESSION_PROCESS_START_TIMEOUT_MS = 180_000;

const ACP_INSTRUCTIONS_REFRESH_PROMPTS = 10;

const COMPACT_COMMAND = "/compact";

const ACP_COMPACTION_CONTEXT_RATIO = 0.6;

const ACP_IDLE_SESSION_LIMIT = 4;

const ACP_IDLE_COMPUTER_USE_PROCESS_LIMIT = 3;

const ACP_SESSION_CLOSE_WAIT_MS = 10_000;

interface AcpProviderAccount {
  email: string | null;
  planType: string | null;
}

interface HistoryReplay {
  readonly consume: ProviderHistoryConsumer;
  readonly items: "none" | "full";
  readonly itemsById: Map<string, ThreadItem>;
  readonly textOffsets: Map<string, number>;
  readonly queue: ProviderHistoryFragment[];
  readonly controller: AbortController;
  currentTurnId: string | null;
  currentUserMessageId: string | null;
  currentUserItemId: string | null;
  currentAgentItemId: string | null;
  currentThoughtPart: string | null;
  turnHasOutput: boolean;
  turnSequence: number;
  hasUpdates: boolean;
  stopped: boolean;
  sourceDone: boolean;
  draining: Promise<void> | null;
  yieldAt: number;
  done: Promise<void>;
  resolveDone: () => void;
  ended: Promise<void>;
  pending: number;
  error: unknown;
}

export const OPENBOT_ACP_CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  elicitation: { form: {} },
  session: { configOptions: { boolean: {} } },
} as const;

const PROMPT_SUGGESTIONS_UPDATE = "prompt_suggestions_update";

function promptSuggestionText(update: DynamicRecord | null): string | null {
  for (const suggestion of getArray(update, "suggestions")) {
    const blocks = getArray(suggestion, "prompt");
    if (!blocks.every((block) => getString(block, "type") === "text")) continue;
    const text = blocks.map((block) => getString(block, "text") ?? "").join("");
    if (text.trim()) return text;
  }
  return null;
}

export const OPENBOT_ACP_CLIENT_INFO = { name: "openbot", title: "OpenBot", version: "0.1.0" } as const;

const START_MODELS_PARAM = "openbotStartModels";

export function withStartModels(params: unknown): DynamicRecord {
  return { ...(isRecord(params) ? params : {}), [START_MODELS_PARAM]: true };
}

function takeOwnReplyLimit(turn: AcpTurn, harness: AcpFlavor["sdkHarness"]): void {
  if (!harness || turn.sdkFailureAt === null) return;
  const failure = turn.text.slice(turn.sdkFailureAt).trim();
  if (!isPlanLimitDiagnostic(failure)) return;
  turn.text = turn.text.slice(0, turn.sdkFailureAt);
  turn.failureCause = "usage_limit";
  turn.providerError = harness.turnFailure(failure);
}

function ownReplyStep(update: SessionUpdate): "reported" | "open" | null {
  if (update.sessionUpdate === "tool_call_update")
    return update.status === "completed" || update.status === "failed" ? "reported" : null;
  return OWN_REPLY_UPDATES.has(update.sessionUpdate) ? "open" : null;
}

function usageLimitFailure(turn: AcpTurn): string | null {
  return turn.failureCause === "usage_limit" ? turn.providerError : null;
}

function isHttpMcpServer(server: UsableMcpServer): server is ResolvedMcpServer {
  return server.error === undefined && server.config.transport === "http";
}

function runsInBackground(item: ThreadItem): boolean {
  return item.status === "in_progress" && !(isRecord(item.arguments) && item.arguments.IsDaemon === true);
}

function resetResponses(turn: AcpTurn): void {
  turn.answeredTextLength = 0;
  turn.lastResponse = { start: 0, end: 0, background: false };
  turn.backgroundEnded = false;
}

function ownReplyQuiet(turn: AcpTurn, moreComes: boolean): boolean {
  const quietMs = turn.ownReply === "ended" && !moreComes ? ACP_OWN_REPLY_SETTLE_MS : ACP_OWN_REPLY_QUIET_MS;
  if (turn.waitingOnUser > 0 || Date.now() - turn.lastActivityAt < quietMs) return false;
  return [...turn.toolItems.values()].every((item) => item.toolKind === "execute");
}

function ranTool(turn: AcpTurn): boolean {
  return [...turn.toolNames.keys()].some((id) => !turn.unshownTools.has(id));
}

function ignoreEmptyAnswer(turn: AcpTurn, pattern: RegExp | undefined, reply: string): boolean {
  if (!turn.receivedOutput && !turn.answerOptional && turn.allowEmptyTaskUpdate !== true) return false;
  return pattern?.test(reply) === true;
}

function trackSdkFailure(turn: AcpTurn, harness: AcpFlavor["sdkHarness"], chunk: string): void {
  if (!harness || turn.sdkFailureAt !== null) return;
  if (harness.answerIsFailure.test(chunk)) {
    turn.sdkFailureAt = turn.text.length;
  } else if (turn.text.length === 0 && harness.mcpLoadFailure(chunk)) {
    turn.sdkFailureAt = 0;
  }
}

function endsRun({ sdkHarness, resumesAnswerAfterThought }: AcpFlavor, chunk: string): boolean {
  if (sdkHarness?.answerIsFailure.test(chunk) !== true || resumesAnswerAfterThought?.report.test(chunk)) return false;
  return sdkHarness.mcpLoadFailure(chunk) === null && (sdkHarness.retryNotice?.(chunk) ?? null) === null;
}

function holdsRunFailure(turn: AcpTurn): boolean {
  return !turn.wake || turn.unansweredPromptSteers.size > 0;
}

function commandOutput(cause: unknown): string {
  return cause instanceof Error && "stdout" in cause && "stderr" in cause
    ? `${cause.stdout}\n${cause.stderr}`.trim()
    : "";
}

function markAnswered(turn: AcpTurn): void {
  turn.answered = true;
  endAnswerWait(turn);
}

function endAnswerWait(turn: AcpTurn): void {
  Deferred.doneUnsafe(turn.answer, Effect.void);
}

function releaseUserWait(turn: AcpTurn): void {
  if (!turn.userAnswered) return;
  Deferred.doneUnsafe(turn.userAnswered, Effect.void);
  turn.userAnswered = null;
}

function asksForStartModels(params: unknown): boolean {
  return isRecord(params) && params[START_MODELS_PARAM] === true;
}

function asksForNewProcess(params: unknown): boolean {
  return isRecord(params) && params.newProcess === true;
}

export interface AcpSavedSignInCheck {
  refusedAfterEmptyAnswer(model: string | null): Effect.Effect<"lasting" | "turn" | null>;
  refusedAtStart(): Effect.Effect<boolean>;
}

interface AcpSessionTotals {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedReadTokens: number;
  readonly cachedWriteTokens: number;
  readonly totalTokens: number;
}

interface AcpStoredTurnUsage {
  readonly usage: DynamicRecord;
  readonly replyTokens: number;
  readonly sessionCost: number | null;
  readonly lastRequestAt: number;
  readonly subagentUsage: readonly object[];
}

export type JudgeUnfinishedReply = (
  threadId: string,
  turnId: string,
  reply: string,
  notice: string,
) => "keep" | "check" | "fail";

export interface AcpProviderOptions {
  provider: AgentProvider;
  promptSuggestions?: (() => boolean) | undefined;
  endsQuietWithCallText?: ((threadId: string, turnId: string, answer: string) => boolean) | undefined;
  judgeUnfinishedReply?: JudgeUnfinishedReply | undefined;
  history?: AcpHistoryPersistence | undefined;
  label?: string;
  flavor: AcpFlavor;
  allowNoModels?: boolean;
  recheckSignIn?: boolean;
  noModelsWhenSignedOut?: boolean;
  discoveryCwd?: () => string;
  processFolder?: (chatFolder: string | null) => string;
  sharesSessionProcess?: boolean;
  skipsModelEfforts?: boolean;
  additionalModels?: () => Effect.Effect<AcpModel[]>;
  retiredModels?: () => Effect.Effect<(id: string) => boolean>;
  modelName?: (id: string, name: string) => string;
  encodesModelIds?: "whole" | "afterProvider";
  customEndpoint?: (modelId: string | null) => AcpCustomEndpoint | null;
  localModel?: (modelId: string | null) => boolean;
  modelReadsOnlyText?: (modelId: string, cwd: string) => Effect.Effect<boolean>;
  savedKey?: (modelId: string | null) => boolean;
  providerKeyStored?: (provider: string, cwd: string) => boolean;
  providerRefusal?: (sessionId: string, cwd: string) => AcpProviderRefusal | null;
  truncatedReplyTokens?: (sessionId: string) => number | null;
  failedReplies?: (sessionId: string, callIds: readonly string[], sinceMs: number) => number | null;
  storedTurnUsage?: (sessionId: string, sinceMs: number) => AcpStoredTurnUsage | null;
  storedSessionTotals?: (sessionId: string) => AcpSessionTotals | null;
  savedKeyShadowed?: () => boolean;
  redactValues?: () => readonly string[];
  profileGeneration?: boolean;
  mediaGeneration?: boolean;
  argv: readonly string[];
  env: Record<string, string>;
  extraEnv?: () => Record<string, string>;
  confine?(target: SpawnTarget): SpawnTarget;
  causeLine?: AcpConnectionOptions["causeLine"];
  privateTemp?: AcpConnectionOptions["privateTemp"];
  launchProcess?: AcpConnectionOptions["launchProcess"];
  hostedPlan?: boolean | undefined;
  signInMessage: string;
  servesModel?: ((modelId: string, client: AgentClient) => boolean) | undefined;
  siblingsWork?: () => boolean;
  mcpServers?: McpServerSource | undefined;
  fitImage?: ImageFitter | null | undefined;
  turnStallMs?: number;
  firstUpdateMs?: number;
  endpointCheckMs?: number;
  reportMcpDrops?: McpDropReporter | undefined;
  mcpToolRuntimes?: McpToolRuntimeSource | undefined;
  mcpForwarder?: McpForwarderSource | undefined;
  mcpEndpoint?: McpEndpointSource | undefined;
  mcpReconnect?: McpReconnectSource | undefined;
  mcpApproval?: McpApprovalHandler | undefined;
  mcpAddresses?: McpAddressLease | undefined;
  authenticate?(
    connection: ClientSideConnection,
    initialization: InitializeResponse,
  ): Effect.Effect<void, ProviderClientOperationError>;
  savedKeyRefusedMessage?: () => string | null;
  savedKeyLimitMessage?: (detail: string, error?: unknown) => string | null;
  authBlockedMessage?: () => string | null;
  savedSignInCheck?: AcpSavedSignInCheck;
  diagnoseTurnFailure?(
    session: string,
    sentAt: number,
    requestCode?: number,
  ): Effect.Effect<{ causeCode: CauseCode; message: string } | null>;
  readAccount?(
    connection: ClientSideConnection,
  ): Effect.Effect<Partial<AcpProviderAccount>, ProviderClientOperationError>;
  readRateLimits?(
    connection: ClientSideConnection,
    model: string | null,
  ): Effect.Effect<AccountRateLimitsReadResult, ProviderClientOperationError>;
  steer?(
    connection: ClientSideConnection,
    message: { sessionId: string; messageId: string | null; blocks: ContentBlock[] },
  ): Effect.Effect<void, ProviderClientOperationError>;
  steers?(initialization: InitializeResponse): boolean;
  carriedSessionId?(sessionId: string): Effect.Effect<string | null, ProviderClientOperationError>;
}

function identifiedUpdate(thread: AcpThread, update: SessionUpdate): SessionUpdate {
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return update;
  const identity = thread.toolIdentities.get(update.toolCallId);
  if (!identity) return update;
  if (update.status === "completed" || update.status === "failed") thread.toolIdentities.delete(update.toolCallId);
  return { ...update, ...identity };
}

function waitsForAnswer(turn: AcpTurn): boolean {
  return !turn.stopped && !turn.completing && (turn.waitingOnUser > 0 || turn.openbotToolCalls > 0);
}

function continuesAfterDecline(turn: AcpTurn, response: PromptResponse): boolean {
  return turn.declined && !turn.stopped && turn.stallCancel === null && response.stopReason === "end_turn";
}

function turnEnded(thread: AcpThread, turn: AcpTurn): boolean {
  return thread.activeTurn !== turn || turn.completing || turn.stopped;
}

export class AcpAgentClient extends EventEmitter<ClientEvents> {
  get contextCompaction(): "handoff" | "events" | "unsupported" {
    return this.#flavor.contextCompaction ?? "unsupported";
  }
  readonly compactsItself = (): boolean => this.#flavor.compactsItself === true;
  get usageOnlyAtTurnEnd(): boolean {
    return this.#flavor.usageOnlyAtTurnEnd === true;
  }
  get provisionalAnswers(): boolean {
    return this.#flavor.streamAnswerBeforePromptReturns === true && !this.#flavor.promptOpenForBackgroundTasks;
  }

  mcpToolCallLimitMs(): number | undefined {
    return this.#flavor.mcpToolCallLimitMs;
  }

  get provider(): AgentProvider {
    return this.options.provider;
  }
  readonly mcpToolsFixedAtStart = (): boolean => this.#flavor.mcpToolsFixedAtStart === true;
  readonly threadOpen = (externalThreadId: string): boolean => this.#threads.has(externalThreadId);
  readonly carriedSessionId = (sessionId: string): Effect.Effect<string | null, ProviderClientOperationError> =>
    this.options.carriedSessionId?.(sessionId) ?? Effect.succeed(null);
  readonly quietAnswerMarker = (): boolean => this.#flavor.quietAnswerMarker === true;
  readonly catalogAsMcpTools = (): boolean => this.#flavor.catalogAsMcpTools === true;
  readonly sessionMcpServerName = (config: McpServerConfig, cwd: string): string =>
    acpMcpServerName(config, this.#ownMcpServerNames(cwd), this.#flavor.mcpServerName);
  readonly imageInput = (): boolean => this.#initialization?.agentCapabilities?.promptCapabilities?.image === true;
  readonly turnContext = true;
  readonly #turnContext = new TurnContext();
  readonly #flavor: AcpFlavor;
  readonly #transport: AcpConnection;
  #providerLost = false;
  readonly #configuration: AcpConfiguration;
  readonly #requestTimeoutMs: number;
  readonly #cli: AgentCliInfo;
  #probing = false;
  #promptAnswered = false;
  #bridge = new LocalMcpBridge();
  #mcpAddresses: McpAddresses | null = null;
  readonly #sharedRelays = new Map<string, SharedRelay<StdioMcpRelay>>();
  readonly #sharedHttpRelays = new Map<string, SharedRelay<HttpMcpRelay>>();
  readonly #directoryMcpServers = new Map<string, { names: Set<string>; agents: Set<string | null> }>();
  readonly #silentMcpServers = new Set<string>();
  readonly #quickMcpServers = new Set<string>();
  #closedSharedSessions = 0;
  readonly #mcpServersInTest = new Set<string>();
  #unclaimedMcpFailures: Array<AcpMcpServerFailure & { at: number }> = [];
  readonly #startedMcpSessions = new Map<string, number>();
  readonly #announcedMcpServers = new Map<string, Set<string>>();
  readonly #closedSessions = new Map<string, number>();
  readonly #closingSessions = new Map<string, Deferred.Deferred<void>>();
  readonly #answeredModels = new Map<string, string>();
  readonly #endedSessions = new Set<string>();
  readonly #threads = new IdleThreadPool<AcpThread, ReleasedAcpThread>({
    scope: () => this.#scope,
    releaseAfterMs: ACP_SESSION_IDLE_RELEASE_MS,
    idleLimit: ACP_IDLE_SESSION_LIMIT,
    separateIdle: {
      limit: ACP_IDLE_COMPUTER_USE_PROCESS_LIMIT,
      holds: (thread) => thread.computerUseProcess && thread.transport !== null,
    },
    canRelease: (thread) =>
      this.#loadsSessions &&
      (thread.transport !== null || this.#closesSessions) &&
      thread.backgroundUntil === 0 &&
      thread.workHold === null &&
      !this.#keepsHeldPrompt(thread),
    snapshot: ({
      cwd,
      developerInstructions,
      dynamicTools,
      workspaceRoots,
      computerUse,
      withoutMcpServers,
      withoutPeerMcpServers,
      agentId,
      chatThreadId,
      toolWaitThreadId,
      instructionsSent,
      contextUsed,
      promptsSinceInstructions,
      throwaway,
      unsavedHistory,
    }) => ({
      cwd,
      developerInstructions,
      dynamicTools,
      workspaceRoots,
      computerUse,
      withoutMcpServers,
      withoutPeerMcpServers,
      agentId,
      chatThreadId,
      toolWaitThreadId,
      instructionsSent,
      contextUsed,
      promptsSinceInstructions,
      throwaway,
      unsavedHistory,
    }),
    dispose: (thread) => this.#closeSession(thread),
    reopen: (threadId, released) =>
      this.#startThread(
        {
          threadId,
          cwd: released.cwd,
          developerInstructions: released.developerInstructions,
          dynamicTools: released.dynamicTools,
          runtimeWorkspaceRoots: released.workspaceRoots,
          computerUse: released.computerUse,
          withoutMcpServers: released.withoutMcpServers,
          withoutPeerMcpServers: released.withoutPeerMcpServers,
          openbotAgentId: released.agentId ?? undefined,
          openbotThreadId: released.chatThreadId ?? undefined,
          toolWaitThreadId: released.toolWaitThreadId ?? undefined,
        },
        true,
      ),
  });
  readonly #startingThreads = new Map<
    string,
    Deferred.Deferred<{ thread: { id: string } }, ProviderClientOperationError>
  >();
  readonly #openingSessionProcesses = new Set<AcpConnection>();
  readonly #historyReplays = new Map<string, HistoryReplay>();
  readonly #reopeningSessions = new Set<string>();
  readonly #serversLoadedOnReopen = new Map<string, string[][]>();
  readonly #backgroundReplays = new Map<string, BackgroundReplayBuffer>();
  readonly #openingTurns = new Map<string, number>();
  readonly #stoppedBusySessions = new Map<string, { refusals: number; stoppedAt: number }>();
  #privateSession: { connection: ClientSideConnection; sessionId: string } | null = null;
  readonly #discardedSessions = new Set<string>();
  #privateAnswer: string[] | null = null;
  readonly #privatePromptLock = Semaphore.makeUnsafe(1);
  readonly #serverRequests = new PendingServerRequests((request) => this.emit("request", request));
  readonly #openQuestionToolCalls = new Map<string, AbortController>();
  readonly #openPermissionToolCalls = new Map<string, AbortController>();
  readonly #cancelledPermissionCalls = new Set<string>();
  #sandboxWritableRoots: readonly string[] | null = null;
  #initialized: Deferred.Deferred<void, ProviderClientOperationError> | null = null;
  #scope = Scope.makeUnsafe();
  #mcpToolCheck: McpToolCheck | undefined;
  #toolLoopCheck: McpToolCheck | undefined;
  #initialization: InitializeResponse | null = null;
  #sessionMcpRefusal: { by: InitializeResponse | null; takesStdio: boolean } | null = null;
  #startTimeoutMs: number | null = null;
  #models: AcpModel[] = [];
  #firstModelListAt: number | null = null;
  #modelListSettled = false;
  #modelsFromNewerProcess = false;
  #openingAgainListsTools = true;
  readonly #toolWaitEnds = new Map<string, Deferred.Deferred<void>>();
  #lastTurnStartedAt = 0;
  #signedIn = false;
  #withoutModelsReason: string | null = null;
  #mainSignInCheck: Deferred.Deferred<boolean> | null = null;
  readonly #subagents = newSubagentState();
  readonly #subagentThreads = new Map<string, string>();
  readonly #openCodeLaunches = new Map<string, OpenCodeLaunches>();
  readonly #selfWakes = new WeakMap<AcpThread, { left: number; until: number; commands: string }>();
  readonly #loopGuards = new LoopGuardRegistry();

  constructor(
    cli: AgentCliInfo,
    requestTimeoutMs: number,
    private readonly options: AcpProviderOptions,
  ) {
    super();
    this.#flavor = options.flavor;
    this.#cli = cli;
    this.#transport = this.#newTransport(null, (error) => {
      this.handOverCutAnswers();
      this.#stopSubagents();
      this.#reportSteersUnreadAtExit();
      this.emit("exit", error);
    });
    this.#requestTimeoutMs = requestTimeoutMs;
    this.#configuration = new AcpConfiguration({
      connection: () => this.#requireConnection(),
      scope: () => this.#scope,
      label: () => this.#label,
      provider: options.provider,
      requestTimeoutMs,
      discoveryCwd: () => this.#discoveryFolder(),
      skipsModelEfforts: options.skipsModelEfforts,
      processWideModel: options.flavor.processWideModel === true,
      setsConfigOnlyOnChange: options.flavor.setsConfigOnlyOnChange === true,
      modelSetUnsaved: options.flavor.modelSetUnsaved,
      modelNotOffered: options.flavor.modelNotOffered,
      loadingRefusalMs: options.flavor.loadingRefusalMs,
      listedModelRefused: options.flavor.listedModelRefused,
      modelRefusalMayEnd: options.flavor.modelRefusalMayEnd,
      confirmsUnlistedModel: options.flavor.confirmsUnlistedModel,
      modelConfigId: options.flavor.modelConfigId,
      configSetUnsaved: options.flavor.configSetUnsaved,
      configConflict: options.flavor.configConflict,
      keepProbeSession: () => options.flavor.closeKeepsSession === true && this.#supportsSessionResume,
      probeCloseDelayMs: options.flavor.probeCloseDelayMs,
      deletesSessions: () => this.#deletesSessions,
      discarded: (sessionId) => this.#discardSession(sessionId),
      effortCategories: options.flavor.effortCategories,
      stillStarting: options.flavor.stillStarting,
    });
  }

  #processEnvironment(): Record<string, string> {
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined) values[key] = value;
    return Object.assign(values, cliPathEnvironment(this.#cli), this.options.env, this.options.extraEnv?.());
  }

  #discoveryFolder(): string {
    const folder = this.options.discoveryCwd?.();
    if (folder === undefined) return process.cwd();
    try {
      this.#flavor.trustFolder?.(folder, this.#processEnvironment());
    } catch (error) {
      this.emit("diagnostic", this.#redact(`OpenBot could not trust the ${this.#label} folder: ${String(error)}`));
    }
    return folder;
  }

  #newTransport(chatFolder: string | null, exit: (error: Error) => void): AcpConnection {
    const permissionRequests: PermissionRequestCalls = new Map();
    let historyDrain: Promise<void> | undefined;
    const processFolder = this.options.processFolder;
    return new AcpConnection({
      provider: this.options.provider,
      namesWindowsBlock: this.options.provider === "acp",
      cli: this.#cli,
      argv: this.options.argv,
      env: this.options.env,
      extraEnv: this.options.extraEnv,
      confine: this.options.confine && ((target) => this.#confineProcess(target)),
      causeLine: this.options.causeLine,
      privateTemp: this.options.privateTemp,
      launchProcess: this.options.launchProcess,
      detachedHelper: this.options.flavor.detachedHelper,
      cwd: processFolder && (() => processFolder(chatFolder)),
      label: () => this.#label,
      redact: (text) => this.#redact(text),
      consume: (message) => this.#consumeMessage(message, permissionRequests),
      historyBackpressure: () => historyDrain,
      retriesRefusedRequestsTyped: this.options.flavor.retriesRefusedRequestsTyped === true,
      diagnostic: (message, origin) => {
        const failedSession = this.options.flavor.sdkHarness?.failedSession(message);
        const failedTurn = failedSession ? this.#threads.get(failedSession)?.activeTurn : undefined;
        if (failedTurn && failedTurn.sdkFailureAt === null) failedTurn.sdkFailureAt = failedTurn.text.length;
        this.emit("diagnostic", message, origin);
      },
      exit,
      client: () => ({
        requestPermission: (params) =>
          runCauseEffect(
            this.#requestPermission(params).pipe(
              Effect.ensuring(Effect.sync(() => this.#forgetPermissionRequest(permissionRequests, params))),
            ),
          ),
        sessionUpdate: (params) => {
          historyDrain = this.#sessionUpdate(params);
        },
        createElicitation: (params) => runCauseEffect(this.#createElicitation(params)),
        extMethod: (method, params) =>
          runCauseEffect(
            method.replace(/^_/u, "") === this.#flavor.mcpElicitationMethod
              ? this.#requestMcpElicitation(params)
              : this.#requestUserInput(method, params),
          ),
        extNotification: (method, params) => this.#extNotification(method, params),
      }),
    });
  }

  readonly readHistory = Effect.fn("AcpAgentClient.readHistory")(function* (
    this: AcpAgentClient,
    request: ProviderHistoryRequest,
    consume: ProviderHistoryConsumer,
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    const history = this.options.history;
    const reader = history?.read;
    const append = history?.append;
    const stored = request.providerOnly ? undefined : reader;
    const complete = history?.complete;
    if (request.providerOnly && complete && (yield* complete(request))) return;
    const durableReplay = append && reader;
    let storedStopped = false;
    const readStored = (storedRequest: ProviderHistoryRequest) =>
      reader
        ? reader(storedRequest, (fragment) =>
            consume(fragment).pipe(
              Effect.tap((continueReading) =>
                Effect.sync(() => {
                  storedStopped = !continueReading;
                }),
              ),
            ),
          )
        : Effect.void;
    if (stored && !durableReplay) {
      yield* readStored(request);
      if (storedStopped) return;
      if (complete && (yield* complete(request))) return;
    } else if (stored && durableReplay) {
      if (complete && (yield* complete(request))) {
        yield* readStored(request);
        return;
      }
    }
    if (!request.cwd) {
      if (stored && durableReplay) yield* readStored(request);
      return;
    }
    yield* this.#ensureInitializedEffect();
    if (this.#supportsSessionResume || !this.#loadsSessions) {
      if (stored && durableReplay) yield* readStored(request);
      return;
    }
    if (this.#openingTurns.has(request.threadId) || this.#threads.get(request.threadId)?.activeTurn) {
      if (stored && durableReplay) yield* readStored(request);
      return;
    }
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    let resolveEnded!: () => void;
    const ended = new Promise<void>((resolve) => {
      resolveEnded = resolve;
    });
    const controller = new AbortController();
    const replay: HistoryReplay = {
      consume:
        durableReplay && append ? (fragment) => append(request.threadId, fragment).pipe(Effect.as(true)) : consume,
      items: request.items,
      itemsById: new Map(),
      textOffsets: new Map(),
      currentTurnId: null,
      currentUserMessageId: null,
      currentUserItemId: null,
      currentAgentItemId: null,
      currentThoughtPart: null,
      turnHasOutput: false,
      turnSequence: 0,
      hasUpdates: false,
      queue: [],
      controller,
      stopped: false,
      sourceDone: false,
      draining: null,
      yieldAt: performance.now() + ACP_HISTORY_SLICE_MS,
      done,
      resolveDone,
      ended,
      pending: 0,
      error: null,
    };
    this.#historyReplays.set(request.threadId, replay);
    const release = Effect.gen({ self: this }, function* () {
      controller.abort();
      if (!replay.sourceDone) this.#abortHistoryReplay(replay);
      if (this.#historyReplays.get(request.threadId) === replay) this.#historyReplays.delete(request.threadId);
      resolveEnded();
      const thread = this.#threads.get(request.threadId);
      if (thread && !thread.activeTurn) yield* this.#threads.markIdle(thread);
    });
    return yield* Effect.gen({ self: this }, function* () {
      try {
        providerResult(
          yield* Effect.result(
            this.#startThread(
              {
                threadId: request.threadId,
                cwd: request.cwd,
                includeTurns: request.items === "full",
                dynamicTools: visibleDynamicTools(this.provider, undefined, this.#flavor.openCodeExecute === true),
              },
              true,
            ),
          ),
        );
      } catch (error) {
        if (error instanceof MissingAcpSessionError) {
          if (stored && durableReplay) yield* readStored(request);
          return;
        }
        return yield* providerFailure(error);
      }
      this.#finishHistoryTurn(replay);
      this.#finishHistoryReplay(replay);
      yield* Effect.promise(() => replay.done);
      if (replay.error) return yield* providerFailure(replay.error);
      if (durableReplay && (!request.providerOnly || replay.hasUpdates)) {
        yield* readStored({
          threadId: request.threadId,
          items: request.items,
          ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        });
      }
    }).pipe(Effect.ensuring(release));
  });

  get #label(): string {
    return this.options.label ?? agentProviderName(this.provider);
  }

  #redact(text: string): string {
    let result = redactText(text);
    for (const value of this.options.redactValues?.() ?? []) {
      if (value.length < 4) continue;
      result = result.split(value).join("[redacted]");
    }
    return result;
  }

  #modelNotFoundText(thread: AcpThread, detail: string): string {
    const reason = shownFailureDetail(detail.replace(FAILURE_TEXT_PREFIX, ""));
    const model = thread.currentModelId;
    if (!model) return sourceText("error.provider.acpModelNotFoundUnnamed", { provider: this.#label, detail: reason });
    const name =
      this.#models.find((candidate) => candidate.id === model)?.name ?? this.options.modelName?.(model, model) ?? model;
    return sourceText("error.provider.acpModelNotFound", { provider: this.#label, model: name, detail: reason });
  }

  #withFailureDetail(error: unknown): unknown {
    if (!(error instanceof RequestError) || failureDetail(error) === null) return error;
    return new RequestError(error.code, this.#redact(failureText(error).replace(/^RequestError:\s*/u, "")), error.data);
  }

  readonly #sessionSetupFailure = (failure: ProviderClientOperationError) => {
    const error = failure.cause;
    if (!(error instanceof RequestError) || !this.#flavor.retryableSessionSetupFailure) return failure;
    const status = dataHttpStatus(error.data);
    if ((status !== null && status >= 400 && status < 500) || isAuthenticationError(error)) return failure;
    const message = this.#flavor.retryableSessionSetupFailure(error, failureText(error));
    return message ? providerFailure(new RetryableSessionSetupError(error, message)) : failure;
  };

  get running(): boolean {
    return this.#transport.running;
  }

  get withoutModelsReason(): string | null {
    return this.#withoutModelsReason;
  }

  #notRunning(): ProviderStoppedError {
    return new ProviderStoppedError(this.#label, "ACP client is not running.");
  }

  start(): void {
    if (this.running) return;
    this.#scope = Scope.makeUnsafe();
    this.#takeMcpAddresses();
    if (this.#flavor.toolLoopRefusal)
      this.#toolLoopCheck = new McpToolCheck("opencode", this.#scope, !!this.options.confine);
    this.#promptAnswered = false;
    this.#providerLost = false;
    this.#closedSharedSessions = 0;
    this.#transport.start();
  }

  markTurnsStoppedForShutdown(): void {
    for (const id of this.#threads.ids()) {
      const turn = this.#threads.get(id)?.activeTurn;
      if (!turn) continue;
      turn.stopped = true;
      turn.stop.abort();
    }
  }

  readonly stop = Effect.fn("AcpAgentClient.stop")(function* (
    this: AcpAgentClient,
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    yield* this.#deleteThrowawaySessions();
    const leftoverSessions = this.#leftoverSessions();
    const leftovers = leftoverSessions.flatMap((id) => this.#flavor.sessionFiles?.(this.options.argv, id) ?? []);
    yield* this.#transport
      .stop(
        Effect.gen({ self: this }, function* () {
          this.#initialized = null;
          for (const replay of this.#historyReplays.values()) this.#abortHistoryReplay(replay);
          this.#historyReplays.clear();
          this.#backgroundReplays.clear();
          for (const [id, released] of this.#threads.releasedThreads()) this.#keepPrompts(id, released);
          const threads = this.#threads.clear();
          for (const thread of threads) this.#noteIdleStop(thread);
          for (const thread of threads) this.#keepStoppedPrompts(thread);
          for (const thread of threads) thread.mcp.close();
          yield* Effect.forEach(
            threads,
            (thread) => (thread.transport ? thread.transport.stop(Effect.void).pipe(Effect.ignore) : Effect.void),
            { concurrency: "unbounded", discard: true },
          );
          yield* Effect.forEach(
            this.#openingSessionProcesses,
            (transport) => transport.stop(Effect.void).pipe(Effect.ignore),
            { concurrency: "unbounded", discard: true },
          );
          yield* Effect.forEach(threads, (thread) => thread.relays, { concurrency: "unbounded", discard: true });
          this.#startingThreads.clear();
          this.#stopSubagents();
          this.#serverRequests.rejectAll("ACP session stopped.");
          this.#cancelledPermissionCalls.clear();
          yield* this.#leaveMcpAddresses();
        }),
      )
      .pipe(
        Effect.ensuring(Scope.close(this.#scope, Exit.void)),
        Effect.ensuring(
          Effect.sync(() => {
            for (const id of leftoverSessions) this.#deleteSessionByCommand(id);
          }),
        ),
      );
    yield* Effect.forEach(
      leftovers,
      (path) => Effect.tryPromise(() => rm(path, { recursive: true, force: true })).pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true },
    );
  }, Effect.uninterruptible);

  #takeMcpAddresses(): void {
    if (this.#mcpAddresses || !this.options.mcpAddresses) return;
    this.#mcpAddresses = this.options.mcpAddresses.take();
    this.#bridge = this.#mcpAddresses.bridge;
  }

  #leaveMcpAddresses(): Effect.Effect<void, ProviderClientOperationError> {
    const addresses = this.#mcpAddresses;
    if (!addresses || !this.options.mcpAddresses) return this.#bridge.close().pipe(toProviderClientOperationError);
    this.#mcpAddresses = null;
    this.#bridge = new LocalMcpBridge();
    return this.options.mcpAddresses.park(addresses);
  }

  #leftoverSessions(): readonly string[] {
    const ids = new Set(this.#discardedSessions);
    this.#discardedSessions.clear();
    if (this.#deletesSessions) return [];
    for (const id of this.#threads.ids()) if (this.#threads.get(id)?.throwaway) ids.add(id);
    if (this.#privateSession) ids.add(this.#privateSession.sessionId);
    const keptProbe = this.#configuration.takeKeptProbe();
    if (keptProbe) ids.add(keptProbe);
    return [...ids];
  }

  #discardSession(sessionId: string): void {
    if (this.options.profileGeneration || !this.#flavor.sessionDeleteCommand) this.#discardedSessions.add(sessionId);
    else this.#deleteSessionByCommand(sessionId);
  }

  #deleteSessionByCommand(sessionId: string): void {
    const command = this.#flavor.sessionDeleteCommand;
    const argv = command?.argv(this.options.argv, sessionId);
    if (!command || !argv) return;
    const run = sessionDeleteCommands.withPermit(this.#transport.run(argv, ACP_SESSION_DELETE_COMMAND_MS));
    Effect.runFork(
      run.pipe(
        Effect.retry({
          times: 1,
          schedule: Schedule.spaced(ACP_SESSION_DELETE_RETRY),
          while: (failure) => command.busy.test(commandOutput(failure.cause)),
        }),
        Effect.catch((failure) =>
          Effect.sync(() => {
            const output = commandOutput(failure.cause);
            if (command.missing.test(output)) return;
            logger.warn("OpenBot could not delete a helper session of an ACP agent.", {
              provider: this.provider,
              reason: this.#redact(output || failureText(failure.cause)),
            });
          }),
        ),
      ),
    );
  }

  readonly #deleteThrowawaySessions = Effect.fn("AcpAgentClient.deleteThrowawaySessions")(function* (
    this: AcpAgentClient,
  ) {
    if (!this.#deletesSessions) return;
    const throwaway = [...this.#threads.ids()].flatMap((id) => {
      const thread = this.#threads.get(id);
      return thread?.throwaway ? [thread] : [];
    });
    yield* Effect.forEach(throwaway, (thread) => this.deleteThread(thread.id).pipe(Effect.ignore), {
      concurrency: "unbounded",
      discard: true,
    });
  });

  readonly readSessionSettings = Effect.fn("AcpAgentClient.readSessionSettings")(function* (
    this: AcpAgentClient,
    threadId: string,
  ): Effect.fn.Return<AgentSessionSettingsSnapshot, ProviderClientOperationError> {
    yield* this.#threads.wake(threadId).pipe(toProviderClientOperationError);
    const thread = yield* providerSync(() => this.#requireThread(threadId));
    return this.#configuration.sessionSettings(thread.configOptions);
  });

  readonly setSessionSetting = Effect.fn("AcpAgentClient.setSessionSetting")(function* (
    this: AcpAgentClient,
    threadId: string,
    configId: string,
    value: AgentSessionSettingValue,
  ): Effect.fn.Return<AgentSessionSettingsSnapshot, ProviderClientOperationError> {
    yield* this.#threads.wake(threadId).pipe(toProviderClientOperationError);
    let thread = yield* providerSync(() => this.#requireThread(threadId));
    if (thread.activeTurn) return yield* providerFailure(new Error(sourceText("error.provider.sessionSettingsBusy")));
    if (thread.needsResume && thread.transport && !thread.transport.running) {
      yield* this.#reopenThread(thread);
      thread = yield* providerSync(() => this.#requireThread(threadId));
    }
    const snapshot = yield* this.#configuration.set(thread, configId, value);
    this.#publishSessionSettings(thread);
    return snapshot;
  });

  #publishSessionSettings(thread: AcpThread): void {
    this.emit("notification", {
      method: "openbot/sessionSettings/updated",
      params: { threadId: thread.id, ...this.#configuration.sessionSettings(thread.configOptions) },
    });
  }

  #compacted(thread: AcpThread, compactionId?: string): void {
    if (thread.activeTurn) {
      markAnswered(thread.activeTurn);
      thread.activeTurn.showedPlanOrCompaction = true;
      thread.activeTurn.contextCompacted = true;
    }
    this.#contextCompacted(thread, compactionId);
  }

  #contextCompacted(thread: AcpThread, compactionId?: string): void {
    thread.instructionsSent = null;
    this.#turnContext.noteCompaction(thread.id);
    this.emit("notification", {
      method: "openbot/context-compaction",
      params: { threadId: thread.id, status: "completed", ...(compactionId ? { compactionId } : {}) },
    });
  }

  #agentCompaction({ sessionId, status }: AcpCompactionNotice): void {
    const thread = this.#threads.get(sessionId);
    if (!thread) return;
    const turn = thread.activeTurn;
    const turnOpen = turn !== null && !turn.completing && !turn.stopped;
    if (turnOpen) {
      turn.lastActivityAt = Date.now();
      if (status === "running") turn.compacting = true;
      else delete turn.compacting;
    } else if (status === "running") return;
    if (status === "completed") this.#contextCompacted(thread);
    else this.emit("notification", { method: "openbot/context-compaction", params: { threadId: thread.id, status } });
  }

  releaseIdleThreads(): Effect.Effect<void, ProviderClientOperationError> {
    return this.#threads.releaseIdle();
  }

  releaseExtraIdleThreads(): Effect.Effect<void, ProviderClientOperationError> {
    return this.#threads.releaseExtraIdle();
  }

  readonly releaseQuietBackgroundThreads = Effect.fn("AcpAgentClient.releaseQuietBackgroundThreads")(function* (
    this: AcpAgentClient,
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    if (!this.#loadsSessions) return;
    const now = Date.now();
    const closed = yield* this.#threads.releaseWhere(
      (thread) =>
        thread.workHold !== null &&
        (thread.transport !== null || this.#closesSessions) &&
        now - thread.workHold.changedAt >= ACP_WORK_HOLD_QUIET_RELEASE_MS,
    );
    for (const thread of closed)
      logger.warn("Closed an ACP session with quiet running work, because memory is low.", {
        provider: this.provider,
        threadId: thread.id,
      });
  });

  outgrewProcess(): boolean {
    return this.#closedSharedSessions >= ACP_SHARED_PROCESS_CLOSED_SESSIONS;
  }

  canReleaseProcess(): boolean {
    if (this.#threads.ids().next().done) return true;
    if (this.runsBackgroundWork()) return false;
    return this.#supportsSessionResume || this.#loadsSessions;
  }

  runsBackgroundWork(): boolean {
    return this.backgroundWorkThreads().length > 0;
  }

  backgroundWorkThreads(): string[] {
    return [...this.#threads.ids()].filter((id) => {
      const thread = this.#threads.get(id);
      return (
        thread &&
        (thread.workHold ||
          this.#keepsHeldPrompt(thread) ||
          this.#heldByBackgroundSubagent(thread) ||
          this.#watchesBackground(thread))
      );
    });
  }

  worksOnTurn(): boolean {
    return (
      this.#startingThreads.size > 0 ||
      this.#openingTurns.size > 0 ||
      [...this.#threads.ids()].some((id) => this.#threads.get(id)?.activeTurn)
    );
  }

  runsTurn(externalThreadId: string, turnId: string): boolean {
    return this.#openingTurns.has(externalThreadId) || this.#threads.get(externalThreadId)?.activeTurn?.id === turnId;
  }

  turnSilence(externalThreadId: string, turnId: string): TurnSilence | null {
    const thread = this.#threads.get(externalThreadId);
    const turn = thread?.activeTurn;
    if (!thread || !turn || turn.id !== turnId || turn.completing || turn.stopped) return null;
    if (!waitsOnModel(turn) || turn.awaitingCommands || turn.openbotToolCalls > 0) return null;
    if (turn.compacting)
      return {
        since: turn.lastActivityAt,
        noticeAfterMs: ACP_COMPACTION_SILENCE_NOTICE_MS,
        service: this.#providerName(thread),
      };
    if (this.#flavor.promptOpenForBackgroundTasks && this.#flavor.silentTurnLimitMs === undefined) return null;
    const agentLimit =
      this.options.turnStallMs ?? this.#flavor.silentTurnLimitMs ?? this.#flavor.turnStallMs ?? ACP_TURN_STALL_MS;
    return {
      ...turnSilenceSince(turn.lastActivityAt + (turn.retryWaitMs ?? 0), this.#modelStallMs(thread, agentLimit)),
      service: this.#providerName(thread),
    };
  }

  callRelayedMcpTool(
    externalThreadId: string,
    config: McpServerConfig,
    tool: string,
    args: McpToolArguments,
    startedAt?: number,
  ): Effect.Effect<RelayedMcpToolOutcome | null> {
    return this.#relayFor(externalThreadId, config)?.callTool(tool, args, startedAt) ?? Effect.succeed(null);
  }

  relaysMcpServer(externalThreadId: string, config: McpServerConfig): boolean {
    return this.#relayFor(externalThreadId, config) !== undefined;
  }

  #relayFor(externalThreadId: string, config: McpServerConfig): StdioMcpRelay | undefined {
    const thread = this.#threads.get(externalThreadId);
    if (!thread || thread.relayed.byName.size === 0) return undefined;
    return thread.relayed.byName.get(acpMcpServerName(config, thread.relayed.own, this.#flavor.mcpServerName));
  }

  readonly stopBackgroundWork = Effect.fn("AcpAgentClient.stopBackgroundWork")(function* (
    this: AcpAgentClient,
    sessionId: string,
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    const thread = this.#threads.get(sessionId);
    if (!thread || thread.activeTurn || this.#openingTurns.has(sessionId) || !this.#holdsPrompt(thread)) return;
    if (!this.#closesSessions || !this.#loadsSessions) return yield* this.#cancelSession(thread);
    yield* this.#threads.releaseNow(thread);
  });

  readonly releaseThread = Effect.fn("AcpAgentClient.releaseThread")(function* (
    this: AcpAgentClient,
    sessionId: string,
    resumes = false,
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    const released = resumes ? this.#threads.released(sessionId) : undefined;
    const thread = this.#threads.get(sessionId);
    if (resumes) {
      if (thread) this.#keepStoppedPrompts(thread);
      else if (released) this.#keepPrompts(sessionId, released);
    }
    this.#threads.forget(sessionId);
    if (!resumes) {
      this.#turnContext.forget(sessionId);
      stoppedSessionPrompts.delete(this.#stoppedPromptsKey(sessionId));
      this.#answeredModels.delete(sessionId);
      stoppedUnsentPrompts.delete(sessionId);
    }
    if (thread) {
      this.#loopGuards.deleteSession(thread.agentId, sessionId);
      this.#showCommandWait(thread, false);
      yield* this.#threads.close(thread).pipe(toProviderClientOperationError);
    }
    if (!resumes) idleStoppedSessions.delete(sessionId);
  });

  readonly deleteThread = Effect.fn("AcpAgentClient.deleteThread")(function* (
    this: AcpAgentClient,
    sessionId: string,
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    yield* this.deleteSessionHistory(sessionId);
  });

  readonly deleteSessionHistory = Effect.fn("AcpAgentClient.deleteSessionHistory")(function* (
    this: AcpAgentClient,
    sessionId: string,
  ): Effect.fn.Return<boolean, ProviderClientOperationError> {
    if (!this.#deletesSessions) return false;
    const thread = this.#threads.get(sessionId);
    const connection = thread?.transport ? thread.transport.connection : this.#transport.connection;
    if (!connection) return false;
    yield* providerCall(() => connection.deleteSession({ sessionId })).pipe(
      Effect.timeout(ACP_SESSION_DELETE_MS),
      Effect.mapError(providerFailure),
    );
    return true;
  });

  #answeredOnModel(thread: AcpThread): boolean {
    return thread.currentModelId !== null && this.#answeredModels.get(thread.id) === thread.currentModelId;
  }

  #forgetMissingSession(sessionId: string): void {
    this.#threads.forget(sessionId);
    this.#turnContext.forget(sessionId);
    stoppedUnsentPrompts.delete(sessionId);
    stoppedSessionPrompts.delete(this.#stoppedPromptsKey(sessionId));
    this.#answeredModels.delete(sessionId);
    idleStoppedSessions.delete(sessionId);
    const thread = this.#threads.get(sessionId);
    if (!thread) return;
    this.#threads.detach(thread);
    this.#mcpStarted(thread);
    this.#stopThreadSubagents(thread.id);
    thread.mcp.close();
    Effect.runFork(
      thread.transport
        ? thread.transport.stop(Effect.void).pipe(Effect.ignore, Effect.andThen(thread.relays))
        : thread.relays,
    );
  }

  readonly #closeSession = Effect.fn("AcpAgentClient.closeSession")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    this.#markSessionClosed(thread.id);
    this.#showCommandWait(thread, false);
    this.#mcpStarted(thread);
    this.#noteIdleStop(thread);
    this.#stopThreadSubagents(thread.id);
    thread.mcp.close();
    if (thread.transport) return yield* thread.transport.stop(Effect.void).pipe(Effect.ensuring(thread.relays));
    const closed = Deferred.makeUnsafe<void>();
    this.#closingSessions.set(thread.id, closed);
    yield* thread.relays.pipe(
      Effect.andThen(
        this.#sharesSessionProcess
          ? this.#closeSharedSession(thread.id)
          : providerCall(() =>
              this.#transport.connection
                ?.closeSession({ sessionId: thread.id, ...this.#forcedClose })
                .catch(() => undefined),
            ).pipe(Effect.asVoid),
      ),
      Effect.ensuring(
        Effect.suspend(() => {
          if (this.#closingSessions.get(thread.id) === closed) this.#closingSessions.delete(thread.id);
          return Deferred.succeed(closed, undefined);
        }),
      ),
    );
  });

  readonly #closeSharedSession = Effect.fn("AcpAgentClient.closeSharedSession")(function* (
    this: AcpAgentClient,
    sessionId: string,
    afterStop = false,
  ): Effect.fn.Return<void> {
    const connection = this.#transport.connection;
    if (!connection || !this.running) return;
    const closed = yield* Effect.result(
      providerCall(() => connection.closeSession({ sessionId })).pipe(
        this.#backgroundTimeout("session/close", ACP_REPEAT_CLOSE_MS),
      ),
    );
    this.#closedSharedSessions += 1;
    if (Result.isSuccess(closed) || !this.running || isSessionNotFound(closed.failure.cause, sessionId, this.#flavor))
      return;
    logger.warn("An ACP agent did not close a chat in the process that its chats share.", {
      provider: this.provider,
      afterStop,
      reason: this.#redact(failureText(closed.failure.cause)),
    });
    this.#closedSharedSessions = ACP_SHARED_PROCESS_CLOSED_SESSIONS;
    if (afterStop)
      yield* this.#endAgentProcess(sourceText("error.provider.acpStopUnfinished", { provider: this.#label }));
  });

  #sessionCloseEnded(sessionId: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      const closing = this.#closingSessions.get(sessionId);
      if (!closing) return Effect.void;
      return Deferred.await(closing).pipe(
        Effect.timeoutOrElse({
          duration: ACP_SESSION_CLOSE_WAIT_MS,
          orElse: () =>
            Effect.sync(() => {
              if (this.#closingSessions.get(sessionId) === closing) this.#closingSessions.delete(sessionId);
              logger.warn("An ACP session did not close in time. OpenBot opens it again.", {
                provider: this.provider,
              });
            }),
        }),
      );
    });
  }

  #stoppedPromptsKey(sessionId: string): string {
    return `${this.provider}\u0000${this.options.argv[0] ?? ""}\u0000${sessionId}`;
  }

  #keepStoppedPrompts(thread: AcpThread): void {
    if (thread.activeTurn || thread.promptUnconfirmed) return;
    this.#keepPrompts(thread.id, thread);
  }

  #keepPrompts(sessionId: string, state: StoppedSessionPrompts & Pick<AcpThread, "throwaway">): void {
    if (!this.#flavor.reopenKeepsPrompts || state.throwaway || state.instructionsSent === null) return;
    const key = this.#stoppedPromptsKey(sessionId);
    stoppedSessionPrompts.delete(key);
    stoppedSessionPrompts.set(key, {
      instructionsSent: state.instructionsSent,
      contextUsed: null,
      promptsSinceInstructions: state.promptsSinceInstructions,
    });
    for (const oldest of stoppedSessionPrompts.keys()) {
      if (stoppedSessionPrompts.size <= STOPPED_SESSION_PROMPTS_LIMIT) break;
      stoppedSessionPrompts.delete(oldest);
    }
  }

  #noteIdleStop(thread: AcpThread): void {
    if (!this.#flavor.restartNoticeOnReload || thread.activeTurn) return;
    if (thread.workHold !== null || thread.backgroundUntil !== 0 || this.#heldByBackgroundSubagent(thread)) return;
    idleStoppedSessions.add(thread.id);
  }

  #markSessionClosed(sessionId: string): void {
    this.#announcedMcpServers.delete(sessionId);
    const now = Date.now();
    for (const [id, at] of this.#closedSessions)
      if (now - at >= UNCLAIMED_MCP_FAILURE_MS) this.#closedSessions.delete(id);
    this.#closedSessions.set(sessionId, now);
  }

  #closedRecently(sessionId: string): boolean {
    const at = this.#closedSessions.get(sessionId);
    return at !== undefined && Date.now() - at < UNCLAIMED_MCP_FAILURE_MS;
  }

  failedStartWasUnsent = (): boolean => true;

  unsentPrompt(sessionId: string): UnsentPrompt | null {
    const stopped = stoppedUnsentPrompts.get(sessionId);
    const sent = this.#threads.get(sessionId)?.activeTurn?.promptSent;
    if (!stopped && !sent) return null;
    return { handoff: stopped?.handoff, sent: sent ? Deferred.await(sent) : null };
  }

  #noteMcpStarted(sessionId: string): void {
    const thread = this.#threads.get(sessionId);
    if (thread) this.#mcpStarted(thread);
    this.#checkAnnouncedMcpServers(sessionId);
    const now = Date.now();
    for (const [id, at] of this.#startedMcpSessions)
      if (now - at >= UNCLAIMED_MCP_FAILURE_MS) this.#startedMcpSessions.delete(id);
    this.#startedMcpSessions.set(sessionId, now);
  }

  #claimMcpStartup(thread: AcpThread): void {
    const startedAt = this.#startedMcpSessions.get(thread.id);
    this.#startedMcpSessions.delete(thread.id);
    if (startedAt !== undefined && startedAt >= thread.mcpSentAt) this.#mcpStarted(thread);
  }

  readonly threadMcpTools = Effect.fn("AcpAgentClient.threadMcpTools")(function* (
    this: AcpAgentClient,
    sessionId: string,
    serverName: string,
  ): Effect.fn.Return<ThreadMcpTools> {
    const thread = this.#threads.get(sessionId);
    const state = thread ? (yield* this.#sessionMcpStates(thread, [serverName])).get(serverName) : undefined;
    if (state === undefined || state === "pending") return "pending";
    return state === "loaded" ? "loaded" : [];
  }).bind(this);

  readonly #sessionMcpStates = Effect.fn("AcpAgentClient.sessionMcpStates")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    names: readonly string[],
  ): Effect.fn.Return<ReadonlyMap<string, AcpSessionMcpState>> {
    const list = this.#flavor.sessionMcpList;
    if (!list || !this.running) return new Map();
    const answer = yield* Effect.result(
      providerCall(() =>
        this.#sessionConnection(thread).extMethod(list.method, { sessionId: thread.id, cache: true }),
      ).pipe(
        Effect.timeoutOrElse({
          duration: SESSION_MCP_LIST_TIMEOUT_MS,
          orElse: () =>
            Effect.fail(providerFailure(new TimeoutError(`${this.#label} request timed out: ${list.method}`))),
        }),
      ),
    );
    if (Result.isSuccess(answer)) return new Map(names.map((name) => [name, list.state(answer.success, name)]));
    logger.warn("An ACP agent did not give the MCP servers of a chat.", {
      provider: this.provider,
      message: this.#redact(
        answer.failure.cause instanceof Error ? answer.failure.cause.message : String(answer.failure.cause),
      ),
    });
    return new Map();
  });

  #noteAnnouncedMcpServer({ sessionId, name }: { sessionId: string; name: string }): void {
    const names = this.#announcedMcpServers.get(sessionId) ?? new Set<string>();
    names.add(name);
    this.#announcedMcpServers.set(sessionId, names);
    this.#checkAnnouncedMcpServers(sessionId);
  }

  #checkAnnouncedMcpServers(sessionId: string): void {
    const thread = this.#threads.get(sessionId);
    const announced = this.#announcedMcpServers.get(sessionId);
    if (!thread || !announced) return;
    for (const bridge of thread.mcp.servers) announced.delete(bridge.name);
    if (announced.size > 0)
      Effect.runFork(this.#reportAnnouncedWithoutTools(thread, announced).pipe(Effect.forkIn(this.#scope)));
  }

  readonly #reportAnnouncedWithoutTools = Effect.fn("AcpAgentClient.reportAnnouncedWithoutTools")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    announced: Set<string>,
  ) {
    const states = yield* this.#sessionMcpStates(thread, [...announced]);
    for (const [name, state] of states) {
      if (state === "pending" || !announced.delete(name) || state !== "failed") continue;
      if (this.#threads.get(thread.id) !== thread) return;
      if (!thread.restore.mcpServers.some((server) => server.name === name)) continue;
      const saved = this.#savedMcpServerName(thread.cwd, name);
      logger.warn("An ACP agent has no tools of an MCP server that it announced as ready.", {
        provider: this.provider,
        server: saved,
      });
      this.options.reportMcpDrops?.(this.provider, [
        {
          name: saved,
          reason: "failed_in_provider",
          detail: sourceText("error.backend.mcpServerFailedForProvider", {
            provider: agentProviderName(this.provider),
            name: saved,
          }),
        },
      ]);
    }
  });

  #mcpStarted(thread: AcpThread): void {
    if (thread.mcpStartup) Deferred.doneUnsafe(thread.mcpStartup, Exit.void);
    thread.mcpStartup = null;
  }

  readonly #awaitMcpStartup = Effect.fn("AcpAgentClient.awaitMcpStartup")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
  ): Effect.fn.Return<boolean> {
    const started = thread.mcpStartup;
    const limit = this.#flavor.mcpStartupWait?.ms;
    if (!started || limit === undefined) return false;
    const left = thread.mcpSentAt + limit - Date.now();
    if (left > 0)
      yield* Effect.raceFirst(Deferred.await(started), Effect.raceFirst(Effect.sleep(left), turnStopped(turn)));
    if (!turn.stopped) thread.mcpStartup = null;
    return true;
  });

  readonly readUsageText = Effect.fn("AcpAgentClient.readUsageText")(function* (
    this: AcpAgentClient,
    _model: string,
    prompt: string,
  ): Effect.fn.Return<string | null, ProviderClientOperationError> {
    if (!this.running) return yield* providerFailure(this.#notRunning());
    yield* this.#ensureInitializedEffect();
    if (!this.#signedIn) return null;
    const answer = yield* this.#privatePromptLock.withPermit(
      this.#privatePromptOnce(prompt).pipe(
        Effect.timeoutOrElse({
          duration: this.#requestTimeoutMs,
          orElse: () =>
            Effect.fail(providerFailure(new TimeoutError(`${this.#label} request timed out: usage prompt`))),
        }),
      ),
    );
    return this.#redact(answer).trim() || null;
  });

  readonly #privatePromptOnce = Effect.fn("AcpAgentClient.privatePrompt")(function* (
    this: AcpAgentClient,
    text: string,
  ): Effect.fn.Return<string, ProviderClientOperationError> {
    const connection = yield* providerSync(() => this.#requireConnection());
    if (this.#privateSession?.connection !== connection) {
      if (this.#privateSession) this.#discardSession(this.#privateSession.sessionId);
      const { sessionId } = yield* providerCall(() =>
        connection.newSession({
          cwd: this.#discoveryFolder(),
          mcpServers: [],
          ...(this.#flavor.sessionMeta ? { _meta: this.#flavor.sessionMeta } : {}),
        }),
      );
      this.#privateSession = { connection, sessionId };
    }
    const { sessionId } = this.#privateSession;
    const answer: string[] = [];
    this.#privateAnswer = answer;
    return yield* providerCall(() => connection.prompt({ sessionId, prompt: [{ type: "text", text }] })).pipe(
      Effect.map(() => answer.join("")),
      Effect.onExit((exit) =>
        Effect.gen({ self: this }, function* () {
          this.#privateAnswer = null;
          if (!Exit.hasInterrupts(exit)) return;
          this.#discardSession(sessionId);
          this.#privateSession = null;
          yield* providerCall(() => connection.cancel({ sessionId })).pipe(Effect.ignore);
        }),
      ),
    );
  });

  readonly request = Effect.fn("AcpAgentClient.request")(function* <T>(
    this: AcpAgentClient,
    method: string,
    params: unknown,
    decoder: ResponseDecoder<T>,
    timeoutMs?: number,
  ): Effect.fn.Return<T, ProviderClientOperationError> {
    const sessionId = getString(params, "threadId");
    const transport = (sessionId ? this.#threads.get(sessionId)?.transport : null) ?? this.#transport;
    const ended = transport.ended;
    let result = yield* Effect.result(this.#requestEffect(method, params, decoder, timeoutMs));
    if (
      Result.isFailure(result) &&
      sessionId &&
      (method === "turn/start" || method === "thread/resume") &&
      (yield* this.#discardLostTurns(sessionId, result.failure.cause))
    )
      result = yield* Effect.result(this.#requestEffect(method, params, decoder, timeoutMs));
    try {
      return providerResult(result);
    } catch (error) {
      if (error instanceof TimeoutError)
        yield* Effect.forkIn(
          this.#endIfUnresponsive(sessionId ? this.#threads.get(sessionId) : undefined),
          this.#scope,
        );
      if (
        sessionId &&
        (method === "turn/start" || method === "thread/resume") &&
        !this.#threads.get(sessionId)?.transport &&
        !this.#threads.get(sessionId)?.activeTurn &&
        this.#flavor.lostServerUntilRestart?.(error)
      ) {
        logger.warn("An ACP agent lost the connection to its server.", {
          provider: this.provider,
          reason: this.#redact(failureText(error)),
        });
        yield* this.#endFailingProcess(sessionId, this.#serverLostEnd(), false);
        return yield* providerFailure(new Error(sourceText("error.provider.acpServerLost", { provider: this.#label })));
      }
      if (
        sessionId &&
        (method === "turn/start" ||
          (method === "thread/resume" && this.#flavor.restoreFailure?.(error, "resume") !== "confirm-missing")) &&
        !this.#threads.get(sessionId)?.activeTurn &&
        isSessionNotFound(error, sessionId, this.#flavor)
      ) {
        this.#forgetMissingSession(sessionId);
        if (this.#flavor.sessionEnded?.(error)) this.#endedSessions.add(sessionId);
        return yield* providerFailure(new MissingAcpSessionError(`ACP session not found: ${sessionId}`, error));
      }
      if (
        (method === "turn/start" || method === "thread/start" || method === "thread/resume") &&
        !(sessionId && this.#threads.get(sessionId)?.activeTurn) &&
        this.#flavor.notReadyAtStart?.(error)
      ) {
        logger.warn("An ACP agent was not ready for a message.", {
          provider: this.provider,
          method,
          reason: this.#redact(failureText(error)),
        });
        return yield* providerFailure(
          new Error(sourceText("error.provider.acpNotReadyBeforeStart", { provider: this.#label })),
        );
      }
      if (
        error instanceof RequestError &&
        (method === "turn/start" ||
          method === "turn/steer" ||
          ((method === "thread/start" || method === "thread/resume") && failureDetail(error) !== null))
      ) {
        const redacted = new RequestError(
          error.code,
          this.#redact(failureText(error).replace(/^RequestError:\s*/u, "")),
        );
        return yield* providerFailure(
          error instanceof RetryableSessionSetupError
            ? new RetryableSessionSetupError(redacted, error.recoveryMessage)
            : redacted,
        );
      }
      const beforePrompt = method === "thread/start" || method === "thread/resume" || method === "turn/start";
      return yield* providerFailure(
        yield* transport.explainEnd(error, ended, beforePrompt ? "beforePrompt" : "request"),
      );
    }
  });

  readonly #requestEffect = Effect.fn("AcpAgentClient.request")(function* <T>(
    this: AcpAgentClient,
    method: string,
    params: unknown,
    decoder: ResponseDecoder<T>,
    timeoutMs?: number,
  ): Effect.fn.Return<T, ProviderClientOperationError> {
    if (!this.running) return yield* providerFailure(this.#notRunning());
    switch (method) {
      case "initialize":
        yield* this.#ensureInitializedEffect(timeoutMs);
        return yield* providerSync(() => decoder({}));
      case "account/read": {
        if (!this.#signedIn) return yield* providerSync(() => decoder({ account: null, requiresOpenaiAuth: false }));
        const account = yield* this.#readProviderAccountEffect(timeoutMs);
        return yield* providerSync(() =>
          decoder({
            account: { type: this.provider, email: account.email, planType: account.planType },
            requiresOpenaiAuth: false,
          }),
        );
      }
      case "account/rateLimits/read":
        yield* this.#ensureInitializedEffect();
        if (!this.#signedIn) return yield* providerSync(() => decoder({ rateLimits: null, rateLimitsByLimitId: null }));
        {
          const readRateLimits = this.options.readRateLimits;
          const response = readRateLimits
            ? yield* readRateLimits(this.#requireConnection(), this.#requestedModel(params)).pipe(
                Effect.timeoutOrElse({
                  duration: timeoutMs ?? this.#requestTimeoutMs,
                  orElse: () =>
                    Effect.fail(
                      providerFailure(new TimeoutError(`${this.#label} request timed out: account/rateLimits/read`)),
                    ),
                }),
                Effect.mapError((failure) => providerFailure(this.#withFailureDetail(failure.cause))),
              )
            : { rateLimits: null, rateLimitsByLimitId: null };
          return yield* providerSync(() => decoder(response));
        }
      case "model/list":
        yield* this.#ensureInitializedEffect();
        if (this.#signedIn && !asksForStartModels(params)) {
          const firstRead = this.#firstModelListAt === null;
          const listedSince = this.#firstModelListAt ?? Date.now();
          this.#firstModelListAt = listedSince;
          const discovery = yield* Effect.result(
            asksForNewProcess(params)
              ? this.#discoverNewerModels(timeoutMs)
              : this.#modelsFromNewerProcess
                ? Effect.succeed(this.#models)
                : this.#discoverModels(
                    timeoutMs,
                    !firstRead && this.#agentIsSince(this.#flavor.unlistedModelReloadsListSince),
                  ),
          );
          const missing =
            Result.isSuccess(discovery) &&
            discovery.success.length === 0 &&
            this.#flavor.keepModelsOnRefreshFailure &&
            !this.options.allowNoModels;
          if (Result.isSuccess(discovery) && !missing) {
            this.#models = discovery.success;
            if (Date.now() - listedSince >= PARTIAL_LIST_RECHECK_MS) this.#modelListSettled = true;
          } else {
            const error = Result.isFailure(discovery)
              ? discovery.failure.cause
              : new Error(sourceText("error.provider.acpNoModels"));
            if (!this.#keepsModelsAfterFailedRefresh(firstRead) || isAuthenticationError(error))
              return yield* providerFailure(error);
            logger.warn("An ACP agent kept its last model list after a failed refresh.", {
              provider: this.provider,
              models: this.#models.length,
              reason: this.#redact(failureText(error)),
            });
          }
        }
        return yield* providerSync(() =>
          decoder({
            ...(this.#steerExtension || this.#steersByPrompt ? { steersTurns: true } : {}),
            ...(this.#hearsAudio(null) ? { hearsAudio: true } : {}),
            data: this.#models.map((model) => ({
              model: this.#listedModelId(model.id),
              ...(this.#hearsAudio(model.id) ? { hearsAudio: true } : {}),
              displayName: model.name,
              ...(model.retired ? { retired: true } : {}),
              description: model.description,
              defaultReasoningEffort: model.defaultReasoningEffort,
              supportedReasoningEfforts: model.supportedReasoningEfforts.map((reasoningEffort) => ({
                reasoningEffort,
              })),
              ...(model.reasoningEffortConfigurable ? {} : { reasoningEffortConfigurable: false }),
              ...(model.reasoningEffortsPending ? { reasoningEffortsPending: true } : {}),
            })),
          }),
        );
      case "plugin/list":
        return yield* providerSync(() => decoder({ marketplaces: [] }));
      case "thread/start":
      case "thread/resume": {
        const resumedId = method === "thread/resume" ? getString(params, "threadId") : null;
        const response = yield* (
          resumedId
            ? this.#threads.keepOpen(resumedId, () => this.#startThread(params, true))
            : this.#startThread(params, method === "thread/resume")
        ).pipe(Effect.mapError(this.#sessionSetupFailure));
        const resumed = resumedId === response.thread.id;
        this.#turnContext.set(response.thread.id, params, resumed);
        return yield* providerSync(() => decoder(response));
      }
      case "thread/read": {
        const threadId = yield* providerSync(() => requiredString(params, "threadId"));
        const includeTurns = isRecord(params) && params.includeTurns === true;
        if (includeTurns) {
          const turns = yield* collectHistoryTurns(this.readHistory.bind(this), threadId, getString(params, "cwd"));
          return yield* providerSync(() => decoder({ thread: { id: threadId, turns } }));
        }
        yield* this.#readableThreadEffect(threadId, params);
        return yield* providerSync(() => decoder({ thread: { id: threadId, turns: [] } }));
      }
      case "turn/start": {
        const response = yield* this.#startTurnEffect(params);
        return yield* providerSync(() => decoder(response));
      }
      case "turn/steer": {
        const steer = this.#steerExtension;
        const byPrompt = this.#steersByPrompt;
        if (!steer && !byPrompt) return yield* providerFailure(new Error(sourceText("error.backend.steerUnsupported")));
        const threadId = yield* providerSync(() => requiredString(params, "threadId"));
        const thread = this.#threads.get(threadId);
        const blocks = yield* promptBlocksEffect(params, this.#promptMedia(thread?.currentModelId));
        const turn = thread?.activeTurn;
        if (!thread || !turn) return yield* providerFailure(new Error(sourceText("error.backend.steerTurnChanged")));
        const turnChanged = () =>
          thread.activeTurn !== turn ||
          turn.id !== getString(params, "expectedTurnId") ||
          turn.stopped ||
          turn.completing ||
          turn.stallCancel !== null ||
          turn.stoppedAtUsageLimit ||
          turn.userAnswered !== null ||
          (thread.mcpStartup !== null && !turn.unprompted) ||
          (!steer && (turn.unprompted || turn.waitingOnUser > 0));
        if (turnChanged()) return yield* providerFailure(new Error(sourceText("error.backend.steerTurnChanged")));
        if (!steer && !turn.answered)
          yield* Effect.raceFirst(
            Deferred.await(turn.answer),
            Effect.sleep(Math.min(this.options.firstUpdateMs ?? ACP_FIRST_UPDATE_MS, ACP_STEER_FIRST_UPDATE_WAIT_MS)),
          );
        if (turnChanged() || (!steer && !turn.answered))
          return yield* providerFailure(new Error(sourceText("error.backend.steerTurnChanged")));
        turn.quietNoUpdate = false;
        turn.channelResultPosted = false;
        turn.allowEmptyTaskUpdate = false;
        if (steer) yield* this.#steerSession(steer, thread, turn, getString(params, "clientUserMessageId"), blocks);
        else
          yield* turn.steerLock.withPermit(
            this.#trackedSteerByPrompt(
              thread,
              turn,
              blocks,
              isRecord(params) && params.steerDuringCommand === true,
              getString(params, "clientUserMessageId"),
            ),
          );
        if (isRecord(params) && Array.isArray(params.input)) this.#turnContext.noteSteer(threadId, params.input);
        turn.lastActivityAt = Date.now();
        turn.modelRetries = 0;
        return yield* providerSync(() => decoder({ turnId: turn.id }));
      }
      case "turn/interrupt": {
        const threadId = yield* providerSync(() => requiredString(params, "threadId"));
        const requestedTurnId = getString(params, "turnId");
        const notRunning = requestedTurnId === null ? {} : { turnActive: false };
        if (this.#threads.isReleased(threadId)) return yield* providerSync(() => decoder(notRunning));
        const thread = yield* providerSync(() => this.#requireThread(threadId));
        const turn = thread.activeTurn;
        if (!turn || (requestedTurnId !== null && requestedTurnId !== turn.id))
          return yield* providerSync(() => decoder(notRunning));
        const onlyBackgroundWork =
          turn.unprompted && !turn.stopped && (yield* this.#onlyBackgroundWorkRuns(thread, turn));
        if (thread.activeTurn !== turn) return yield* providerSync(() => decoder(notRunning));
        turn.stopped = true;
        turn.stop.abort();
        endAnswerWait(turn);
        releaseUserWait(turn);
        const cancel = providerCall(async () => {
          const connection = this.#sessionConnection(thread);
          if (!connection.signal.aborted) await connection.cancel({ sessionId: thread.id });
        });
        if (turn.unprompted) {
          turn.abandoned = true;
          yield* cancel.pipe(Effect.ignore);
          if (!onlyBackgroundWork && this.#sendsBackgroundTurns("tasks")) yield* this.#endBackgroundRun(thread);
          yield* this.#completeTurn(thread, turn, "interrupted", null);
          if (onlyBackgroundWork) thread.backgroundSkipUntil = 0;
        } else if (this.#flavor.cancelLocallyThenResume) {
          yield* cancel.pipe(Effect.ensuring(this.#abandonTurn(thread, turn, "interrupted", null)));
        } else {
          yield* Effect.forkIn(
            Effect.sleep(ACP_STOP_GRACE_MS).pipe(Effect.andThen(this.#abandonTurn(thread, turn, "interrupted", null))),
            this.#scope,
          );
          yield* cancel;
        }
        return yield* providerSync(() => decoder({}));
      }
      case "thread/compact/start": {
        if (this.#flavor.contextCompaction !== "events") return yield* providerSync(() => decoder({}));
        const threadId = yield* providerSync(() => requiredString(params, "threadId"));
        yield* this.#startTurnEffect({
          threadId,
          input: [{ type: "text", text: COMPACT_COMMAND }],
          answerOptional: true,
        });
        const turn = this.#threads.get(threadId)?.activeTurn;
        if (turn) turn.compactionRequested = true;
        return yield* providerSync(() => decoder({}));
      }
      default:
        return yield* providerFailure(new Error(`ACP adapter does not implement ${method}.`));
    }
  });

  notify(): void {}

  respond(id: RequestId, result: unknown): void {
    this.#serverRequests.resolve(id, result);
  }

  respondError(id: RequestId, error: RpcError): void {
    this.#serverRequests.reject(id, error);
  }

  readonly #ensureInitializedEffect: (timeoutMs?: number) => Effect.Effect<void, ProviderClientOperationError> =
    Effect.fn("AcpAgentClient.ensureInitialized")(function* (
      this: AcpAgentClient,
      timeoutMs?: number,
    ): Effect.fn.Return<void, ProviderClientOperationError> {
      if (this.#initialized) return yield* Deferred.await(this.#initialized);
      const initialized = Deferred.makeUnsafe<void, ProviderClientOperationError>();
      this.#initialized = initialized;
      const exit = yield* Effect.exit(this.#initialize(timeoutMs ?? this.#requestTimeoutMs));
      yield* Deferred.done(initialized, exit);
      return yield* exit;
    }, Effect.uninterruptible);

  readonly #readProviderAccountEffect = Effect.fn("AcpAgentClient.readProviderAccount")(function* (
    this: AcpAgentClient,
    timeoutMs?: number,
  ): Effect.fn.Return<AcpProviderAccount, ProviderClientOperationError> {
    const readAccount = this.options.readAccount;
    if (!readAccount) return { email: null, planType: null };
    try {
      const account = providerResult(
        yield* Effect.result(
          readAccount(this.#requireConnection()).pipe(
            Effect.timeoutOrElse({
              duration: timeoutMs ?? this.#requestTimeoutMs,
              orElse: () =>
                Effect.fail(providerFailure(new TimeoutError(`${this.#label} request timed out: account/read`))),
            }),
          ),
        ),
      );
      return { email: account.email ?? null, planType: account.planType ?? null };
    } catch {
      return { email: null, planType: null };
    }
  });

  #keepsModelsAfterFailedRefresh(firstRead: boolean): boolean {
    if (!this.#flavor.keepModelsOnRefreshFailure || this.#models.length === 0) return false;
    return !this.#flavor.partialModelsAtStart || firstRead || this.#modelListSettled;
  }

  readonly #discoverModels = Effect.fn("AcpAgentClient.discoverModels")(function* (
    this: AcpAgentClient,
    timeoutMs?: number,
    reload = false,
    newProcess?: ClientSideConnection,
  ): Effect.fn.Return<AcpModel[], ProviderClientOperationError> {
    const [listed, additional, retired] = yield* Effect.all(
      [
        this.#configuration.discoverModels(timeoutMs, reload, newProcess),
        this.options.additionalModels?.() ?? Effect.succeed([]),
        this.options.retiredModels?.() ?? Effect.succeed(() => false),
      ],
      { concurrency: "unbounded" },
    );
    if (listed.length === 0) return listed;
    const modelName = this.options.modelName;
    const named = modelName ? listed.map((model) => ({ ...model, name: modelName(model.id, model.name) })) : listed;
    const ids = new Set(named.map((model) => model.id));
    const offered = new Set(additional.map((model) => model.id));
    return [
      ...named.map((model) =>
        retired(model.id) && !offered.has(model.id) ? { ...model, retired: true as const } : model,
      ),
      ...additional.filter((model) => !ids.has(model.id)),
    ];
  });

  readonly #discoverNewerModels = Effect.fn("AcpAgentClient.discoverNewerModels")(function* (
    this: AcpAgentClient,
    timeoutMs?: number,
  ): Effect.fn.Return<AcpModel[], ProviderClientOperationError> {
    const listed = yield* Effect.acquireUseRelease(
      this.#startSessionProcess(null, () => null),
      (transport) => this.#discoverModels(timeoutMs, false, transport.requireConnection()),
      (transport) => {
        this.#openingSessionProcesses.delete(transport);
        return transport.stop(Effect.void).pipe(Effect.ignore);
      },
    );
    if (listed.length === 0) return listed;
    this.#modelsFromNewerProcess = true;
    return withKnownModels(listed, this.#models);
  });

  readonly #initialize = Effect.fn("AcpAgentClient.initialize")(function* (
    this: AcpAgentClient,
    timeoutMs: number,
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    const connection = yield* providerSync(() => this.#requireConnection());
    const startTimeout = this.#startTimeout(timeoutMs);
    this.#startTimeoutMs = timeoutMs;
    this.#initialization = yield* this.#initializeConnection(connection).pipe(startTimeout);
    const initialization = this.#initialization;
    if (this.#flavor.mcpToolCheck) {
      const { agentInfo } = initialization;
      const kind = agentInfo && isPythonKimiCli(agentInfo) ? "kimi-cli" : this.#flavor.mcpToolCheck;
      this.#mcpToolCheck = new McpToolCheck(kind, this.#scope, !!this.options.confine);
    }
    try {
      providerResult(
        yield* Effect.result(
          (this.options.authenticate?.(connection, initialization) ?? Effect.void).pipe(startTimeout),
        ),
      );
      let discovered = yield* Effect.result(this.#discoverModels(timeoutMs));
      if (Result.isFailure(discovered) && this.#signInUnusable(discovered.failure.cause))
        discovered = yield* Effect.result(this.#discoverModels(timeoutMs));
      const noModelsAfterRetry = this.#flavor.noModelsAfterRetry;
      if (noModelsAfterRetry && Result.isSuccess(discovered) && discovered.success.length === 0)
        discovered = yield* Effect.result(this.#discoverModels(timeoutMs));
      this.#models = providerResult(discovered);
      this.#firstModelListAt = null;
      this.#modelListSettled = false;
      this.#modelsFromNewerProcess = false;
      if (this.#models.length === 0 && this.options.noModelsWhenSignedOut) {
        this.#signedIn = false;
        return;
      }
      if (this.#models.length === 0 && !this.options.allowNoModels) {
        const reason =
          noModelsAfterRetry?.(this.options.argv, this.#transport) ?? sourceText("error.provider.acpNoModels");
        if (this.#flavor.unreachableWithoutModels?.(reason)) throw new ProviderUnreachableError({ message: reason });
        if (!this.#flavor.accountWithoutModels?.(reason)) throw new Error(reason);
        this.#withoutModelsReason = reason;
        this.#signedIn = false;
        return;
      }
      if (yield* this.options.savedSignInCheck?.refusedAtStart() ?? Effect.succeed(false)) {
        this.#models = [];
        this.#signedIn = false;
        return;
      }
      this.#signedIn = true;
    } catch (error) {
      if (isAuthenticationError(error)) {
        const keyRefused = this.options.savedKeyRefusedMessage?.();
        if (keyRefused) return yield* providerFailure(new ProviderSignInError({ message: keyRefused }));
        const blocked = this.options.authBlockedMessage?.();
        if (blocked) return yield* providerFailure(new Error(blocked));
        logger.warn("An ACP agent reported no sign-in.", {
          provider: this.provider,
          message: this.#redact(failureText(error)),
        });
        this.#signedIn = false;
        if (this.options.recheckSignIn) yield* Effect.forkIn(this.#recheckSignIn(timeoutMs), this.#scope);
        return;
      }
      const setupRequired = error instanceof RequestError ? (this.#flavor.setupRequired?.(error) ?? null) : null;
      if (setupRequired) {
        logger.warn("An ACP agent needs a change in its own setup.", {
          provider: this.provider,
          message: this.#redact(failureText(error)),
        });
        return yield* providerFailure(new Error(setupRequired, { cause: error }));
      }
      const unusable = this.#signInUnusable(error);
      if (unusable) {
        logger.warn("An ACP agent could not use its sign-in.", {
          provider: this.provider,
          message: this.#redact(failureText(error)),
        });
        return yield* providerFailure(new ProviderSignInError({ message: unusable }));
      }
      const unreachable = error instanceof RequestError ? this.#flavor.startUnreachable?.(error) : null;
      if (unreachable) {
        logger.warn("An ACP agent could not reach its service.", {
          provider: this.provider,
          message: this.#redact(failureText(error)),
        });
        return yield* providerFailure(new Error(unreachable, { cause: error }));
      }
      return yield* providerFailure(this.#withFailureDetail(error));
    }
  });

  readonly #recheckSignIn = Effect.fn("AcpAgentClient.recheckSignIn")(function* (
    this: AcpAgentClient,
    timeoutMs: number,
  ) {
    let delayMs = SIGN_IN_RECHECK_FIRST_MS;
    while (this.running && !this.#signedIn) {
      yield* Effect.sleep(delayMs);
      delayMs = Math.min(delayMs * 2, SIGN_IN_RECHECK_LONGEST_MS);
      if (!this.running || this.#signedIn) return;
      const discovered = yield* Effect.result(this.#discoverModels(timeoutMs));
      if (Result.isFailure(discovered)) continue;
      this.#models = discovered.success;
      this.#signedIn = true;
      logger.info("An ACP agent was signed in after its start.", {
        provider: this.provider,
        models: this.#models.length,
      });
      this.emit("notification", { method: ACP_SIGNED_IN_AFTER_START, params: {} });
    }
  });

  #signInUnusable(error: unknown): string | null {
    return error instanceof RequestError ? (this.#flavor.signInUnusable?.(error) ?? null) : null;
  }

  #startTimeout(timeoutMs: number) {
    return Effect.timeoutOrElse({
      duration: timeoutMs,
      orElse: () =>
        Effect.fail(
          providerFailure(
            new TimeoutError(
              sourceText("error.provider.acpStartTimedOut", {
                provider: this.#label,
                seconds: String(Math.round(timeoutMs / 1_000)),
              }),
            ),
          ),
        ),
    });
  }

  #initializeConnection(
    connection: ClientSideConnection,
  ): Effect.Effect<InitializeResponse, ProviderClientOperationError> {
    const capabilities = this.options.promptSuggestions?.()
      ? {
          ...OPENBOT_ACP_CLIENT_CAPABILITIES,
          session: { ...OPENBOT_ACP_CLIENT_CAPABILITIES.session, promptSuggestions: {} },
        }
      : OPENBOT_ACP_CLIENT_CAPABILITIES;
    return providerCall(() =>
      connection.initialize({
        protocolVersion: 1,
        clientCapabilities: this.#flavor.childSessionUpdates
          ? { ...capabilities, _meta: { [OPENCODE_CHILD_SESSION_UPDATES]: true } }
          : this.#flavor.clientMeta
            ? { ...capabilities, _meta: this.#flavor.clientMeta }
            : capabilities,
        clientInfo: OPENBOT_ACP_CLIENT_INFO,
      }),
    );
  }

  readonly #startSessionProcess = Effect.fn("AcpAgentClient.startSessionProcess")(function* (
    this: AcpAgentClient,
    chatFolder: string | null,
    owner: () => AcpThread | null,
  ): Effect.fn.Return<AcpConnection, ProviderClientOperationError> {
    const transport: AcpConnection = this.#newTransport(chatFolder, () => {
      const thread = owner();
      if (thread?.transport !== transport) return;
      const turn = thread.activeTurn;
      if (turn) turn.answerCut = this.#cutAnswer(thread, turn);
      thread.needsResume = true;
      thread.workHold?.commands.clear();
      thread.ownWork.clear();
    });
    this.#openingSessionProcesses.add(transport);
    const startTimeout = this.#startTimeout(
      Math.max(this.#startTimeoutMs ?? this.#requestTimeoutMs, ACP_SESSION_PROCESS_START_TIMEOUT_MS),
    );
    yield* Effect.gen({ self: this }, function* () {
      yield* providerSync(() => {
        if (!this.running) throw this.#notRunning();
        transport.start();
      });
      const connection = yield* providerSync(() => transport.requireConnection());
      const initialization = yield* this.#initializeConnection(connection).pipe(startTimeout);
      yield* (this.options.authenticate?.(connection, initialization) ?? Effect.void).pipe(startTimeout);
    }).pipe(
      Effect.catch((failure) =>
        this.#explainSessionEnd(transport, failure.cause, owner()?.activeTurn ? "request" : "beforePrompt").pipe(
          Effect.flatMap(Effect.fail),
        ),
      ),
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit)) return Effect.void;
        this.#openingSessionProcesses.delete(transport);
        return transport.stop(Effect.void).pipe(Effect.ignore);
      }),
    );
    return transport;
  });

  #stoppedBeforeStart(): ProviderStoppedError {
    return new ProviderStoppedError(
      this.#label,
      sourceText("error.provider.stoppedBeforeStart", { provider: this.#label }),
    );
  }

  #sessionModelsNotLoaded(transport: AcpConnection): SessionModelsNotLoadedError {
    const reason = this.#flavor.noModelsAfterRetry?.(this.options.argv, transport);
    if (reason && this.#flavor.accountRefused?.(reason)) return new SessionModelsNotLoadedError(reason, true);
    return new SessionModelsNotLoadedError(
      sourceText("error.provider.acpModelsNotLoaded", { provider: this.#label }),
      false,
    );
  }

  #sessionSignInRefusal(transport: AcpConnection): "ended" | "unreachable" | null {
    if (transport.pid === null) return null;
    return this.#flavor.sessionSignInRefusal?.(this.options.argv, transport.pid, transport.startedAt) ?? null;
  }

  readonly #mainConnectionSignedIn = Effect.fn("AcpAgentClient.mainConnectionSignedIn")(function* (
    this: AcpAgentClient,
  ): Effect.fn.Return<boolean> {
    const pending = this.#mainSignInCheck;
    if (pending) return yield* Deferred.await(pending);
    const check = Deferred.makeUnsafe<boolean>();
    this.#mainSignInCheck = check;
    return yield* Effect.result(this.#discoverModels()).pipe(
      Effect.map((discovered) => Result.isSuccess(discovered) || !isAuthenticationError(discovered.failure.cause)),
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          if (this.#mainSignInCheck === check) this.#mainSignInCheck = null;
          return Deferred.succeed(check, Exit.isSuccess(exit) ? exit.value : true);
        }),
      ),
    );
  });

  #explainSessionEnd(
    transport: AcpConnection,
    error: unknown,
    context: AcpFailureContext,
  ): Effect.Effect<ProviderClientOperationError> {
    return transport.explainEnd(error, transport.ended, context).pipe(
      Effect.catch(() => Effect.succeed(error)),
      Effect.map(providerFailure),
    );
  }

  #mayListModelAgain(thread: AcpThread, params: unknown, cause: unknown): boolean {
    const model = this.#requestedModel(params);
    return (
      model !== null &&
      cause instanceof ProviderModelNotOfferedError &&
      !this.#flavor.modelNotOffered &&
      (this.#supportsSessionResume || this.#loadsSessions) &&
      (this.#flavor.listFixedAtStart === true || this.#listsModel(model)) &&
      !sessionListsModel(thread.configOptions, model) &&
      !this.backgroundWorkThreads().includes(thread.id)
    );
  }

  #listsModel(model: string | null): boolean {
    return this.#models.some((listed) => listed.id === model);
  }

  readonly #reopenWithModel = Effect.fn("AcpAgentClient.reopenWithModel")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    model: string | null,
  ): Effect.fn.Return<AcpThread | null> {
    if (!this.#listsModel(model)) {
      const newer = yield* Effect.result(this.#discoverNewerModels());
      if (Result.isSuccess(newer) && newer.success.length > 0) this.#models = newer.success;
      if (!this.#listsModel(model)) return null;
    }
    return yield* this.#reopenForModels(thread);
  });

  readonly #reopenForModels = Effect.fn("AcpAgentClient.reopenForModels")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
  ): Effect.fn.Return<AcpThread | null> {
    thread.needsResume = true;
    const reopened = yield* Effect.result(this.#reopenThread(thread));
    if (Result.isSuccess(reopened)) return this.#threads.get(thread.id) ?? null;
    logger.warn("OpenBot could not open a session again to read its models.", {
      provider: this.provider,
      reason: this.#redact(failureText(reopened.failure.cause)),
    });
    return null;
  });

  #reopenThread(thread: AcpThread): Effect.Effect<{ thread: { id: string } }, ProviderClientOperationError> {
    return this.#startThread(
      {
        threadId: thread.id,
        cwd: thread.cwd,
        developerInstructions: thread.developerInstructions,
        dynamicTools: thread.dynamicTools,
        runtimeWorkspaceRoots: thread.workspaceRoots,
        computerUse: thread.computerUse,
        withoutMcpServers: thread.withoutMcpServers,
        withoutPeerMcpServers: thread.withoutPeerMcpServers,
        openbotAgentId: thread.agentId ?? undefined,
        openbotThreadId: thread.chatThreadId ?? undefined,
        toolWaitThreadId: thread.toolWaitThreadId ?? undefined,
        model: thread.currentModelId,
      },
      true,
    );
  }

  #sessionConnection(thread: AcpThread): ClientSideConnection {
    return thread.transport ? thread.transport.requireConnection() : this.#requireConnection();
  }

  readonly #readableThreadEffect = Effect.fn("AcpAgentClient.readableThread")(function* (
    this: AcpAgentClient,
    id: string,
    params: unknown,
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    if (this.#threads.get(id)) return;
    if (!isRecord(params) || !getString(params, "cwd")) return;
    const resuming = this.#startingThreads.has(id);
    try {
      providerResult(yield* Effect.result(this.#ensureInitializedEffect()));
      if (!this.#loadsSessions) return;
      providerResult(
        yield* Effect.result(
          this.#startThread(
            {
              ...params,
              readsHistory: true,
              dynamicTools: visibleDynamicTools(this.provider, undefined, this.#flavor.openCodeExecute === true),
            },
            true,
          ),
        ),
      );
    } catch (error) {
      if (!(error instanceof MissingAcpSessionError)) {
        this.emit("diagnostic", this.#redact(`ACP session load for a read failed: ${String(error)}`));
      }
      return;
    }
    const thread = this.#threads.get(id);
    if (thread && !resuming && thread.idleSince === 0 && !thread.activeTurn) yield* this.#threads.markIdle(thread);
  });

  get #loadsSessions(): boolean {
    return this.#initialization?.agentCapabilities?.loadSession === true;
  }

  get #closesSessions(): boolean {
    return Boolean(this.#initialization?.agentCapabilities?.sessionCapabilities?.close);
  }

  get #deletesSessions(): boolean {
    return this.#initialization?.agentCapabilities?.sessionCapabilities?.delete != null;
  }

  get #forcedClose(): { _meta?: { "cognition.ai/force": true } } {
    const meta = this.#initialization?.agentCapabilities?.sessionCapabilities?.close?._meta;
    return meta?.["cognition.ai/force"] === true ? { _meta: { "cognition.ai/force": true } } : {};
  }

  #promptMedia(modelId: string | null | undefined): PromptMedia {
    return {
      acceptsAudio: this.#hearsAudio(modelId),
      acceptsImages: this.imageInput(),
      fitImage: this.options.fitImage,
      base64Bytes: this.#flavor.promptMediaBase64Bytes ?? ACP_PROMPT_MEDIA_BASE64_BYTES,
      refusesDamagedPictures: this.#flavor.refusesDamagedPictures === true,
    };
  }

  #hearsAudio(modelId: string | null | undefined): boolean {
    if (this.#initialization?.agentCapabilities?.promptCapabilities?.audio !== true) return false;
    const modelHearsAudio = this.#flavor.modelHearsAudio;
    return !modelHearsAudio || (typeof modelId === "string" && modelHearsAudio(modelId));
  }

  get #steerExtension(): AcpProviderOptions["steer"] {
    const { steer, steers } = this.options;
    if (!steers) return steer;
    return this.#initialization && steers(this.#initialization) ? steer : undefined;
  }

  get #steersByPrompt(): boolean {
    const capability = this.#flavor.steerByPromptCapability;
    const meta = this.#initialization?.agentCapabilities?._meta;
    if (capability !== undefined && isRecord(meta) && meta[capability] === true) return true;
    return this.#agentIsSince(this.#flavor.steerByPromptSince);
  }

  #refusesSessionMcp(servers: readonly unknown[], failure: ProviderClientOperationError): boolean {
    const http = this.#initialization?.agentCapabilities?.mcpCapabilities?.http;
    return (
      this.#flavor.opensWithoutRefusedMcp === true &&
      servers.length > 0 &&
      failure.cause instanceof RequestError &&
      failure.cause.code !== -32000 &&
      SESSION_MCP_REFUSAL.test(failureText(failure.cause)) &&
      (http === false || (http !== true && refusesMcpTransport(failure)))
    );
  }

  #mcpForwarder(): Effect.Effect<McpForwarder | null> {
    return this.options.mcpForwarder?.() ?? Effect.succeed(null);
  }

  #plainRefusal(failure: ProviderClientOperationError, agentId: string | null): ProviderClientOperationError {
    const { cause } = failure;
    if (!this.#flavor.retriesRefusedRequestsTyped || !(cause instanceof RequestError) || cause.code !== -32602)
      return plainChatRefusal(failure, this.provider, this.#label);
    logger.warn("A custom ACP agent refused a new session.", {
      provider: this.provider,
      reason: redactMcpValues(
        this.#redact(failureText(cause)),
        mcpSecretValues(this.options.mcpServers?.(agentId) ?? []),
      ),
    });
    return providerFailure(
      new Error(sourceText("error.provider.customAgentRequestRefused", { agent: this.#label }), { cause }),
    );
  }

  #openedWithoutMcp(thread: AcpThread): boolean {
    return thread.restore.mcpServers.length === 0 && thread.mcp.servers.length > 0;
  }

  #firstToolsUnreached(thread: AcpThread): boolean {
    const shown = `${thread.agentId ?? thread.cwd}\u0000${this.#label}`;
    if (toolsUnreachedShown.has(shown)) return false;
    toolsUnreachedShown.add(shown);
    return true;
  }

  #openBotToolsDropped(thread: AcpThread): boolean {
    const limit = this.#flavor.mcpConnectLimitMs;
    if (limit === undefined || !this.#supportsSessionResume || Date.now() - thread.mcpSentAt < limit) return false;
    if (thread.mcp.servers.length === 0 || thread.mcp.listedWithin(0, Number.POSITIVE_INFINITY)) return false;
    if (thread.mcp.dropped(thread.mcpSentAt, limit)) thread.mcpDropped = true;
    return thread.mcpDropped;
  }

  get #confirmsToolLists(): boolean {
    return this.#agentIsSince(this.#flavor.mcpListLimit?.confirmsSince);
  }

  #toolsListedSince(
    mcp: LocalMcpSession,
    sentAt: number,
    openedAt = Number.POSITIVE_INFINITY,
    server: string | null = OPENBOT_DYNAMIC_TOOLS.name,
  ): boolean {
    const limit = this.#flavor.mcpListLimit;
    if (!limit || mcp.servers.length === 0 || !this.#agentIsSince(limit.since)) return true;
    if (!this.#confirmsToolLists) return mcp.listedWithin(sentAt, Number.POSITIVE_INFINITY);
    const counts = openedAt - sentAt < limit.ms ? "sent" : "received";
    return mcp.listedWithin(sentAt, Number.isFinite(openedAt) ? limit.ms : openedAt, counts, server);
  }

  get #toolsNotLoadedText(): string {
    return sourceText("error.provider.acpToolsNotLoadedBeforeStart", { provider: this.#label });
  }

  #lacksConfirmedTools(thread: AcpThread): boolean {
    if (!this.#confirmsToolLists) return false;
    if (!thread.mcpListed) thread.mcpListed = this.#toolsListedSince(thread.mcp, thread.mcpListedFrom);
    return !thread.mcpListed;
  }

  #replaceSessionProcess(thread: AcpThread, transport: AcpConnection): void {
    thread.transport = transport;
    thread.mcpListed = false;
    thread.mcpListedFrom = this.#confirmsToolLists ? Number.POSITIVE_INFINITY : Date.now();
  }

  get #separatesFolderChats(): boolean {
    return this.#flavor.mcpServersPerDirectory === true && this.#sessionProcesses;
  }

  get #sessionProcesses(): boolean {
    return this.#flavor.sessionProcesses === true || this.#agentOlderThan(this.#flavor.sessionProcessesBefore);
  }

  #agentOlderThan(before: string | undefined): boolean {
    const version = this.#initialization?.agentInfo?.version;
    return before !== undefined && typeof version === "string" && olderVersion(version, before);
  }

  get #sharesSessionProcess(): boolean {
    return this.options.sharesSessionProcess === true && this.#closesSessions && this.#supportsSessionResume;
  }

  #chatProcess(thread: AcpThread): AcpChatProcess | null {
    if (!this.#sharesSessionProcess) return null;
    return { pid: (thread.transport ?? this.#transport).pid, shared: thread.transport === null };
  }

  #mcpServersNeedOwnProcess(cwd: string, usable: readonly UsableMcpServer[], given: readonly AcpMcpServer[]): boolean {
    return (
      this.#ownMcpServerNames(cwd).length > 0 ||
      given.some((server) => !("type" in server)) ||
      usable.some((server) => server.error === undefined && !this.#quickMcpServers.has(mcpServerFingerprint(server)))
    );
  }

  #noteMcpStart(usable: readonly UsableMcpServer[], durationMs: number): void {
    for (const server of usable) {
      if (server.error !== undefined) continue;
      const key = mcpServerFingerprint(server);
      if (durationMs < ACP_QUICK_MCP_START_MS) this.#quickMcpServers.add(key);
      else this.#quickMcpServers.delete(key);
    }
  }

  #needsOwnProcess(
    cwd: string,
    { withoutMcpServers, withoutPeerMcpServers }: SessionMcpScope,
    usable: readonly UsableMcpServer[],
    given: readonly AcpMcpServer[],
    startedByAgent: readonly AcpMcpServer[],
  ): boolean {
    if (this.#sharesSessionProcess) return this.#mcpServersNeedOwnProcess(cwd, usable, startedByAgent);
    return (
      this.#sessionProcesses ||
      ((withoutMcpServers || withoutPeerMcpServers) && this.#flavor.mcpServersPerDirectory === true) ||
      this.#handsOffComputerUse(usable, given)
    );
  }

  #handsOffComputerUse(usable: readonly UsableMcpServer[], given: readonly AcpMcpServer[]): boolean {
    if (!this.#flavor.computerUseSessionProcesses) return false;
    const names = new Set(given.map((server) => server.name));
    return usable.some(
      (server) =>
        server.config.id === COMPUTER_USE_MCP_SERVER_ID && server.error === undefined && names.has(server.config.name),
    );
  }

  get #supportsSessionResume(): boolean {
    if (this.#flavor.loadInsteadOfResume) return false;
    return this.#initialization?.agentCapabilities?.sessionCapabilities?.resume != null;
  }

  get #acceptsAdditionalDirectories(): boolean {
    if (this.#flavor.workspaceAsAdditionalDirectory === true) return true;
    const session = this.#initialization?.agentCapabilities?.sessionCapabilities;
    return session?.additionalDirectories != null;
  }

  #workspaceRootsChanged(thread: AcpThread, params: unknown): boolean {
    if (!this.#acceptsAdditionalDirectories || !isRecord(params) || !Array.isArray(params.runtimeWorkspaceRoots))
      return false;
    const roots = params.runtimeWorkspaceRoots.filter(isString);
    return roots.join("\n") !== thread.workspaceRoots.join("\n");
  }

  readonly #startThread = Effect.fn("AcpAgentClient.startThread")(function* (
    this: AcpAgentClient,
    params: unknown,
    resume: boolean,
  ): Effect.fn.Return<{ thread: { id: string } }, ProviderClientOperationError> {
    yield* this.#ensureInitializedEffect();
    if (!this.#signedIn)
      return yield* providerFailure(new Error(this.#withoutModelsReason ?? this.options.signInMessage));
    const requestedThreadId = getString(params, "threadId");
    if (!resume || !requestedThreadId) return yield* this.#openThreadWithModels(params, false);
    const held = this.#threads.get(requestedThreadId);
    const recovering = held && !held.activeTurn && held.needsResume;
    if (
      held &&
      !recovering &&
      !held.activeTurn &&
      (this.#mcpScopeChanged(held, params) ||
        this.#workspaceRootsChanged(held, params) ||
        this.#dynamicToolsChanged(held, params))
    ) {
      yield* this.#threads.close(held).pipe(toProviderClientOperationError);
    } else if (held && !recovering) {
      held.developerInstructions = getString(params, "developerInstructions") ?? held.developerInstructions;
      held.agentId ??= mcpAgentParam(params);
      held.chatThreadId ??= chatThreadParam(params);
      held.toolWaitThreadId ??= toolWaitThreadParam(params);
      yield* this.#configuration.applyConfig(
        held,
        this.#requestedModel(params),
        getString(params, "effort"),
        this.#models,
      );
      return { thread: { id: requestedThreadId } };
    }
    const starting = this.#startingThreads.get(requestedThreadId);
    if (starting) return yield* Deferred.await(starting);
    const completion = Deferred.makeUnsafe<{ thread: { id: string } }, ProviderClientOperationError>();
    this.#startingThreads.set(requestedThreadId, completion);
    this.#closedSessions.delete(requestedThreadId);
    if (recovering && held.transport) yield* held.transport.stop(Effect.void).pipe(Effect.ignore);
    else if (recovering && this.#sharesSessionProcess) yield* this.#closeSharedSession(requestedThreadId, true);
    else if (
      (recovering && this.#closesSessions && !this.#supportsSessionResume && held.backgroundUntil === 0) ||
      (!held && this.#loadsSessions && this.#forcedClose._meta && !this.#threads.isReleased(requestedThreadId))
    ) {
      this.#stopThreadSubagents(requestedThreadId);
      yield* providerCall(() =>
        this.#requireConnection().closeSession({ sessionId: requestedThreadId, ...this.#forcedClose }),
      ).pipe(this.#backgroundTimeout("session/close"), Effect.ignore);
    }
    const exit = yield* Effect.exit(
      this.#sessionCloseEnded(requestedThreadId).pipe(
        Effect.andThen(this.#openThreadWithModels(params, true)),
        Effect.catchIf(
          (failure) => recovering === true && this.#refusedAsActive(held, params, failure),
          (failure) => (held ? this.#reopenActiveSession(held, params) : Effect.fail(failure)),
        ),
      ),
    );
    if (recovering && Exit.isSuccess(exit) && this.#threads.get(requestedThreadId) !== held) {
      held.mcp.close();
      yield* held.relays;
    }
    yield* Deferred.done(completion, exit);
    if (this.#startingThreads.get(requestedThreadId) === completion) this.#startingThreads.delete(requestedThreadId);
    return yield* exit;
  }, Effect.uninterruptible);

  #mcpScopeChanged(held: AcpThread, params: unknown): boolean {
    return (
      held.computerUse !== computerUseParam(params) ||
      held.withoutMcpServers !== withoutMcpServersParam(params) ||
      held.withoutPeerMcpServers !== withoutPeerMcpServersParam(params)
    );
  }

  #resolvedDynamicTools(params: unknown): DynamicToolNamespace[] {
    const listed = getArray(params, "dynamicTools").filter(isDynamicToolNamespace);
    const given = isRecord(params) && params.channelTools === true ? withChannelTools(listed) : listed;
    return this.#flavor.catalogAsMcpTools
      ? withCatalogTools(given, this.provider)
      : this.#flavor.toolCallRunsHiddenMcpTools
        ? withCompactDiscoveryTools(given)
        : given;
  }

  #dynamicToolsChanged(held: AcpThread, params: unknown): boolean {
    if (!isRecord(params) || !Array.isArray(params.dynamicTools)) return false;
    const next = dynamicToolsKey({ dynamicTools: this.#resolvedDynamicTools(params) });
    return next !== null && next !== dynamicToolsKey({ dynamicTools: held.dynamicTools });
  }

  #refusedAsActive(held: AcpThread | undefined, params: unknown, failure: ProviderClientOperationError): boolean {
    return (
      held !== undefined &&
      held.transport === null &&
      held.abandonedTurn &&
      !this.#mcpScopeChanged(held, params) &&
      !this.#workspaceRootsChanged(held, params) &&
      !this.#dynamicToolsChanged(held, params) &&
      this.#flavor.sessionStillActive?.(failure.cause) === true
    );
  }

  readonly #reopenActiveSession = Effect.fn("AcpAgentClient.reopenActiveSession")(function* (
    this: AcpAgentClient,
    held: AcpThread,
    params: unknown,
  ): Effect.fn.Return<{ thread: { id: string } }, ProviderClientOperationError> {
    if (held.backgroundUntil !== 0) return yield* this.#keepActiveSession(held, params);
    this.#stopThreadSubagents(held.id);
    const connection = yield* providerSync(() => this.#requireConnection());
    yield* providerCall(() => connection.cancel({ sessionId: held.id })).pipe(Effect.ignore);
    yield* providerCall(() => connection.closeSession({ sessionId: held.id, ...this.#forcedClose })).pipe(
      this.#backgroundTimeout("session/close"),
      Effect.ignore,
    );
    return yield* this.#openThreadWithModels(params, true).pipe(
      Effect.catchIf(
        (failure) => this.#refusedAsActive(held, params, failure),
        () => this.#keepActiveSession(held, params),
      ),
    );
  });

  readonly #keepActiveSession = Effect.fn("AcpAgentClient.keepActiveSession")(function* (
    this: AcpAgentClient,
    held: AcpThread,
    params: unknown,
  ): Effect.fn.Return<{ thread: { id: string } }, ProviderClientOperationError> {
    if (held.openPrompts > 0) return yield* providerFailure(new ProviderSessionBusyError(this.#label));
    held.developerInstructions = getString(params, "developerInstructions") ?? held.developerInstructions;
    held.agentId ??= mcpAgentParam(params);
    held.chatThreadId ??= chatThreadParam(params);
    held.toolWaitThreadId ??= toolWaitThreadParam(params);
    yield* this.#configuration.applyConfig(
      held,
      this.#requestedModel(params),
      getString(params, "effort"),
      this.#models,
    );
    held.needsResume = false;
    held.abandonedTurn = false;
    this.#stoppedBusySessions.delete(held.id);
    logger.warn("An ACP agent still holds a session after a stopped turn. OpenBot keeps using it.", {
      provider: this.provider,
    });
    return { thread: { id: held.id } };
  });

  #openThreadUntilModels(
    params: unknown,
    resume: boolean,
    retryDelaysMs: readonly number[] = SESSION_MODELS_RETRY_DELAYS_MS,
  ): Effect.Effect<{ thread: { id: string } }, ProviderClientOperationError> {
    const [delayMs, ...laterDelaysMs] = retryDelaysMs;
    const opened = this.#openThread(params, resume, "all", retryDelaysMs !== SESSION_MODELS_RETRY_DELAYS_MS);
    if (delayMs === undefined) return opened;
    return opened.pipe(
      Effect.catchIf(
        (failure) => failure.cause instanceof SessionModelsNotLoadedError && !failure.cause.accountRefused,
        () => {
          logger.warn("An agent session opened without its model list. The session opens again.", {
            provider: this.provider,
            delayMs,
            retriesLeft: laterDelaysMs.length,
          });
          return Effect.sleep(delayMs).pipe(
            Effect.forkIn(this.#scope),
            Effect.flatMap(Fiber.await),
            Effect.andThen(
              Effect.suspend(() =>
                this.running
                  ? this.#openThreadUntilModels(params, resume, laterDelaysMs)
                  : providerFailure(this.#notRunning()),
              ),
            ),
          );
        },
      ),
    );
  }

  #openThreadWithModels(
    params: unknown,
    resume: boolean,
  ): Effect.Effect<{ thread: { id: string } }, ProviderClientOperationError> {
    const waitKey = toolWaitKey(mcpAgentParam(params), toolWaitThreadParam(params));
    const ended = this.#toolWaitEnds.get(waitKey) ?? Deferred.makeUnsafe<void>();
    return this.#openThreadUntilModels(params, resume).pipe(
      Effect.catchIf(
        (failure) => failure.cause instanceof SessionToolsNotListedError,
        () => {
          const waits = this.#confirmsToolLists && this.#openingAgainListsTools && !readsHistory(params);
          return this.#openThreadUntilTools(params, resume, ended, waits ? SESSION_TOOLS_RETRY_DELAYS_MS : [0]);
        },
      ),
    );
  }

  endToolWaitWith(agentId: string, threadId: string | null, ended: Deferred.Deferred<void>): () => void {
    const key = toolWaitKey(agentId, threadId);
    this.#toolWaitEnds.set(key, ended);
    return () => {
      if (this.#toolWaitEnds.get(key) === ended) this.#toolWaitEnds.delete(key);
    };
  }

  #openThreadUntilTools(
    params: unknown,
    resume: boolean,
    ended: Deferred.Deferred<void>,
    [delayMs = 0, ...laterDelaysMs]: readonly number[],
  ): Effect.Effect<{ thread: { id: string } }, ProviderClientOperationError> {
    logger.warn("An agent session opened without OpenBot's tools. The session opens again.", {
      provider: this.provider,
      delayMs,
      retriesLeft: laterDelaysMs.length,
    });
    return Effect.interruptible(Deferred.await(ended)).pipe(
      Effect.timeoutOption(delayMs),
      Effect.forkIn(this.#scope),
      Effect.flatMap(Fiber.await),
      Effect.andThen(
        Effect.suspend(() => {
          if (!this.running) return providerFailure(this.#notRunning());
          if (Deferred.isDoneUnsafe(ended))
            return providerFailure(new ProviderToolsNotLoadedError(this.#toolsNotLoadedText));
          return this.#openThread(params, resume, laterDelaysMs.length > 0 ? "main" : "none", true);
        }),
      ),
      Effect.catchIf(
        (failure) => failure.cause instanceof SessionToolsNotListedError,
        () => this.#openThreadUntilTools(params, resume, ended, laterDelaysMs),
      ),
    );
  }

  readonly #openThread = Effect.fn("AcpAgentClient.openThread")(function* (
    this: AcpAgentClient,
    params: unknown,
    resume: boolean,
    requiredTools: "all" | "main" | "none" = "all",
    ownProcess = false,
  ): Effect.fn.Return<{ thread: { id: string } }, ProviderClientOperationError> {
    const requestedThreadId = getString(params, "threadId");
    if (resume && requestedThreadId && !this.#supportsSessionResume && !this.#loadsSessions) {
      return yield* providerFailure(new Error(`Unknown ACP session: ${requestedThreadId}`));
    }
    const cwd = yield* providerSync(() => requiredString(params, "cwd"));
    const dynamicTools = this.#resolvedDynamicTools(params);
    const mcpScope = sessionMcpScope(params);
    const { agentId } = mcpScope;
    let threadRef: AcpThread | null = null;
    let transport: AcpConnection | null = null;
    let closeRelays: Effect.Effect<void> | null = null;
    let relayedServers: RelayedMcpServers = { own: [], byName: new Map() };
    let retained = false;
    const listsEachOpen = this.#flavor.mcpListedBeforeOpenReply === true && !this.#sessionProcesses;
    const supportsHttpMcp = this.#initialization?.agentCapabilities?.mcpCapabilities?.http !== false;
    const stdioRelay = acpStdioRelay(
      this.#flavor.relayStdioMcpServers,
      this.options.confine !== undefined,
      supportsHttpMcp,
    );
    return yield* Effect.acquireUseRelease(
      this.#bridge
        .createSession(
          requestedThreadId ?? randomUUID(),
          dynamicTools,
          () => threadRef?.activeTurn?.id ?? null,
          (call, signal, detachAfterMs, subagent) => this.#callDynamicTool(call, signal, detachAfterMs, subagent),
          this.#flavor.mcpServersPerDirectory && !this.#separatesFolderChats ? cwd : undefined,
          !this.#flavor.ignoresMcpProgress,
          listsEachOpen || this.#confirmsToolLists,
        )
        .pipe(toProviderClientOperationError),
      (mcp) =>
        Effect.gen({ self: this }, function* () {
          try {
            const ownMcpServerNames = this.#ownMcpServerNames(cwd);
            const usable = yield* this.#withoutSilentMcpServers(
              providerResult(
                yield* Effect.result(
                  usableMcpServers(
                    sessionMcpServers(this.options.mcpServers, mcpScope),
                    this.options.mcpToolRuntimes?.(),
                    this.options.mcpEndpoint,
                    agentId,
                  ).pipe(toProviderClientOperationError),
                ),
              ),
            );
            const offered = acpMcpServers(
              usable,
              ownMcpServerNames,
              this.#flavor.mcpServerName,
              stdioRelay,
              Math.max(0, (this.#flavor.mcpServerLimit ?? Number.POSITIVE_INFINITY) - mcp.servers.length),
              this.#mcpConnectionOwner(cwd),
              this.#flavor.mcpToolCallLimitMs,
            );
            const handoff = this.#mcpToolCheck
              ? yield* this.#mcpToolCheck.handoff(usable, offered, ownMcpServerNames, this.#flavor.mcpServerName)
              : offered;
            const startedByAgent = stdioRelay === "all" ? [] : handoff.servers;
            if (
              (ownProcess && this.#sharesSessionProcess) ||
              this.#needsOwnProcess(cwd, mcpScope, usable, handoff.servers, startedByAgent)
            )
              transport = providerResult(yield* Effect.result(this.#startSessionProcess(cwd, () => threadRef)));
            const sessionTransport = transport;
            const connection = () =>
              sessionTransport ? sessionTransport.requireConnection() : this.#requireConnection();
            const afterSignInRead = <A>(request: Effect.Effect<A, ProviderClientOperationError>) =>
              (sessionTransport || this.#sharesSessionProcess) && this.#flavor.authRequiredSignsOut
                ? request.pipe(
                    Effect.catchIf(
                      (failure) => failure.cause instanceof RequestError && failure.cause.code === -32000,
                      () => Effect.sleep(SESSION_SIGN_IN_RETRY_MS).pipe(Effect.andThen(request)),
                    ),
                  )
                : request;
            const additionalDirectories = getArray(params, "runtimeWorkspaceRoots").filter(isString);
            const directories = this.#acceptsAdditionalDirectories
              ? {
                  additionalDirectories: this.#flavor.workspaceAsAdditionalDirectory
                    ? [cwd, ...additionalDirectories.filter((root) => root !== cwd)]
                    : additionalDirectories,
                }
              : {};
            const meta = this.#flavor.sessionMeta ? { _meta: this.#flavor.sessionMeta } : {};
            this.options.reportMcpDrops?.(this.provider, handoff.dropped);
            const refusedBefore = this.#sessionMcpRefusal?.by === this.#initialization ? this.#sessionMcpRefusal : null;
            let forwarder: McpForwarder | null = refusedBefore?.takesStdio ? yield* this.#mcpForwarder() : null;
            const offer = (servers: readonly AcpMcpServer[]) =>
              servers.map((server) => (forwarder ? forwardedMcpServer(server, forwarder) : server));
            let given = handoff.servers;
            if (stdioRelay === "all" || stdioRelay === "non-computer-use" || stdioRelay === "working-directory") {
              const relayed = providerResult(
                yield* Effect.result(
                  this.#relayStdioMcpServers(
                    given,
                    cwd,
                    stdioRelay,
                    (name) => this.#mcpForms(name, agentId, () => threadRef),
                    mcpSessionChat(mcpScope),
                  ),
                ),
              );
              given = relayed.servers;
              closeRelays = relayed.close;
              relayedServers = { own: ownMcpServerNames, byName: relayed.byName };
            }
            const unproxiedHttp = this.#unproxiedHttpMcpServerNames(usable, ownMcpServerNames);
            const filteredNames = new Set(handoff.filters?.map((filter) => filter.server) ?? []);
            if (handoff.filters?.length) {
              const filtered = providerResult(
                yield* Effect.result(this.#filterMcpTools(given, handoff.filters, cwd, unproxiedHttp)),
              );
              given = filtered.servers;
              closeRelays = closeRelays ? Effect.andThen(filtered.close, closeRelays) : filtered.close;
            }
            const boundedHttp = supportsHttpMcp
              ? providerResult(
                  yield* Effect.result(
                    this.#boundHttpMcpServers(
                      given,
                      cwd,
                      unproxiedHttp,
                      new Set([...relayedServers.byName.keys(), ...filteredNames]),
                    ),
                  ),
                )
              : { servers: given, close: null };
            given = boundedHttp.servers;
            if (boundedHttp.close)
              closeRelays = closeRelays ? Effect.andThen(boundedHttp.close, closeRelays) : boundedHttp.close;
            given = this.#withMcpReconnects(given, usable, ownMcpServerNames);
            if (!this.#handsOffComputerUse(usable, handoff.servers))
              given = this.#holdDirectoryMcpServers(cwd, agentId, given);
            let mcpServers = refusedBefore && !forwarder ? [] : offer([...given, ...mcp.servers]);
            const trustFolder = this.#flavor.trustFolder;
            if (trustFolder) {
              yield* Effect.try({ try: () => trustFolder(cwd, this.#processEnvironment()), catch: String }).pipe(
                Effect.catch((error) =>
                  Effect.sync(() =>
                    this.emit(
                      "diagnostic",
                      this.#redact(`OpenBot could not trust the ${this.#label} folder: ${error}`),
                    ),
                  ),
                ),
              );
            }
            const enableMcpServers = this.#flavor.enableMcpServers;
            if (enableMcpServers) {
              const names = mcp.servers.map((server) => server.name);
              yield* Effect.try({ try: () => enableMcpServers(cwd, names), catch: String }).pipe(
                Effect.catch((error) =>
                  Effect.sync(() =>
                    this.emit(
                      "diagnostic",
                      this.#redact(`OpenBot could not turn on its ${this.#label} MCP servers: ${error}`),
                    ),
                  ),
                ),
              );
            }
            let sentAt = Date.now();
            const restoredId = resume ? requestedThreadId : undefined;
            const restoreMethod = this.#supportsSessionResume ? "resume" : "load";
            const create = (servers: typeof mcpServers) =>
              providerSync(connection).pipe(
                Effect.flatMap((current) =>
                  providerCall(() => current.newSession({ cwd, ...directories, mcpServers: servers, ...meta })).pipe(
                    Effect.tap(({ sessionId }) => this.#sendOpenedSessionNotice(current, sessionId)),
                  ),
                ),
              );
            const createThenAttach = (servers: typeof mcpServers) =>
              Effect.gen({ self: this }, function* () {
                logger.warn(
                  "An ACP agent stopped waiting for a new session. OpenBot opens it, then adds the servers.",
                  {
                    provider: this.provider,
                    servers: servers.length,
                  },
                );
                const empty = yield* create([]).pipe(
                  Effect.retry({
                    times: ACP_OPEN_WAIT_REPEATS,
                    while: (failed) => this.#repeatsNewSession(failed.cause),
                  }),
                );
                const { sessionId } = empty;
                sentAt = Date.now();
                this.#reopeningSessions.add(sessionId);
                const attached = yield* this.#restoreSessionEffect(
                  connection,
                  { sessionId, cwd, ...directories, mcpServers: servers, ...meta },
                  restoreMethod,
                ).pipe(Effect.ensuring(Effect.sync(() => this.#reopeningSessions.delete(sessionId))));
                return { ...empty, ...attached, sessionId };
              });
            const openSession = (servers: typeof mcpServers) =>
              restoredId
                ? afterSignInRead(
                    this.#boundSessionOpen(
                      this.#restoreSessionEffect(
                        connection,
                        { sessionId: restoredId, cwd, ...directories, mcpServers: servers, ...meta },
                        restoreMethod,
                      ),
                      `session/${restoreMethod}`,
                      sessionTransport,
                    ),
                  ).pipe(Effect.map((response) => ({ id: restoredId, response })))
                : afterSignInRead(
                    this.#boundSessionOpen(
                      create(servers).pipe(
                        Effect.catchIf(
                          (failure) => this.#newSessionRecovers(failure.cause),
                          (failure) =>
                            this.#repeatsNewSession(failure.cause).pipe(Effect.andThen(createThenAttach(servers))),
                        ),
                      ),
                      "session/new",
                      sessionTransport,
                    ),
                  ).pipe(Effect.map((response) => ({ id: response.sessionId, response })));
            let opened = yield* Effect.result(openSession(mcpServers));
            while (Result.isFailure(opened)) {
              const { cause } = opened.failure;
              const refused = this.#refusedMcpServer(cause, given);
              if (!refused) break;
              given = given.filter((entry) => entry !== refused);
              mcpServers = offer([...given, ...mcp.servers]);
              const secrets = mcpSecretValues(this.options.mcpServers?.(agentId) ?? []);
              this.#reportFailedMcpServer(
                cwd,
                refused.name,
                sourceText("error.backend.mcpServerFailedToStart", {
                  reason: shownFailureDetail(redactMcpValues(this.#redact(refusalReason(cause)), secrets)),
                }),
                mcpSessionChat(mcpScope),
              );
              sentAt = Date.now();
              opened = yield* Effect.result(openSession(mcpServers));
            }
            let openedWithoutMcp = refusedBefore !== null && !forwarder;
            if (Result.isFailure(opened) && this.#refusesSessionMcp(mcpServers, opened.failure)) {
              const secrets = withJsonForms(mcpSecretValues(this.options.mcpServers?.(agentId) ?? []));
              const shown = (failure: ProviderClientOperationError) =>
                redactMcpValues(this.#redact(failureText(failure.cause)), secrets);
              const reason = shown(opened.failure);
              const asksForStdio = !forwarder && refusesMcpTransport(opened.failure);
              if (asksForStdio) forwarder = yield* this.#mcpForwarder();
              if (asksForStdio && forwarder) {
                mcpServers = offer(mcpServers);
                sentAt = Date.now();
                opened = yield* Effect.result(openSession(mcpServers));
              }
              const stdioFailure = asksForStdio && forwarder && Result.isFailure(opened) ? opened.failure : null;
              if (Result.isFailure(opened)) {
                const { failure } = opened;
                opened = yield* Effect.result(openSession([]));
                logger.warn(
                  Result.isSuccess(opened)
                    ? "A custom ACP agent refused OpenBot's MCP servers. Its session opens without them."
                    : "A custom ACP agent refused its session also without OpenBot's MCP servers.",
                  {
                    provider: this.provider,
                    reason,
                    ...(asksForStdio && forwarder ? { overStdio: shown(failure) } : {}),
                    ...(Result.isFailure(opened) ? { retry: shown(opened.failure) } : {}),
                  },
                );
                if (Result.isSuccess(opened)) {
                  mcpServers = [];
                  openedWithoutMcp = true;
                }
              }
              const stdioAnswered = forwarder !== null && (stdioFailure === null || refusesMcpTransport(stdioFailure));
              if (Result.isSuccess(opened) && (!asksForStdio || stdioAnswered))
                this.#sessionMcpRefusal = {
                  by: this.#initialization,
                  takesStdio: refusedBefore?.takesStdio === true || (asksForStdio && stdioFailure === null),
                };
            }
            const { id, response } = providerResult(
              restoredId ? opened : Result.mapError(opened, (failure) => this.#plainRefusal(failure, agentId)),
            );
            if (this.#flavor.sessionDeleteCommand && isRecord(params) && params.ephemeral === true)
              this.#discardedSessions.add(id);
            const configOptions: SessionConfigOption[] = response.configOptions ?? [];
            const currentModelId = currentModelFromSessionSetup(response);
            const listsModels = modelsFromSessionSetup(response).length > 0;
            if (openedWithoutMcp) {
              this.options.reportMcpDrops?.(this.provider, [
                {
                  name: "OpenBot",
                  reason: "failed_in_provider",
                  detail: sourceText("error.provider.acpRefusesOpenBotTools", { provider: this.#label }),
                },
              ]);
            }
            if (
              this.#flavor.modelsLoadWithSession &&
              !listsModels &&
              (sessionTransport || this.#sharesSessionProcess
                ? this.#models.length > 0
                : this.#requestedModel(params) !== null)
            ) {
              if (!sessionTransport && this.#sharesSessionProcess) yield* this.#closeSharedSession(id);
              else if (!sessionTransport && !resume && this.#closesSessions)
                yield* providerCall(() => connection().closeSession({ sessionId: id })).pipe(
                  this.#backgroundTimeout("session/close"),
                  Effect.ignore,
                );
              return yield* providerFailure(this.#sessionModelsNotLoaded(sessionTransport ?? this.#transport));
            }
            const repliedAt = Date.now();
            const toolsListed = this.#toolsListedSince(mcp, sentAt, repliedAt, null);
            const mainToolsListed = toolsListed || this.#toolsListedSince(mcp, sentAt, repliedAt);
            if (
              !(requiredTools === "main" ? mainToolsListed : toolsListed) &&
              (sessionTransport || this.#sharesSessionProcess) &&
              requiredTools !== "none" &&
              (this.#openingAgainListsTools || this.#confirmsToolLists)
            ) {
              if (!sessionTransport) yield* this.#closeSharedSession(id);
              return yield* providerFailure(new SessionToolsNotListedError());
            }
            const toolsGivenUp = requiredTools === "none" && !readsHistory(params);
            if (mainToolsListed || toolsGivenUp) this.#openingAgainListsTools = mainToolsListed;
            this.#stoppedBusySessions.delete(id);
            const openedAt = Date.now();
            const connectLimit = this.#flavor.mcpConnectLimitMs;
            let mcpSentAt = sentAt;
            let mcpDropped = false;
            const reopenWithNewTokens = (method: "resume" | "load") => {
              mcpServers = offer([...given, ...mcp.renew()]);
              mcpSentAt = Date.now();
              const reopen = this.#restoreSessionEffect(
                connection,
                { sessionId: id, cwd, ...directories, mcpServers, ...meta },
                method,
              );
              return Effect.result(this.#boundSessionOpen(reopen, `session/${method}`, sessionTransport));
            };
            if (connectLimit !== undefined && this.#supportsSessionResume && mcp.dropped(sentAt, connectLimit)) {
              this.emit("diagnostic", `${this.#label} did not load OpenBot's tools in time. The session opens again.`);
              const retried = yield* reopenWithNewTokens("resume");
              mcpDropped = mcp.dropped(mcpSentAt, connectLimit);
              if (Result.isFailure(retried) || mcpDropped)
                this.emit("diagnostic", `${this.#label} still did not load OpenBot's tools.`);
            }
            let toolsMissingWarning = false;
            if (this.#flavor.mcpListedBeforeOpenReply && !openedWithoutMcp && mcp.unlistedSince(sentAt)) {
              const reopenMethod = this.#supportsSessionResume ? "resume" : "load";
              this.#reopeningSessions.add(id);
              const reopened = yield* reopenWithNewTokens(reopenMethod).pipe(
                Effect.ensuring(Effect.sync(() => this.#reopeningSessions.delete(id))),
              );
              toolsMissingWarning = Result.isFailure(reopened) || mcp.unlistedSince(listsEachOpen ? mcpSentAt : sentAt);
              logger.warn("An ACP agent opened a session without OpenBot's tools, so OpenBot opened it again.", {
                provider: this.provider,
                method: reopenMethod,
                loaded: !toolsMissingWarning,
                bridge: mcp.trace(sentAt),
              });
            }
            if (this.#flavor.mcpServersLoadWithSession && !mcp.reached())
              throw new Error(sourceText("error.provider.acpMcpNotLoaded", { provider: this.#label }));
            mcp.setThreadId(id);
            const held = this.#flavor.keepsFailedPrompts ? this.#threads.get(id) : undefined;
            const stopped = stoppedSessionPrompts.get(this.#stoppedPromptsKey(id));
            stoppedSessionPrompts.delete(this.#stoppedPromptsKey(id));
            const kept =
              resume && this.#flavor.reopenKeepsPrompts
                ? ((held?.promptUnconfirmed === false ? held : undefined) ?? this.#threads.released(id) ?? stopped)
                : undefined;
            const thread: AcpThread = {
              id,
              cwd,
              developerInstructions: getString(params, "developerInstructions") ?? "",
              instructionsSent: kept?.instructionsSent ?? null,
              contextUsed: kept?.contextUsed ?? null,
              reportedWindow: null,
              promptsSinceInstructions: kept?.promptsSinceInstructions ?? 0,
              configOptions,
              currentModelId,
              mcp,
              mcpListed: mainToolsListed,
              mcpListedFrom: this.#confirmsToolLists ? Number.POSITIVE_INFINITY : sentAt,
              mcpSentAt,
              mcpDropped,
              toolsGivenUpAt: toolsGivenUp ? repliedAt : Number.NEGATIVE_INFINITY,
              toolsMissingWarning,
              mcpStartup: this.#flavor.mcpStartupWait && mcpServers.length > 0 ? Deferred.makeUnsafe<void>() : null,
              relays: closeRelays ?? Effect.void,
              relayed: relayedServers,
              activeTurn: null,
              lastTurnId: null,
              needsResume: false,
              abandonedTurn: false,
              openPrompts: 0,
              promptsOutlivingTurn: 0,
              outlivingPrompt: null,
              promptHeldSince: 0,
              replyIdle: null,
              subagents: new SessionSubagents(this.#subagents, id, this.provider),
              toolIdentities: new Map(),
              responseEndedAt: null,
              transport: sessionTransport,
              computerUseProcess: this.#handsOffComputerUse(usable, handoff.servers),
              dynamicTools,
              workspaceRoots: additionalDirectories,
              ...mcpScope,
              toolWaitThreadId: toolWaitThreadParam(params),
              idleRelease: null,
              idleSince: 0,
              restore: { cwd, ...directories, mcpServers, ...meta },
              shownIds: new Set(),
              shownTail: EMPTY_SHOWN_TAIL,
              backgroundUntil: 0,
              backgroundSince: 0,
              backgroundUpdatedAt: null,
              backgroundSkipUntil: 0,
              backgroundTurnsLive: this.#isHermes(),
              backgroundOrigin: null,
              stoppedEntries: new Set(),
              promptUnconfirmed: false,
              backgroundReplay: null,
              bookedTotals: null,
              lastBookedRequestAt: null,
              workHold: null,
              endedCommandOrigins: [],
              ownWork: new Map(),
              ownWorkWatch: null,
              wakesAfterCommands: false,
              subagentsMayRun: false,
              showsCommandWait: false,
              leftOutMcpServers: new Map(),
              slowStartMcpServers: new Map(),
              stepOutlivedTurn: false,
              throwaway: isRecord(params) && params.ephemeral === true,
              keepsHistory: !isRecord(params) || params.persistSession !== false,
              unsavedHistory: this.#threads.released(id)?.unsavedHistory ?? [],
            };
            threadRef = thread;
            providerResult(
              yield* Effect.result(
                this.#configuration.applyConfig(
                  thread,
                  this.#requestedModel(params),
                  getString(params, "effort"),
                  this.#models,
                ),
              ),
            );
            if (sessionTransport && !this.running) throw this.#notRunning();
            this.#threads.add(thread);
            retained = true;
            const listLimit = this.#flavor.mcpListLimit;
            if (this.#sharesSessionProcess) this.#noteMcpStart(usable, openedAt - sentAt);
            if (
              listLimit &&
              (sessionTransport || this.#sharesSessionProcess) &&
              !thread.throwaway &&
              openedAt - sentAt >= listLimit.ms
            )
              yield* this.#testMcpServersAfterSlowStart(thread, usable, ownMcpServerNames);
            const early = this.#unclaimedMcpFailures.filter((failure) => failure.sessionId === id);
            this.#unclaimedMcpFailures = this.#unclaimedMcpFailures.filter((failure) => failure.sessionId !== id);
            for (const failure of early) this.#reportMcpServerFailure(thread, failure);
            this.#claimMcpStartup(thread);
            this.#checkAnnouncedMcpServers(id);
            return { thread: { id } };
          } catch (error) {
            if (this.#flavor.authRequiredSignsOut && error instanceof RequestError && error.code === -32000) {
              const keyRefused = this.options.savedKeyRefusedMessage?.();
              if (keyRefused) return yield* providerFailure(new ProviderSignInError({ message: keyRefused }));
              const blocked = this.options.authBlockedMessage?.();
              if (blocked) {
                this.emit("exit", new Error(blocked));
                return yield* providerFailure(new Error(blocked));
              }
              const chatProcess = transport ?? (this.#sharesSessionProcess ? this.#transport : null);
              const refusal = chatProcess && this.#signedIn ? this.#sessionSignInRefusal(chatProcess) : null;
              if (refusal)
                logger.warn("An ACP session process could not refresh its saved sign-in.", {
                  provider: this.provider,
                  reason: refusal,
                });
              if (refusal === "unreachable") {
                if (!transport) this.#closedSharedSessions = ACP_SHARED_PROCESS_CLOSED_SESSIONS;
                return yield* providerFailure(
                  new ProviderSignInUnreachableError(
                    this.#label,
                    sourceText("error.provider.geminiSignInCheckUnreachable"),
                  ),
                );
              }
              if (transport && this.#signedIn && refusal === null && (yield* this.#mainConnectionSignedIn())) {
                logger.warn("An ACP session process refused its sign-in, but the main connection accepted it.", {
                  provider: this.provider,
                });
                return yield* providerFailure(this.#stoppedBeforeStart());
              }
              if (this.#signedIn) {
                this.#signedIn = false;
                this.emit(
                  "exit",
                  chatProcess
                    ? new ProviderSignInError({ message: this.options.signInMessage })
                    : new Error(this.options.signInMessage),
                );
              }
            }
            if (!this.#signedIn) return yield* providerFailure(new Error(this.options.signInMessage));
            if (error instanceof ProviderStoppedError) return yield* providerFailure(error);
            return yield* transport
              ? yield* this.#explainSessionEnd(transport, error, "beforePrompt")
              : providerFailure(error);
          }
        }),
      (mcp) =>
        Effect.gen({ self: this }, function* () {
          if (transport) this.#openingSessionProcesses.delete(transport);
          if (retained) return;
          mcp.close();
          if (transport) yield* transport.stop(Effect.void).pipe(Effect.ignore);
          if (closeRelays) yield* closeRelays;
        }),
    );
  });

  #untilStop<T>(work: Effect.Effect<T>): Effect.Effect<T | null> {
    return Effect.acquireUseRelease(
      Effect.forkIn(work, this.#scope, { startImmediately: true }),
      (fiber) => Fiber.await(fiber).pipe(Effect.map((done) => (Exit.isSuccess(done) ? done.value : null))),
      (fiber) => Fiber.interrupt(fiber),
    );
  }

  #unproxiedHttpMcpServerNames(usable: readonly UsableMcpServer[], own: readonly string[]): ReadonlySet<string> {
    return new Set(
      usable.flatMap((server) =>
        server.error === undefined &&
        server.config.transport === "http" &&
        !server.proxied &&
        server.config.id !== GITHUB_CONNECTOR_MCP_SERVER_ID
          ? [acpMcpServerName(server.config, own, this.#flavor.mcpServerName)]
          : [],
      ),
    );
  }

  readonly #boundHttpMcpServers = Effect.fn("AcpAgentClient.boundHttpMcpServers")(function* (
    this: AcpAgentClient,
    servers: readonly AcpMcpServer[],
    cwd: string,
    unproxiedHttp: ReadonlySet<string>,
    skipped: ReadonlySet<string>,
  ) {
    if (unproxiedHttp.size === 0) return { servers: [...servers], close: null };
    const used: UsedRelay<HttpMcpRelay>[] = [];
    const release = ({ key, entry, generation }: UsedRelay<HttpMcpRelay>) =>
      Effect.suspend(() => {
        generation.users -= 1;
        const unused = takeUnusedGenerations(entry);
        if (key !== null && !entry.length && this.#sharedHttpRelays.get(key) === entry)
          this.#sharedHttpRelays.delete(key);
        return Effect.forEach(
          unused,
          ({ relay }) =>
            Deferred.await(relay).pipe(
              Effect.flatMap((started) => started.close),
              Effect.ignore,
            ),
          { discard: true, concurrency: "unbounded" },
        );
      });
    const close = Effect.suspend(() =>
      Effect.forEach(used.splice(0), release, { discard: true, concurrency: "unbounded" }),
    );
    const resultsAsText = this.#flavor.mcpResultsAsText;
    const bounded = yield* Effect.forEach(
      servers,
      (server) =>
        Effect.gen({ self: this }, function* () {
          if (!("type" in server) || skipped.has(server.name) || !unproxiedHttp.has(server.name)) return server;
          const key = this.#flavor.mcpServersPerDirectory ? JSON.stringify([cwd, server.name]) : null;
          const launch = JSON.stringify([server.url, server.headers, resultsAsText ?? false]);
          const shared = key === null ? undefined : this.#sharedHttpRelays.get(key);
          const entry: SharedRelay<HttpMcpRelay> = shared ?? [];
          const newest = entry.at(-1);
          const reused = newest?.launch === launch ? newest : null;
          const generation: RelayGeneration<HttpMcpRelay> = reused ?? {
            launch,
            relay: Deferred.makeUnsafe(),
            users: 0,
          };
          generation.users += 1;
          used.push({ key, entry, generation });
          if (key !== null && !shared) this.#sharedHttpRelays.set(key, entry);
          if (!reused) {
            entry.push(generation);
            yield* Effect.uninterruptible(
              Effect.exit(
                startMcpToolFilterRelay(server, undefined, { ownsPageTool: true, resultsAsText }).pipe(
                  toProviderClientOperationError,
                ),
              ).pipe(
                Effect.flatMap((started) => {
                  if (Exit.isFailure(started)) generation.launch = "";
                  return Deferred.done(generation.relay, started);
                }),
              ),
            );
          }
          const relay = yield* Deferred.await(generation.relay);
          return relay.server;
        }),
      { concurrency: "unbounded" },
    ).pipe(Effect.onError(() => close));
    return { servers: bounded, close: used.length > 0 ? close : null };
  });

  readonly #filterMcpTools = Effect.fn("AcpAgentClient.filterMcpTools")(function* (
    this: AcpAgentClient,
    servers: readonly AcpMcpServer[],
    filters: readonly McpToolFilter[],
    cwd: string,
    unproxiedHttp: ReadonlySet<string>,
  ) {
    const acceptsOf = new Map(filters.map(({ server, accepts }) => [server, accepts]));
    const stdio = yield* this.#relayStdioMcpServers(
      servers.filter((server) => acceptsOf.has(server.name)),
      cwd,
      "all",
    );
    const reachable = new Map(stdio.servers.map((server) => [server.name, server]));
    const closes: Effect.Effect<void>[] = [stdio.close];
    const close = Effect.suspend(() =>
      Effect.forEach(closes.splice(0), (end) => end.pipe(Effect.ignore), { discard: true }),
    );
    const resultsAsText = this.#flavor.mcpResultsAsText;
    const filtered = yield* Effect.forEach(servers, (server) =>
      Effect.gen(function* () {
        const accepts = acceptsOf.get(server.name);
        const target = reachable.get(server.name);
        if (!accepts || !target || !("type" in target)) return server;
        const ownsPageTool = unproxiedHttp.has(server.name) && !stdio.byName.has(server.name);
        const relay = yield* Effect.uninterruptible(
          startMcpToolFilterRelay(target, accepts, { ownsPageTool, resultsAsText }).pipe(
            toProviderClientOperationError,
            Effect.tap((started) => Effect.sync(() => closes.unshift(started.close))),
          ),
        );
        return relay.server;
      }),
    ).pipe(Effect.onError(() => close));
    return { servers: filtered, close };
  });

  #mcpForms(
    serverName: string,
    agentId: string | null | undefined,
    threadOf: () => AcpThread | null,
  ): StdioMcpForms | undefined {
    const ask = this.options.mcpApproval;
    const callLimitMs = this.#flavor.mcpToolCallLimitMs;
    if (!this.#flavor.cancelsMcpForms || !ask || !agentId || callLimitMs === undefined) return undefined;
    return {
      limitMs: callLimitMs - MCP_TOOL_CALL_ANSWER_MARGIN_MS,
      ask: (form, signal) => {
        const thread = threadOf();
        const turn = thread?.activeTurn;
        if (!thread || !turn) return Effect.succeed(null);
        const prompt = { ...form, serverName, origin: { itemId: null, threadId: thread.id } };
        return this.#waitForUser(turn, ask(agentId, prompt, AbortSignal.any([signal, turn.stop.signal])));
      },
    };
  }

  readonly #relayStdioMcpServers = Effect.fn("AcpAgentClient.relayStdioMcpServers")(function* (
    this: AcpAgentClient,
    servers: readonly AcpMcpServer[],
    cwd: string,
    stdioRelay: AcpStdioRelay,
    formsOf?: (serverName: string) => StdioMcpForms | undefined,
    chat: McpSessionChat | null = null,
  ) {
    const used: UsedRelay<StdioMcpRelay>[] = [];
    const release = ({ key, entry, generation }: UsedRelay<StdioMcpRelay>) =>
      Effect.suspend(() => {
        generation.users -= 1;
        const unused = takeUnusedGenerations(entry);
        if (key !== null && !entry.length && this.#sharedRelays.get(key) === entry) this.#sharedRelays.delete(key);
        return Effect.forEach(
          unused,
          ({ relay }) =>
            Deferred.await(relay).pipe(
              Effect.flatMap((started) => started.close()),
              Effect.ignore,
            ),
          { discard: true, concurrency: "unbounded" },
        );
      });
    const close = Effect.suspend(() =>
      Effect.forEach(used.splice(0), release, { discard: true, concurrency: "unbounded" }),
    );
    const byName = new Map<string, StdioMcpRelay>();
    const relayed = yield* Effect.forEach(
      servers,
      (server) =>
        Effect.gen({ self: this }, function* () {
          if ("type" in server || !relaysAcpStdioServer(stdioRelay, server)) return server;
          const key = this.#flavor.mcpServersPerDirectory ? JSON.stringify([cwd, server.name]) : null;
          const launch = JSON.stringify([server.command, server.args, server.env, server.cwd]);
          const shared = key === null ? undefined : this.#sharedRelays.get(key);
          const entry: SharedRelay<StdioMcpRelay> = shared ?? [];
          const newest = entry.at(-1);
          const reused = newest?.launch === launch ? newest : null;
          const generation: RelayGeneration<StdioMcpRelay> = reused ?? {
            launch,
            relay: Deferred.makeUnsafe(),
            users: 0,
          };
          generation.users += 1;
          used.push({ key, entry, generation });
          if (key !== null && !shared) this.#sharedRelays.set(key, entry);
          if (!reused) {
            entry.push(generation);
            const stdio: StdioMcpLaunch = {
              command: server.command,
              args: server.args,
              env: {
                ...this.#processEnvironment(),
                ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
              },
              cwd: server.cwd ? resolve(cwd, server.cwd) : cwd,
              launchProcess: this.options.launchProcess,
              resultsAsText: server.name === COMPUTER_USE_MCP_SERVER_NAME ? undefined : this.#flavor.mcpResultsAsText,
              advertisePageTool: server.name === COMPUTER_USE_MCP_SERVER_NAME ? undefined : true,
              forms: formsOf?.(server.name),
              onStartAbandoned: () =>
                this.#reportFailedMcpServer(
                  cwd,
                  server.name,
                  sourceText("error.backend.mcpServerStartAbandoned", { provider: this.#label }),
                  chat,
                ),
            };
            const kept =
              key === null || !this.#mcpAddresses
                ? Effect.succeed(null)
                : this.#mcpAddresses.relays.open(key, stdio, (work) => this.#untilStop(work));
            yield* Effect.uninterruptibleMask((restore) =>
              Effect.exit(restore(kept)).pipe(
                Effect.flatMap((opened) =>
                  Exit.isSuccess(opened) && opened.value
                    ? Effect.succeed(Exit.succeed(opened.value))
                    : Effect.exit(startStdioMcpRelay(stdio)),
                ),
                Effect.flatMap((started) => {
                  if (Exit.isFailure(started)) generation.launch = "";
                  return Deferred.done(generation.relay, started);
                }),
              ),
            );
          }
          const relay = yield* Deferred.await(generation.relay);
          byName.set(server.name, relay);
          return {
            type: "http" as const,
            name: server.name,
            url: relay.url,
            headers: [{ name: "Authorization", value: `Bearer ${relay.token}` }],
          };
        }),
      { concurrency: "unbounded" },
    ).pipe(Effect.onError(() => close));
    return { servers: relayed, close, byName };
  });

  readonly #sendOpenedSessionNotice = Effect.fn("AcpAgentClient.sendOpenedSessionNotice")(function* (
    this: AcpAgentClient,
    connection: ClientSideConnection,
    sessionId: string,
  ) {
    const notice = this.#flavor.openedSessionNotice;
    if (!notice) return;
    yield* providerCall(() => connection.extNotification(notice.method, { sessionId, ...notice.params })).pipe(
      Effect.catch((failure) =>
        Effect.sync(() =>
          logger.warn("OpenBot could not send its settings to an open ACP session.", {
            provider: this.provider,
            method: notice.method,
            reason: this.#redact(failureText(failure.cause)),
          }),
        ),
      ),
    );
  });

  readonly #restoreSessionEffect = Effect.fn("AcpAgentClient.restoreSession")(function* (
    this: AcpAgentClient,
    connection: () => ClientSideConnection,
    request: LoadSessionRequest,
    method: "load" | "resume",
  ): Effect.fn.Return<LoadSessionResponse | ResumeSessionResponse, ProviderClientOperationError> {
    const restore = (current: ClientSideConnection) =>
      providerCall(() =>
        method === "resume"
          ? current.resumeSession(request satisfies ResumeSessionRequest)
          : current.loadSession(request),
      ).pipe(Effect.tap(() => this.#sendOpenedSessionNotice(current, request.sessionId)));
    if (this.#endedSessions.has(request.sessionId))
      return yield* providerFailure(
        new MissingAcpSessionError(`ACP session not found: ${request.sessionId}`, "the agent ended this session"),
      );
    let failure: unknown;
    let recovery: ReturnType<NonNullable<AcpFlavor["restoreFailure"]>> | "replace-if-refused-again" = null;
    let restored: LoadSessionResponse | ResumeSessionResponse | undefined;
    try {
      restored = providerResult(
        yield* Effect.result(
          providerSync(connection).pipe(
            Effect.flatMap(restore),
            Effect.retry({
              times: ACP_OPEN_WAIT_REPEATS,
              while: (failed) =>
                this.#reopeningSessions.has(request.sessionId)
                  ? this.#repeatsNewSession(failed.cause)
                  : Effect.succeed(this.#openWaitEnded(failed.cause) && !this.#sentHistory(request.sessionId)),
            }),
          ),
        ),
      );
    } catch (error) {
      if (method === "load" && isSessionNotFound(error, request.sessionId, this.#flavor)) {
        return yield* providerFailure(new MissingAcpSessionError(`ACP session not found: ${request.sessionId}`, error));
      }
      if (this.#flavor.sessionBusy?.(error)) return yield* this.#refuseBusySession(request.sessionId);
      recovery = this.#flavor.restoreFailure?.(error, method) ?? null;
      if (!recovery && isUnloadableSession(error, this.#flavor)) {
        logger.warn("An ACP agent could not open a saved session. OpenBot starts a new one.", {
          provider: this.provider,
          method,
          reason: this.#redact(failureText(error)),
        });
        return yield* providerFailure(new MissingAcpSessionError(`ACP session not found: ${request.sessionId}`, error));
      }
      if (!recovery && this.#restoreRefusalReplaces(error)) recovery = "replace-if-refused-again";
      if (!recovery) return yield* providerFailure(error);
      failure = error;
    }
    if (restored) {
      if (method === "load" && this.#flavor.loadInsteadOfResume?.missing(restored))
        return yield* providerFailure(
          new MissingAcpSessionError(`ACP session not found: ${request.sessionId}`, "empty session/load reply"),
        );
      return restored;
    }
    if (recovery === "wait-for-start") {
      yield* Effect.sleep(RESTORE_START_RETRY_MS);
      const current = yield* providerSync(connection);
      return yield* restore(current);
    }
    if (recovery === "replace-if-refused-again") {
      yield* Effect.sleep(RESTORE_REFUSAL_RETRY_MS);
      try {
        return providerResult(yield* Effect.result(providerSync(connection).pipe(Effect.flatMap(restore))));
      } catch (error) {
        if (
          (method === "load" && isSessionNotFound(error, request.sessionId, this.#flavor)) ||
          isUnloadableSession(error, this.#flavor)
        )
          return yield* providerFailure(
            new MissingAcpSessionError(`ACP session not found: ${request.sessionId}`, error),
          );
        if (this.#flavor.sessionBusy?.(error)) return yield* this.#refuseBusySession(request.sessionId);
        if (!this.#restoreRefusalReplaces(error)) return yield* providerFailure(error);
        logger.warn("A custom agent refused to restore a session twice.", {
          provider: this.provider,
          reason: redactMcpValues(this.#redact(failureText(error)), mcpSecretValues(this.options.mcpServers?.() ?? [])),
        });
        return yield* providerFailure(
          new MissingAcpSessionError(`ACP session not found: ${request.sessionId} (restore refused)`, error),
        );
      }
    }
    const listing = yield* this.#sessionListingEffect(yield* providerSync(connection), request);
    if (recovery === "confirm-missing")
      return yield* providerFailure(
        listing === "absent"
          ? new MissingAcpSessionError(`ACP session not found: ${request.sessionId}`, failure)
          : failure,
      );
    if (listing === "absent")
      return yield* providerFailure(
        new MissingAcpSessionError(
          `OpenCode session not found: ${request.sessionId} (OpenCode service failure)`,
          failure,
        ),
      );
    yield* Effect.sleep(RESTORE_LIST_RETRY_MS);
    try {
      return providerResult(yield* Effect.result(providerSync(connection).pipe(Effect.flatMap(restore))));
    } catch (error) {
      if (this.#flavor.restoreFailure?.(error, method) !== "list-sessions") return yield* providerFailure(error);
      return yield* providerFailure(new Error(sourceText("error.provider.opencodeServiceFailure"), { cause: error }));
    }
  });

  #restoreRefusalReplaces(error: unknown): boolean {
    return (
      this.#flavor.restoreRefusalReplaces === true &&
      error instanceof RequestError &&
      error.code === -32603 &&
      MODEL_RESTORE_REFUSAL.test((failureDetail(error) ?? error.message.replace(INTERNAL_ERROR_PREFIX, "")).trim())
    );
  }

  #enqueueHistoryFragment(replay: HistoryReplay, fragment: ProviderHistoryFragment): void {
    if (replay.stopped || replay.error) return;
    const item = fragment.items[0];
    if (fragment.replayTextOffset !== undefined && item?.id && item.text) {
      const pending = replay.queue.findLast(
        (entry) => entry.turnId === fragment.turnId && entry.items[0]?.id === item.id,
      );
      const earlier = pending?.items[0];
      if (
        pending?.replayTextOffset !== undefined &&
        earlier?.text &&
        pending.replayTextOffset + earlier.text.length === fragment.replayTextOffset
      ) {
        earlier.text += item.text;
        return;
      }
    }
    if (replay.pending >= ACP_HISTORY_REPLAY_QUEUE_LIMIT) {
      this.#abortHistoryReplay(replay, new Error("ACP history consumer is too slow."));
      return;
    }
    replay.pending += 1;
    replay.queue.push(fragment);
    replay.draining ??= Promise.resolve().then(() => this.#drainHistoryReplay(replay));
  }

  async #drainHistoryReplay(replay: HistoryReplay): Promise<void> {
    try {
      while (replay.queue.length > 0 && !replay.stopped && !replay.error) {
        if (performance.now() >= replay.yieldAt) {
          await new Promise<void>((resume) => setImmediate(resume));
          replay.yieldAt = performance.now() + ACP_HISTORY_SLICE_MS;
          continue;
        }
        const fragment = replay.queue.shift();
        if (!fragment) break;
        try {
          replay.stopped = !(await Effect.runPromise(replay.consume(fragment), { signal: replay.controller.signal }));
          replay.pending -= 1;
          if (replay.stopped) {
            replay.queue.length = 0;
            replay.pending = 0;
          }
        } catch (error) {
          this.#abortHistoryReplay(replay, error);
        }
      }
    } finally {
      replay.draining = null;
      this.#resolveHistoryReplay(replay);
    }
  }

  #finishHistoryReplay(replay: HistoryReplay): void {
    replay.sourceDone = true;
    this.#resolveHistoryReplay(replay);
  }

  #abortHistoryReplay(replay: HistoryReplay, error?: unknown): void {
    replay.error ??= error ?? new Error("ACP history replay was cancelled.");
    replay.controller.abort();
    replay.stopped = true;
    replay.queue.length = 0;
    replay.pending = 0;
    this.#resolveHistoryReplay(replay);
  }

  #resolveHistoryReplay(replay: HistoryReplay): void {
    if ((replay.sourceDone || replay.stopped || replay.error) && !replay.draining && replay.queue.length === 0)
      replay.resolveDone();
  }

  #historyUpdate(replay: HistoryReplay, notification: SessionNotification): void {
    replay.hasUpdates = true;
    let update = notification.update;
    const messageId = contentMessageId(update);
    const startsTurn =
      update.sessionUpdate === "user_message_chunk" &&
      (replay.currentTurnId === null ||
        (messageId !== null && replay.currentUserMessageId !== null && messageId !== replay.currentUserMessageId) ||
        replay.turnHasOutput);
    if (startsTurn) {
      this.#finishHistoryTurn(replay);
      replay.turnSequence += 1;
      replay.currentTurnId = `${notification.sessionId}:history:${String(replay.turnSequence).padStart(12, "0")}`;
      replay.currentUserMessageId = messageId;
      replay.currentUserItemId = null;
      replay.currentAgentItemId = null;
      replay.currentThoughtPart = null;
    } else if (replay.currentTurnId === null) {
      replay.turnSequence += 1;
      replay.currentTurnId = `${notification.sessionId}:history:${String(replay.turnSequence).padStart(12, "0")}`;
      replay.currentUserMessageId = update.sessionUpdate === "user_message_chunk" ? messageId : null;
      replay.currentUserItemId = null;
      replay.currentAgentItemId = null;
      replay.currentThoughtPart = null;
    } else if (update.sessionUpdate === "user_message_chunk" && replay.currentUserMessageId === null) {
      replay.currentUserMessageId = messageId;
    }
    if (
      update.sessionUpdate === "agent_message_chunk" ||
      update.sessionUpdate === "agent_thought_chunk" ||
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      replay.turnHasOutput = true;
    }
    if (replay.items === "none") return;
    if (
      update.sessionUpdate === "user_message_chunk" &&
      update.content.type === "text" &&
      isTurnContextBlock(update.content.text)
    ) {
      const text = withoutTurnContext(update.content.text);
      if (!text) return;
      update = { ...update, content: { ...update.content, text } };
    }
    if (
      (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "user_message_chunk") &&
      update.content.type === "text" &&
      update.content.text
    ) {
      const turnId = replay.currentTurnId;
      const isUser = update.sessionUpdate === "user_message_chunk";
      const previousId = isUser ? replay.currentUserItemId : replay.currentAgentItemId;
      const id = messageId ?? previousId ?? `${turnId}:${update.sessionUpdate}`;
      const previous = replay.itemsById.get(id);
      if (!previous) this.#flushHistoryItems(replay);
      if (replay.stopped || replay.error) return;
      if (!previous && replay.itemsById.size >= ACP_HISTORY_REPLAY_QUEUE_LIMIT) {
        this.#abortHistoryReplay(replay, new Error("ACP history replay has too many active items."));
        return;
      }
      replay.itemsById.set(id, {
        ...(previous ?? {}),
        id,
        type: update.sessionUpdate === "user_message_chunk" ? "userMessage" : "agentMessage",
        ...(update.sessionUpdate === "agent_message_chunk" ? { phase: "final_answer" } : {}),
        ...(isUser
          ? {
              content: [
                {
                  type: "text",
                  text: `${previous?.content?.find((part) => part.type === "text")?.text ?? ""}${update.content.text}`,
                },
              ],
            }
          : {}),
        text: `${previous?.text ?? ""}${update.content.text}`,
      });
      if (isUser) replay.currentUserItemId = id;
      else replay.currentAgentItemId = id;
      return;
    }
    if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text" && update.content.text) {
      const turnId = replay.currentTurnId;
      replay.currentAgentItemId = null;
      const id = `${turnId}:thought`;
      const previous = replay.itemsById.get(id);
      const part = this.#thoughtPart(update);
      const opensPart = part !== null && replay.currentThoughtPart !== null && part !== replay.currentThoughtPart;
      replay.currentThoughtPart = part ?? replay.currentThoughtPart;
      const before = previous?.text ?? "";
      replay.itemsById.set(id, {
        ...(previous ?? {}),
        id,
        type: "agentMessage",
        phase: "commentary",
        text: `${before}${thoughtPartText(before, opensPart, update.content.text)}`,
      });
      return;
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      replay.currentAgentItemId = null;
      const previous = replay.itemsById.get(update.toolCallId);
      if (!previous) this.#flushHistoryItems(replay);
      if (replay.stopped || replay.error) return;
      if (!previous && replay.itemsById.size >= ACP_HISTORY_REPLAY_QUEUE_LIMIT) {
        this.#abortHistoryReplay(replay, new Error("ACP history replay has too many active items."));
        return;
      }
      const status = update.status ?? previous?.status;
      const item: ThreadItem = {
        ...(previous ?? {}),
        id: update.toolCallId,
        type: "toolCall",
        name: update.name ?? update.title ?? previous?.name,
        toolKind: update.kind ?? previous?.toolKind,
        ...(status === undefined ? {} : { status }),
        arguments: update.rawInput ?? previous?.arguments,
        result: update.rawOutput ?? previous?.result,
      };
      replay.itemsById.set(update.toolCallId, item);
      if (update.status === "completed" || update.status === "failed") {
        this.#flushHistoryItem(replay, update.toolCallId);
      }
    }
  }

  #finishHistoryTurn(replay: HistoryReplay): void {
    const turnId = replay.currentTurnId;
    if (!turnId) return;
    this.#flushHistoryItems(replay);
    this.#enqueueHistoryFragment(replay, {
      turnId,
      recordsOnly: true,
      items: [],
      complete: true,
    });
    replay.itemsById.clear();
    replay.textOffsets.clear();
    replay.currentTurnId = null;
    replay.currentUserMessageId = null;
    replay.currentUserItemId = null;
    replay.currentAgentItemId = null;
    replay.turnHasOutput = false;
  }

  #flushHistoryItem(replay: HistoryReplay, id: string): void {
    const item = replay.itemsById.get(id);
    if (!item || !replay.currentTurnId) return;
    replay.itemsById.delete(id);
    const replayTextOffset =
      this.provider === "devin" && item.type === "agentMessage" && typeof item.text === "string"
        ? (replay.textOffsets.get(id) ?? 0)
        : undefined;
    if (replayTextOffset !== undefined) replay.textOffsets.set(id, replayTextOffset + (item.text?.length ?? 0));
    this.#enqueueHistoryFragment(replay, {
      turnId: replay.currentTurnId,
      ...(replayTextOffset === undefined ? {} : { replayTextOffset }),
      recordsOnly: true,
      items: this.#flavor.leadingTaggedThoughts ? withLeadingThought(item) : [item],
      complete: false,
    });
  }

  #flushHistoryItems(replay: HistoryReplay): void {
    for (const id of replay.itemsById.keys()) {
      if (replay.stopped || replay.error) return;
      this.#flushHistoryItem(replay, id);
    }
  }

  readonly #sessionListingEffect = Effect.fn("AcpAgentClient.sessionListing")(function* (
    this: AcpAgentClient,
    connection: ClientSideConnection,
    request: LoadSessionRequest,
  ): Effect.fn.Return<"listed" | "absent" | "unknown", ProviderClientOperationError> {
    if (!this.#initialization?.agentCapabilities?.sessionCapabilities?.list) return "unknown";
    let cursor: string | undefined;
    try {
      for (let page = 0; page < SESSION_LIST_PAGES; page += 1) {
        const response = providerResult(
          yield* Effect.result(
            providerCall(() => connection.listSessions({ cwd: request.cwd, ...(cursor ? { cursor } : {}) })),
          ),
        );
        if (response.sessions.some((session) => session.sessionId === request.sessionId)) return "listed";
        cursor = response.nextCursor ?? undefined;
        if (!cursor) return "absent";
      }
    } catch {
      return "unknown";
    }
    return "unknown";
  });

  readonly #startTurnEffect = Effect.fn("AcpAgentClient.startTurn")(function* (
    this: AcpAgentClient,
    params: unknown,
  ): Effect.fn.Return<{ turn: { id: string; status: string } }, ProviderClientOperationError> {
    const threadId = yield* providerSync(() => requiredString(params, "threadId"));
    return yield* this.#threads
      .keepOpen(threadId, () => this.#openTurn(threadId, params))
      .pipe(toProviderClientOperationError);
  });

  readonly #openTurn = Effect.fn("AcpAgentClient.openTurn")(function* (
    this: AcpAgentClient,
    threadId: string,
    params: unknown,
  ): Effect.fn.Return<{ turn: { id: string; status: string } }, ProviderClientOperationError> {
    this.#openingTurns.set(threadId, (this.#openingTurns.get(threadId) ?? 0) + 1);
    return yield* this.#prepareTurn(threadId, params).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          const count = (this.#openingTurns.get(threadId) ?? 1) - 1;
          if (count > 0) this.#openingTurns.set(threadId, count);
          else this.#openingTurns.delete(threadId);
        }),
      ),
    );
  });

  readonly #prepareTurn = Effect.fn("AcpAgentClient.prepareTurn")(function* (
    this: AcpAgentClient,
    threadId: string,
    params: unknown,
  ): Effect.fn.Return<{ turn: { id: string; status: string } }, ProviderClientOperationError> {
    yield* this.#threads
      .wake(threadId)
      .pipe(toProviderClientOperationError, Effect.mapError(this.#sessionSetupFailure));
    for (;;) {
      const reading = this.#historyReplays.get(threadId);
      if (!reading) break;
      const ended = yield* Effect.promise(() => reading.ended).pipe(
        Effect.timeoutOption(this.options.turnStallMs ?? ACP_TURN_STALL_MS),
      );
      if (Option.isNone(ended)) break;
    }
    let thread = yield* providerSync(() => this.#requireThread(threadId));
    yield* this.#awaitBackgroundReplay(thread);
    yield* this.#leaveOutSilentMcpServers(thread, params);
    if (Date.now() - thread.toolsGivenUpAt > SESSION_TOOLS_GIVEN_UP_MS && this.#lacksConfirmedTools(thread))
      thread.needsResume = true;
    if (thread.needsResume && !thread.activeTurn) {
      yield* this.#reopenThread(thread).pipe(Effect.mapError(this.#sessionSetupFailure));
      thread = yield* providerSync(() => this.#requireThread(threadId));
    }
    if (thread.activeTurn) return yield* providerFailure(this.#turnActiveError(thread.activeTurn));
    if (this.#lacksConfirmedTools(thread)) {
      thread.needsResume = true;
      logger.warn("An ACP agent did not load OpenBot's tools. The message did not start.", {
        provider: this.provider,
        version: this.#initialization?.agentInfo?.version ?? null,
        bridge: thread.mcp.trace(thread.mcpSentAt),
      });
      return yield* providerFailure(new ProviderToolsNotLoadedError(this.#toolsNotLoadedText));
    }
    const applied = yield* Effect.result(this.#applyTurnSettings(thread, params, true));
    if (Result.isFailure(applied)) {
      const reopened = this.#mayListModelAgain(thread, params, applied.failure.cause)
        ? yield* this.#reopenWithModel(thread, this.#requestedModel(params))
        : null;
      if (!reopened) return yield* this.#sessionSetupFailure(applied.failure);
      thread = reopened;
      yield* this.#applyTurnSettings(thread, params, true).pipe(Effect.mapError(this.#sessionSetupFailure));
    }
    this.#publishSessionSettings(thread);
    const turnId = decodeRequestedTurnId(params) ?? randomUUID();
    const blocks = yield* promptBlocksEffect(params, this.#promptMedia(thread.currentModelId));
    if (!this.running) return yield* providerFailure(this.#notRunning());
    yield* providerSync(() => this.#requireServedModel(thread));
    thread.promptsSinceInstructions += 1;
    const first = blocks[0];
    const command = first?.type === "text" && isSlashCommand(first.text);
    const sendInstructions =
      !command &&
      Boolean(thread.developerInstructions) &&
      (thread.instructionsSent !== thread.developerInstructions ||
        (thread.contextUsed === null && thread.promptsSinceInstructions > ACP_INSTRUCTIONS_REFRESH_PROMPTS));
    if (sendInstructions) this.#turnContext.resend(thread.id);
    blocks.unshift(
      ...this.#turnContext.take(thread.id, params, command).map((text) => ({ type: "text" as const, text })),
    );
    if (!command && idleStoppedSessions.delete(thread.id)) blocks.unshift({ type: "text", text: SESSION_RELOAD_NOTE });
    if (sendInstructions) {
      blocks.unshift({
        type: "text",
        text: `<openbot-developer-instructions>\n${thread.developerInstructions}${this.#openedWithoutMcp(thread) ? `\n${OPENBOT_TOOLS_REFUSED_NOTE}` : ""}\n</openbot-developer-instructions>`,
      });
      thread.instructionsSent = thread.developerInstructions;
      thread.promptsSinceInstructions = 1;
    }
    if (!command) blocks.unshift(...(stoppedUnsentPrompts.get(thread.id)?.blocks ?? []));
    thread.wakesAfterCommands = isRecord(params) && params.wakeAfterCommands === true;
    const answerOptional = isRecord(params) && params.answerOptional === true;
    const taskUpdate = answerOptional && params.taskUpdate === true;
    const turn = this.#beginTurn(thread, turnId, {
      unprompted: false,
      answerOptional: answerOptional && !taskUpdate,
    });
    turn.continuesWhenCut = isRecord(params) && params.continueCutAnswer === true;
    if (!command) turn.promptSent = Deferred.makeUnsafe<void>();
    turn.allowEmptyTaskUpdate = taskUpdate;
    turn.task = yield* Effect.forkIn(this.#consumePrompt(thread, turn, blocks, params), this.#scope, {
      startImmediately: true,
    });
    yield* Effect.forkIn(this.#watchStall(thread, turn), this.#scope);
    return { turn: { id: turn.id, status: "inProgress" } };
  });

  readonly #applyTurnSettings = Effect.fn("AcpAgentClient.applyTurnSettings")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    params: unknown,
    requireModel = false,
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    yield* this.#configuration.applyConfig(
      thread,
      this.#requestedModel(params),
      getString(params, "effort"),
      this.#models,
      requireModel,
    );
    const overrides = getRecord(params, "sessionSettings");
    for (const [configId, value] of Object.entries(overrides ?? {})) {
      if (typeof value !== "boolean" && typeof value !== "string")
        return yield* providerFailure(new Error(sourceText("error.provider.sessionSettingInvalid")));
      const option = this.#configuration
        .sessionSettings(thread.configOptions)
        .options.find((entry) => entry.id === configId);
      const available =
        option?.type === "boolean"
          ? typeof value === "boolean"
          : option?.type === "select" &&
            typeof value === "string" &&
            option.options.some((choice) => choice.value === value);
      if (available && option?.currentValue !== value) yield* this.#configuration.set(thread, configId, value);
    }
  });

  #turnActiveError(turn: AcpTurn): Error {
    return turn.unprompted || turn.wake
      ? new ProviderTurnActiveError(this.#label)
      : new Error("The ACP thread already has an active turn.");
  }

  #beginTurn(
    thread: AcpThread,
    turnId: string,
    {
      unprompted,
      answerOptional,
      wake = false,
    }: {
      unprompted: boolean;
      answerOptional: boolean;
      wake?: boolean;
    },
  ): AcpTurn {
    const currentSecond = Date.now() / 1_000;
    const startedAt = Math.max(currentSecond, this.#lastTurnStartedAt + 0.001);
    this.#lastTurnStartedAt = startedAt;
    const turn: AcpTurn = {
      id: turnId,
      startedAt,
      itemId: `${turnId}:assistant`,
      thoughtItemId: `${turnId}:thought`,
      text: "",
      thought: "",
      thoughtStarted: false,
      thoughtPart: null,
      receivedOutput: false,
      promptConfirmed: false,
      reasoned: false,
      showedPlanOrCompaction: false,
      interruptedAnswer: null,
      providerError: null,
      signInLost: false,
      failureCause: null,
      stoppedByOpenBot: false,
      quietStop: false,
      stoppedAtUsageLimit: false,
      refusedTool: false,
      needsFreshSession: false,
      accountLink: null,
      accountVerification: false,
      providerForbidden: false,
      sessionLost: false,
      sdkFailureAt: null,
      runFailure: null,
      failedRunOpen: false,
      retryNotices: "",
      eventReplies: [],
      replyFailure: null,
      eventRetries: 0,
      textToolCallAt: null,
      quietCallText: false,
      answerMarkerTail: "",
      answerMarkerMessageId: null,
      answerMarkerDropped: false,
      inventedPrompt: this.#flavor.inventedPrompt ? new InventedPromptFilter(this.#flavor.inventedPrompt) : null,
      answerPaused: false,
      answerOptional,
      continuesWhenCut: false,
      handedOver: false,
      answerCut: false,
      messages: [],
      toolNames: new Map(),
      toolKinds: new Map(),
      mediaKinds: new Map(),
      toolItems: new Map(),
      declinedToolCalls: new Set(),
      subagentSteps: new Set(),
      toolLocations: new Map(),
      unshownTools: new Set(),
      heldToolFailures: new Map(),
      attemptText: false,
      retriedAttemptItemId: null,
      retryNoteShown: false,
      waitTextItemId: null,
      approvedEdits: [],
      approvedEditRuns: new Map(),
      approvedEditsRan: new Set(),
      recentSteps: [],
      countedSteps: 0,
      endedStepIds: new Set(),
      stepsCountedAtCall: new Map(),
      repeatedTexts: new Map(),
      toolFailures: null,
      quietNoUpdate: false,
      channelResultPosted: false,
      stopped: false,
      stop: new AbortController(),
      promptSent: null,
      completing: false,
      task: null,
      steerReplies: [],
      lastPrompt: null,
      steerLock: Semaphore.makeUnsafe(1),
      unreadSteers: new Map(),
      unansweredPromptSteers: new Map(),
      steersAfterResponse: null,
      lastActivityAt: Date.now(),
      modelRetries: 0,
      continuedWithoutEffort: false,
      answered: false,
      answer: Deferred.makeUnsafe(),
      waitingOnUser: 0,
      userAnswered: null,
      openbotToolCalls: 0,
      awaitingCommands: false,
      awaitedOwnReply: false,
      commandReplyPending: false,
      replyDuringCommands: null,
      openPrompt: null,
      replyEnd: null,
      declined: false,
      answeredTextLength: 0,
      lastResponse: { start: 0, end: 0, background: false },
      backgroundEnded: false,
      toolStartedAt: new Map(),
      ownReply: "none",
      abandoned: false,
      stallCancel: null,
      reportedCost: null,
      usageReportedAt: null,
      unprompted,
      textMessageId: null,
      textMessageStart: 0,
      leadingThought: new LeadingThoughtSplitter(),
      steerUndecided: false,
      steeredReplyId: null,
      replyStreaming: false,
      steerCut: "none",
      modelResponseId: null,
      modelResponseEnded: false,
      steered: false,
      heldReplies: [],
      messageChunks: 0,
      lastChunkAt: null,
      wake,
      wakeOrigins: wake ? thread.endedCommandOrigins : [],
      beforeWakeEcho: wake ? [] : null,
    };
    thread.endedCommandOrigins = [];
    if (this.#hidesHermesTurn(thread)) thread.backgroundSkipUntil = Date.now() + ACP_STOPPED_OUTPUT_MS;
    thread.activeTurn = turn;
    thread.lastTurnId = turn.id;
    this.#threads.holdForTurn(thread);
    this.#showCommandWait(thread, false);
    this.emit("notification", {
      method: "turn/started",
      params: {
        threadId: thread.id,
        turn: { id: turn.id, status: "inProgress" },
        ...(unprompted || wake ? { unprompted: true } : {}),
        ...(unprompted && thread.backgroundOrigin !== null ? { backgroundOrigin: thread.backgroundOrigin } : {}),
      },
    });
    this.#warnOfMissingTools(thread, turn);
    return turn;
  }

  #warnOfMissingTools(thread: AcpThread, turn: AcpTurn): void {
    if (!thread.toolsMissingWarning) return;
    thread.toolsMissingWarning = false;
    this.emit("notification", {
      method: "warning",
      params: {
        threadId: thread.id,
        turnId: turn.id,
        message: sourceText("error.provider.acpToolsMissingInChat", { provider: this.#label }),
      },
    });
  }

  #listedModelId(id: string): string {
    if (this.options.encodesModelIds === "whole") return encodedModelId("", id);
    if (this.options.encodesModelIds === "afterProvider") return encodedAfterProvider(id);
    return id;
  }

  #requestedModel(params: unknown): string | null {
    const model = getString(params, "model");
    if (model === null) return null;
    if (this.options.encodesModelIds === "whole") return decodedModelId(model);
    if (this.options.encodesModelIds === "afterProvider") return providerModelValueAfterProvider(model);
    return model;
  }

  #offersLowerEffort(thread: AcpThread): boolean {
    const model = this.#models.find((candidate) => candidate.id === thread.currentModelId);
    if (!model?.reasoningEffortConfigurable) return false;
    const effort = listedEffort(thread.requestedEffort ?? model.defaultReasoningEffort, (level) =>
      model.supportedReasoningEfforts.includes(level),
    );
    if (!isReasoningEffort(effort)) return false;
    const rank = AGENT_REASONING_EFFORTS.indexOf(effort);
    return model.supportedReasoningEfforts.some(
      (level) => isReasoningEffort(level) && AGENT_REASONING_EFFORTS.indexOf(level) < rank,
    );
  }

  #requireServedModel(thread: AcpThread): void {
    const model = thread.currentModelId;
    if (!model || !this.options.servesModel) return;
    if (!this.options.servesModel(model, this)) {
      throw new Error(sourceText("error.agent.endpointRemoved"));
    }
  }

  readonly #consumePrompt = Effect.fn("AcpAgentClient.consumePrompt")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
    prompt: ContentBlock[],
    params: unknown,
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    let sentAt = 0;
    try {
      const waited = yield* this.#awaitMcpStartup(thread, turn);
      if (waited && (thread.activeTurn !== turn || turn.completing)) return;
      if (waited && turn.stopped) {
        if (turn.promptSent) {
          const handoff = getString(params, "handoff") ?? stoppedUnsentPrompts.get(thread.id)?.handoff;
          stoppedUnsentPrompts.set(thread.id, { blocks: prompt, handoff });
        }
        return yield* this.#completeTurn(thread, turn, "interrupted", null);
      }
      if (turn.promptSent) {
        stoppedUnsentPrompts.delete(thread.id);
        Deferred.doneUnsafe(turn.promptSent, Exit.void);
        turn.promptSent = null;
      }
      let promptedAgain = false;
      let unread = prompt;
      const send = () =>
        Effect.suspend(() => {
          sentAt = Date.now();
          if (!thread.mcpListed) thread.mcpListed = this.#toolsListedSince(thread.mcp, thread.mcpListedFrom);
          thread.mcpListedFrom = Math.min(thread.mcpListedFrom, sentAt);
          return this.#sendPrompt(thread, turn, unread, params);
        });
      let sent = yield* send();
      if (
        Result.isFailure(sent) &&
        thread.activeTurn === turn &&
        !turn.stopped &&
        (yield* this.#discardLostTurns(thread.id, sent.failure.cause)) &&
        this.#flavor.lostTurns?.unsent.test(failureText(sent.failure.cause)) &&
        thread.activeTurn === turn &&
        !turn.stopped
      )
        sent = yield* send();
      if (
        Result.isFailure(sent) &&
        this.#flavor.staleSession?.(sent.failure.cause, thread.id) &&
        this.#closesSessions &&
        this.#supportsSessionResume &&
        thread.activeTurn === turn &&
        !turn.stopped
      )
        sent = yield* this.#sendAfterStaleSession(thread, turn, params, send);
      if (Result.isFailure(sent) && this.#canRepeatWithoutLoopingApps(thread, turn, sent.failure.cause)) {
        const reopened = yield* this.#leaveOutLoopingApps(thread, turn, params);
        if (turnEnded(thread, turn)) sent = Result.succeed({ stopReason: "cancelled" });
        else if (reopened) {
          unread = [{ type: "text", text: REPEATED_REQUEST_NOTE }];
          sent = yield* send();
        }
      }
      if (Result.isFailure(sent) && this.#refusedStart(thread, turn, sent.failure.cause)) {
        const reopened = yield* this.#reopenAfterRefusedStart(thread, turn, params);
        if (turnEnded(thread, turn)) sent = Result.succeed({ stopReason: "cancelled" });
        else if (reopened) sent = yield* send();
      }
      let response = providerResult(sent);
      if (!thread.transport) this.#promptAnswered = true;
      while (providerResult(yield* Effect.result(this.#leaveOutFailedMcpServer(thread, turn, response, params))))
        response = providerResult(yield* send());
      if (thread.activeTurn !== turn || turn.completing) return;
      for (let left = ACP_DECLINE_CONTINUES; left > 0 && continuesAfterDecline(turn, response); left -= 1) {
        turn.declined = false;
        promptedAgain = true;
        this.#reportPromptUsage(thread, turn, response);
        response = providerResult(
          yield* this.#sendPrompt(thread, turn, [{ type: "text", text: DECLINED_ACTION_NOTE }], params),
        );
        if (thread.activeTurn !== turn || turn.completing) return;
      }
      if (
        turn.stallCancel !== null &&
        !turn.stopped &&
        (response.stopReason !== "end_turn" || turn.stallCancel === "waiting")
      )
        return;
      const cancelledUnstarted = () =>
        response.stopReason === "cancelled" && !turn.stopped && !turn.answered && turn.failureCause === null;
      if (cancelledUnstarted()) {
        this.#reportPromptUsage(thread, turn, response);
        turn.lastActivityAt = Date.now();
        response = providerResult(yield* send());
        if (thread.activeTurn !== turn || turn.completing) return;
        if (cancelledUnstarted() && !turn.answerOptional) {
          this.#reportPromptUsage(thread, turn, response);
          turn.failureCause = "cancelled";
          yield* this.#completeTurn(
            thread,
            turn,
            "failed",
            sourceText("error.agent.promptCancelled", { provider: this.#providerName(thread) }),
          );
          return;
        }
      }
      let staleWake = false;
      for (;;) {
        for (let steer = turn.steerReplies.shift(); steer; steer = turn.steerReplies.shift()) {
          promptedAgain = true;
          const run = this.#flavor.promptRun?.(response);
          if (run === undefined) this.#reportPromptUsage(thread, turn, response);
          const reply = yield* this.#steerReply(thread, turn, steer);
          if (run !== undefined && !(Result.isSuccess(reply) && this.#flavor.promptRun?.(reply.success) === run))
            this.#reportPromptUsage(thread, turn, response);
          if (thread.activeTurn !== turn || turn.completing) return;
          response = providerResult(reply);
        }
        const running: string = response.stopReason === "end_turn" && !staleWake ? this.#backgroundCommands(turn) : "";
        if (!running || this.#reportsCommandsLater(thread, turn)) break;
        if (turn.textToolCallAt === null) this.#completeWaitText(thread, turn);
        turn.ownReply = "none";
        turn.awaitingCommands = true;
        const wake = yield* this.#awaitSessionChange(thread, turn);
        turn.awaitingCommands = false;
        if (thread.activeTurn !== turn || turn.completing) return;
        if (wake === "steered") continue;
        if (wake === "none") break;
        if (wake === "replied") {
          staleWake = this.#backgroundCommands(turn) === running;
          promptedAgain = true;
          continue;
        }
        this.#settleAnswerMarker(thread, turn);
        this.#keepReplyDuringCommands(thread, turn);
        this.#reportPromptUsage(thread, turn, response);
        response = providerResult(
          yield* this.#sendPrompt(thread, turn, [{ type: "text", text: BACKGROUND_WAKE_NOTE }], params),
        );
        if (thread.activeTurn !== turn || turn.completing) return;
        turn.lastActivityAt = Date.now();
        staleWake = this.#backgroundCommands(turn) === running;
        promptedAgain = true;
      }
      if (this.#flavor.leadingTaggedThoughts) this.#releaseLeadingThought(thread, turn);
      this.#settleAnswerMarker(thread, turn);
      this.#reportPromptUsage(thread, turn, response);
      if (
        this.#flavor.holdsTurnWhileAsking &&
        response.stopReason === "end_turn" &&
        !turn.stopped &&
        turn.waitingOnUser > 0
      ) {
        const answered = Deferred.makeUnsafe<void>();
        turn.userAnswered = answered;
        yield* Deferred.await(answered);
        if (thread.activeTurn !== turn || turn.completing) return;
      }
      if (awaitsCompaction(turn) && !turn.stopped) {
        const compacted = compactedWithoutMarker(turn, response, thread.contextUsed);
        if (compacted) {
          thread.contextUsed = null;
          this.#compacted(thread);
        }
        yield* this.#completeTurn(thread, turn, compacted || turn.nothingToCompact ? "completed" : "failed", null);
        return;
      }
      const needsAnswer = response.stopReason === "end_turn" && !turn.answerOptional && !turn.stopped;
      if (
        needsAnswer &&
        this.#flavor.emptyReasonedReply?.test(turn.text.trim()) &&
        (turn.reasoned || (response.usage?.thoughtTokens ?? 0) > 0) &&
        !turn.providerError &&
        !turn.quietNoUpdate &&
        !turn.showedPlanOrCompaction &&
        turn.heldReplies.length === 0 &&
        turn.toolNames.size === 0 &&
        !thread.mcp.calledSince(sentAt) &&
        !this.#openBotToolsDropped(thread)
      ) {
        const notice = this.#flavor.emptyAnswerFailure?.({ ...turn, reasoned: true }, this.#label) ?? "";
        const verdict = this.options.judgeUnfinishedReply?.(thread.id, turn.id, turn.text.trim(), notice) ?? "fail";
        if (verdict !== "keep") {
          turn.reasoned = true;
          turn.receivedOutput = false;
          const item = { id: turn.itemId, type: "agentMessage", phase: "commentary", text: "" } satisfies ThreadItem;
          this.emit("notification", {
            method: "item/completed",
            params: { threadId: thread.id, turnId: turn.id, item },
          });
          this.#endMessage(turn);
        }
        if (verdict === "check") {
          this.#estimateContext(thread, turn, response);
          yield* this.#completeTurn(thread, turn, "completed", null);
          return;
        }
      }
      const emptyAnswerFailure =
        needsAnswer && !turn.receivedOutput ? (this.#flavor.emptyAnswerFailure?.(turn, this.#label) ?? null) : null;
      if (emptyAnswerFailure !== null) {
        const reported = this.options.diagnoseTurnFailure
          ? yield* this.options.diagnoseTurnFailure(thread.id, sentAt)
          : null;
        if (thread.activeTurn !== turn || turn.completing) return;
        const savedSignInCheck =
          !reported || reported.causeCode === "authentication" ? this.options.savedSignInCheck : undefined;
        const refusal =
          savedSignInCheck && !turn.stopped
            ? yield* savedSignInCheck.refusedAfterEmptyAnswer(thread.currentModelId)
            : null;
        if (thread.activeTurn !== turn || turn.completing) return;
        if (turn.stopped) {
          yield* this.#completeTurn(thread, turn, "interrupted", null);
          return;
        }
        if (refusal !== null) {
          logger.warn("An ACP agent's server refused its saved sign-in.", { provider: this.provider, refusal });
          turn.failureCause = "authentication";
          yield* this.#completeTurn(thread, turn, "failed", this.options.signInMessage);
          if (refusal === "turn") return;
          this.#signedIn = false;
          yield* this.#endAgentProcess(this.options.signInMessage);
          return;
        }
        if (!turn.allowEmptyTaskUpdate || reported) {
          turn.failureCause = reported?.causeCode ?? "empty_answer";
          yield* this.#completeTurn(thread, turn, "failed", reported?.message ?? emptyAnswerFailure);
          return;
        }
      }
      const sdkHarness = this.#flavor.sdkHarness;
      const textToolCallAt = turn.textToolCallAt;
      if (
        sdkHarness &&
        !turn.providerError &&
        !turn.stopped &&
        response.stopReason === "end_turn" &&
        turn.sdkFailureAt === null &&
        textToolCallAt !== null &&
        sdkHarness.textToolCall?.whole.test(turn.text.slice(textToolCallAt))
      ) {
        if (!turn.answerOptional) {
          turn.failureCause = "empty_answer";
          turn.providerError = sourceText("error.provider.acpNoAnswer", { provider: this.#label });
        }
      } else if (sdkHarness && !turn.providerError && !turn.stopped && response.stopReason === "end_turn") {
        if (turn.retryNotices) {
          turn.sdkFailureAt ??= turn.text.length;
          turn.text += turn.retryNotices;
          turn.retryNotices = "";
        }
        const failureAt = turn.sdkFailureAt ?? (sdkHarness.answerIsFailure.test(turn.text) ? 0 : null);
        const failure = failureAt === null ? "" : turn.text.slice(failureAt).trim();
        if (failureAt !== null) {
          this.#noteSdkFailure(thread, turn, sdkHarness, failureAt, failure);
        }
      }
      if (!turn.providerError && !turn.stopped && response.stopReason === "end_turn") {
        this.#dropStreamedCopy(turn);
        const reported = this.#flavor.failureFromReply?.(turn.text, response, (text) => this.#redact(text));
        if (reported) {
          turn.text = "";
          turn.failureCause = reported.causeCode;
          turn.providerError = reported.message;
        }
      }
      if (!thread.mcpListed) thread.mcpListed = thread.mcp.calledSince(sentAt);
      if (
        !promptedAgain &&
        !turn.wake &&
        !turn.providerError &&
        !turn.stopped &&
        response.stopReason === "end_turn" &&
        (!thread.mcpListed || this.#openBotToolsDropped(thread))
      ) {
        turn.failureCause = "unknown";
        turn.providerError = sourceText("error.provider.acpToolsNotLoaded", { provider: this.#label });
        if (thread.mcpDropped || !this.#toolsListedSince(thread.mcp, thread.mcpListedFrom)) thread.needsResume = true;
        logger.warn("An ACP agent ran a message without OpenBot's tools.", {
          provider: this.provider,
          version: this.#initialization?.agentInfo?.version ?? null,
          listed: thread.mcpListed,
          dropped: thread.mcpDropped,
          bridge: thread.mcp.trace(thread.mcpSentAt),
        });
      }
      const toolsUnreached = this.#flavor.openBotToolsUnreached;
      if (
        toolsUnreached &&
        !promptedAgain &&
        !turn.wake &&
        !turn.providerError &&
        !turn.stopped &&
        response.stopReason === "end_turn" &&
        thread.mcp.servers.length > 0 &&
        !this.#openedWithoutMcp(thread) &&
        thread.mcp.reachedNone() &&
        this.#firstToolsUnreached(thread)
      ) {
        logger.warn("A custom ACP agent finished a message and never reached OpenBot's tools.", {
          provider: this.provider,
          bridge: thread.mcp.trace(thread.mcpSentAt),
        });
        this.emit("notification", {
          method: "warning",
          params: { threadId: thread.id, turnId: turn.id, message: toolsUnreached(this.#label) },
        });
      }
      const textToolCallFailure =
        !turn.providerError && !turn.stopped && !turn.answerOptional && response.stopReason === "end_turn"
          ? (this.#flavor.textToolCallFailure?.(turn.text, ranTool(turn)) ?? null)
          : null;
      if (textToolCallFailure !== null && this.options.endsQuietWithCallText?.(thread.id, turn.id, turn.text)) {
        turn.quietCallText = true;
      } else if (textToolCallFailure !== null) {
        turn.failureCause = "empty_answer";
        turn.providerError = textToolCallFailure;
        this.#cleanReply(turn, this.#flavor.withoutToolCallEnding);
      }
      const status =
        turn.stoppedAtUsageLimit && !turn.stopped
          ? "failed"
          : turn.stopped || response.stopReason === "cancelled"
            ? "interrupted"
            : response.stopReason === "end_turn"
              ? turn.providerError
                ? "failed"
                : "completed"
              : "failed";
      if (status === "completed") this.#estimateContext(thread, turn, response);
      yield* this.#completeTurn(
        thread,
        turn,
        status,
        status === "failed" ? (turn.providerError ?? response.stopReason) : null,
      );
      if (turn.signInLost)
        yield* this.#endAgentProcess(sourceText("error.provider.acpSignInLost", { provider: this.#label }));
    } catch (error) {
      if (turn.stallCancel !== null && !turn.stopped) return;
      if (turn.stoppedAtUsageLimit && !turn.stopped) {
        yield* this.#completeTurn(thread, turn, "failed", usageLimitFailure(turn));
        return;
      }
      const transport = thread.transport;
      if (!turn.handedOver && this.#cutAnswer(thread, turn))
        yield* (transport ?? this.#transport).awaitExitAfterClose(error);
      else if (!transport) yield* this.#transport.awaitScopedExitAfterClose(error);
      if (turn.handedOver && !turn.stopped) return;
      const lost = !turn.stopped && this.#flavor.serverLost?.(error) === true;
      const serverLost = lost && !transport;
      const failure = turn.stopped
        ? error
        : serverLost
          ? yield* this.#transport
              .explainEnd(error, this.#transport.ended, "serverLost")
              .pipe(Effect.catch(() => Effect.succeed(error)))
          : transport
            ? transport.explainClose(
                (yield* this.#explainSessionEnd(transport, error, lost ? "serverLost" : "request")).cause,
                this.#providerLost,
              )
            : this.#transport.explainClose(error, this.#providerLost);
      if (lost && failure instanceof AgentProcessExitError) {
        if (!transport) return;
        if (this.#othersBusy(thread.id, false)) {
          yield* this.#completeTurn(thread, turn, "failed", error);
          return;
        }
        yield* this.#endAgentProcess(failure.message);
        return;
      }
      if (!turn.stopped && this.options.diagnoseTurnFailure && failure instanceof RequestError) {
        const reported = yield* this.options.diagnoseTurnFailure(thread.id, sentAt, failure.code);
        if (thread.activeTurn !== turn || turn.completing) return;
        if (reported && !turn.stopped) {
          turn.failureCause = reported.causeCode;
          yield* this.#completeTurn(thread, turn, "failed", reported.message);
          return;
        }
      }
      if (!turn.stopped && this.#flavor.emptyAnswerError?.test(failureText(failure))) {
        if (turn.answerOptional || (turn.allowEmptyTaskUpdate && !turn.providerError)) {
          yield* this.#completeTurn(thread, turn, "completed", null);
          return;
        }
        if (turn.receivedOutput) {
          yield* this.#completeTurn(thread, turn, turn.providerError ? "failed" : "completed", turn.providerError);
          return;
        }
        turn.failureCause = "empty_answer";
        yield* this.#completeTurn(
          thread,
          turn,
          "failed",
          sourceText("error.provider.acpNoAnswer", { provider: this.#label }),
        );
        return;
      }
      if (!turn.stopped && transport && this.#flavor.refusesUntilRestart?.(failure)) thread.needsResume = true;
      yield* this.#completeTurn(thread, turn, turn.stopped ? "interrupted" : "failed", turn.stopped ? null : failure);
      if (!turn.stopped && !transport) {
        if (this.#flavor.refusesUntilRestart?.(failure))
          yield* this.#endFailingProcess(
            thread.id,
            sourceText("error.provider.acpRefusedUntilRestart", { provider: this.#label }),
            true,
          );
        else if (this.#flavor.lostServerUntilRestart?.(failure))
          yield* this.#endFailingProcess(thread.id, this.#serverLostEnd(), false);
      }
    }
  });

  #cutAnswer(thread: AcpThread, turn: AcpTurn): boolean {
    return (
      turn.continuesWhenCut &&
      (!thread.transport || this.#separatesFolderChats || this.#flavor.continuesCutSessionProcess === true) &&
      !turn.stopped &&
      turn.textToolCallAt === null &&
      turn.sdkFailureAt === null &&
      turn.unreadSteers.size === 0 &&
      turn.text.trim() !== ""
    );
  }

  handOverCutAnswers(): void {
    if (this.#providerLost) return;
    this.#providerLost = true;
    for (const id of this.#threads.ids()) {
      const thread = this.#threads.get(id);
      const turn = thread?.activeTurn;
      if (!thread || !turn) continue;
      this.#settleAnswerMarker(thread, turn);
      if (!this.#cutAnswer(thread, turn)) continue;
      turn.handedOver = true;
      if (!this.#flavor.streamAnswerBeforePromptReturns) this.#showAnswerText(thread, turn, turn.text, true);
    }
  }

  #showAnswerText(thread: AcpThread, turn: AcpTurn, delta: string, starts: boolean): void {
    if (starts)
      this.emit("notification", {
        method: "item/started",
        params: {
          threadId: thread.id,
          turnId: turn.id,
          item: { id: turn.itemId, type: "agentMessage", phase: "final_answer" },
        },
      });
    this.emit("notification", {
      method: "item/agentMessage/delta",
      params: { threadId: thread.id, turnId: turn.id, itemId: turn.itemId, delta },
    });
  }

  #othersBusy(threadId: string, answeredFirst: boolean, whileOpening = false): boolean {
    return (
      (answeredFirst && !this.#promptAnswered) ||
      [...this.#startingThreads.keys()].some((id) => !whileOpening || id !== threadId) ||
      [...this.#openingTurns.keys()].some((id) => id !== threadId) ||
      [...this.#threads.ids()].some((id) => {
        const thread = id === threadId ? undefined : this.#threads.get(id);
        return thread !== undefined && (thread.activeTurn !== null || this.#holdsPrompt(thread));
      })
    );
  }

  #endFailingProcess(
    threadId: string,
    message: string,
    answeredFirst: boolean,
    whileOpening = false,
  ): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.#othersBusy(threadId, answeredFirst, whileOpening)) return Effect.void;
      this.#promptAnswered = false;
      return this.#endAgentProcess(message);
    });
  }

  #refuseBusySession(threadId: string): Effect.Effect<never, ProviderClientOperationError> {
    return this.#endProcessIfStopStaysBusy(threadId).pipe(
      Effect.andThen(providerFailure(new ProviderSessionBusyError(this.#label))),
    );
  }

  #endProcessIfStopStaysBusy(threadId: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      const stopped = this.#stoppedBusySessions.get(threadId);
      if (!stopped || this.#threads.get(threadId)?.transport) return Effect.void;
      stopped.refusals += 1;
      if (
        stopped.refusals < ACP_STOPPED_BUSY_RESTART_REFUSALS ||
        Date.now() - stopped.stoppedAt < ACP_STOPPED_BUSY_RESTART_MS
      )
        return Effect.void;
      logger.warn("An ACP agent stayed busy after a stopped turn. OpenBot ends its process when no other work runs.", {
        provider: this.provider,
        refusals: stopped.refusals,
      });
      if (this.options.siblingsWork?.()) return Effect.void;
      return this.#endFailingProcess(
        threadId,
        sourceText("error.provider.acpStopUnfinished", { provider: this.#label }),
        false,
        true,
      );
    });
  }

  #serverLostEnd(): string {
    return sourceText("error.provider.acpServerLostEnded", { provider: this.#label });
  }

  #reportPromptUsage(thread: AcpThread, turn: AcpTurn, response: PromptResponse): void {
    const usage = this.#flavor.promptUsage ? this.#flavor.promptUsage(response) : response.usage;
    if (!usage) {
      if (turn.compactionRequested || turn.contextCompacted) this.#reportStoredTurnUsage(thread, turn);
      return;
    }
    const previous = thread.bookedTotals;
    const totals = previous && (this.options.storedSessionTotals?.(thread.id) ?? null);
    thread.bookedTotals = previous && totals && totals.totalTokens > previous.totalTokens ? totals : null;
    if (previous && thread.bookedTotals) {
      this.#emitUsage(thread, turn, thread.bookedTotals, turn.reportedCost, previous);
      return;
    }
    const stored = this.#storedTurnUsage(thread, turn);
    if (!stored) thread.lastBookedRequestAt = Date.now();
    const sameReply = stored !== null && stored.replyTokens === response.usage?.totalTokens;
    const cost = Math.max(turn.reportedCost ?? 0, stored?.sessionCost ?? 0) || turn.reportedCost;
    this.#emitUsage(thread, turn, sameReply ? stored.usage : usage, cost, null, stored?.subagentUsage);
  }

  #estimateContext(thread: AcpThread, turn: AcpTurn, { usage }: PromptResponse): void {
    const estimate = this.#flavor.estimatedContext;
    if (!estimate || !usage || !this.#agentOlderThan(estimate.agentBefore)) return;
    if (turn.compactionRequested || thread.reportedWindow?.model === thread.currentModelId) return;
    const totalTokens = usage.inputTokens + (usage.cachedReadTokens ?? 0) + (usage.cachedWriteTokens ?? 0);
    if (!Number.isFinite(totalTokens) || totalTokens <= 0) return;
    const savedWindow = this.contextWindow(thread.id);
    const outgrown = savedWindow === null && totalTokens > estimate.windowTokens;
    this.emit("notification", {
      method: "thread/tokenUsage/updated",
      params: {
        threadId: thread.id,
        tokenUsage: {
          last: { totalTokens: outgrown ? null : totalTokens },
          modelContextWindow: savedWindow ?? estimate.windowTokens,
          estimated: true,
          ...(savedWindow === null ? { windowAssumed: true } : {}),
        },
      },
    });
  }

  #storedTurnUsage(thread: AcpThread, turn: AcpTurn): AcpStoredTurnUsage | null {
    const unbooked = turn.unprompted ? thread.lastBookedRequestAt : turn.usageReportedAt;
    const since = unbooked === null ? Math.floor(turn.startedAt * 1_000) : unbooked + 1;
    const stored = this.options.storedTurnUsage?.(thread.id, since) ?? null;
    if (stored) thread.lastBookedRequestAt = stored.lastRequestAt;
    return stored;
  }

  #reportStoredTurnUsage(thread: AcpThread, turn: AcpTurn): void {
    const stored = this.#storedTurnUsage(thread, turn);
    if (stored) this.#emitUsage(thread, turn, stored.usage, stored.sessionCost, null, stored.subagentUsage);
  }

  #emitUsage(
    thread: AcpThread,
    turn: AcpTurn,
    usage: DynamicRecord | AcpSessionTotals | NonNullable<PromptResponse["usage"]>,
    cost: number | null,
    previousUsage: AcpSessionTotals | null = null,
    storedSubagentUsage: readonly object[] = [],
  ): void {
    turn.usageReportedAt = Date.now();
    const subagentUsage = this.#flavor.subagentUsage?.(this.options.argv, thread.id) ?? storedSubagentUsage;
    this.emit("notification", {
      method: "openbot/usage",
      params: {
        threadId: thread.id,
        turnId: turn.id,
        promptId: randomUUID(),
        usage,
        ...(previousUsage === null ? {} : { previousUsage }),
        ...(subagentUsage.length === 0 ? {} : { subagentUsage }),
        ...(cost === null ? {} : { cost }),
      },
    });
  }

  #backgroundCommands(turn: AcpTurn): string {
    return this.#backgroundCommandIds(turn).join("\n");
  }

  #reportsCommandsLater(thread: AcpThread, turn: AcpTurn): boolean {
    return thread.wakesAfterCommands || turn.channelResultPosted;
  }

  #waitsForCommands(turn: AcpTurn): boolean {
    return !turn.quietNoUpdate && this.#mayLeaveCommands(turn);
  }

  #mayLeaveCommands(turn: AcpTurn): boolean {
    const failed =
      turn.providerError !== null ||
      turn.sdkFailureAt !== null ||
      this.#flavor.sdkHarness?.answerIsFailure.test(turn.text) === true;
    return this.#flavor.wakesAfterPromptEnds === true && this.#steersByPrompt && !turn.stopped && !failed;
  }

  #backgroundCommandIds(turn: AcpTurn): string[] {
    return this.#waitsForCommands(turn) ? this.#openCommandIds(turn) : [];
  }

  #openCommandIds(turn: AcpTurn): string[] {
    const ids: string[] = [];
    for (const [id, item] of turn.toolItems) {
      if (item.toolKind !== "execute" || item.status !== "in_progress") continue;
      if (isRecord(item.arguments) && item.arguments.IsDaemon === true) continue;
      ids.push(id);
    }
    return ids;
  }

  #leftOpenAtTurnEnd(item: ThreadItem): boolean {
    const input = item.arguments;
    if (item.toolKind === "execute" || item.id === undefined) return false;
    if (isRecord(input) && (input.run_in_background === true || input.background === true)) return false;
    if (subagentFor(this.#subagents, item.id)?.background === true) return false;
    return this.#flavor.unsentTaskTurns?.startsTask(item.id, input) !== true;
  }

  readonly #awaitSessionChange = Effect.fn("AcpAgentClient.awaitSessionChange")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
  ) {
    const until = Date.now() + ACP_BACKGROUND_WATCH_MS;
    let before: string | undefined;
    let changedAt: number | null = null;
    while (Date.now() < until) {
      yield* Effect.sleep(ACP_BACKGROUND_POLL_MS);
      if (thread.activeTurn !== turn || turn.completing || turn.stopped) return "none";
      if (turn.steerUndecided) continue;
      if (turn.steerReplies.length > 0) return "steered";
      if (turn.ownReply !== "none") {
        if (!ownReplyQuiet(turn, this.#openPromptGoesOn(thread, turn))) continue;
        if (turn.ownReply !== "reported") return "replied";
        if (thread.promptsOutlivingTurn === 0) return "changed";
        if (this.#earlierCommandRuns(thread)) return "replied";
        continue;
      }
      if (changedAt !== null) {
        if (Date.now() - changedAt >= ACP_OWN_REPLY_WAIT_MS) return "changed";
        continue;
      }
      const read = yield* Effect.result(this.#sessionUpdatedAt(thread));
      if (Result.isFailure(read)) continue;
      if (read.success === null) return "none";
      if (before !== undefined && read.success !== before) changedAt = Date.now();
      before = read.success;
    }
    return "none";
  });

  readonly #steerSession = Effect.fn("AcpAgentClient.steerSession")(function* (
    this: AcpAgentClient,
    steer: NonNullable<AcpProviderOptions["steer"]>,
    thread: AcpThread,
    turn: AcpTurn,
    messageId: string | null,
    blocks: ContentBlock[],
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    if (messageId !== null) turn.unreadSteers.set(messageId, false);
    const openReplyId = openReplyMessageId(turn);
    const replyWasIdle = thread.replyIdle !== null;
    thread.replyIdle = null;
    const sent = yield* Effect.exit(
      steer(this.#sessionConnection(thread), { sessionId: thread.id, messageId, blocks }),
    );
    if (Exit.isFailure(sent)) {
      if (replyWasIdle && thread.replyIdle === null) this.#endReplyWhenIdle(thread);
      if (messageId !== null) turn.unreadSteers.delete(messageId);
      return yield* Effect.failCause(sent.cause);
    }
    if (thread.activeTurn !== turn || turn.completing)
      return yield* providerFailure(new Error(sourceText("error.backend.steerTurnChanged")));
    if (openReplyId !== null && openReplyId === openReplyMessageId(turn)) turn.steeredReplyId = openReplyId;
    if (messageId !== null) turn.unreadSteers.set(messageId, true);
    turn.steered = true;
  });

  #trackedSteerByPrompt(
    thread: AcpThread,
    turn: AcpTurn,
    prompt: ContentBlock[],
    userSteer: boolean,
    messageId: string | null,
  ): Effect.Effect<void, ProviderClientOperationError> {
    if (messageId === null) return this.#steerByPrompt(thread, turn, prompt, userSteer, null);
    const steers = turn.unansweredPromptSteers;
    return Effect.suspend(() => {
      const steer: AcpPromptSteer = { accepted: false, earlierPrompt: openSteeredPrompt(thread, turn) };
      steers.set(messageId, steer);
      const answered = () => {
        if ([...steers.keys()].at(-1) === messageId) steers.clear();
      };
      return this.#steerByPrompt(thread, turn, prompt, userSteer, messageId, answered).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            steer.accepted = true;
          }),
        ),
        Effect.tapCause(() => Effect.sync(() => steers.delete(messageId))),
      );
    });
  }

  #noteSdkFailure(
    thread: AcpThread,
    turn: AcpTurn,
    sdkHarness: NonNullable<AcpFlavor["sdkHarness"]>,
    failureAt: number,
    failure: string,
  ): void {
    const answer = failure || turn.text.trim();
    const logged = sdkHarness.loggedFailure?.(answer, this.options.argv, thread.id, this.#chatProcess(thread)) ?? null;
    if (logged) this.emit("diagnostic", this.#redact(logged));
    const detail = logged ?? answer;
    turn.text = failure ? turn.text.slice(0, failureAt) : "";
    if (!ignoreEmptyAnswer(turn, sdkHarness.emptyOutputFailure, detail)) {
      turn.accountLink = sdkHarness.accountLink?.(detail, this.options.argv, thread.id) ?? null;
      turn.accountVerification = turn.accountLink !== null || sdkHarness.accountVerification?.test(detail) === true;
      const rawCause = classifyFailure(detail);
      const accountRefused = turn.accountVerification || sdkHarness.accountDisabled?.test(detail) === true;
      turn.failureCause = accountRefused
        ? "authentication"
        : rawCause === "unknown"
          ? (sdkHarness.fallbackCause?.(
              detail,
              failureAt > 0 || turn.reasoned || turn.toolNames.size > 0 || this.#answeredOnModel(thread),
            ) ?? rawCause)
          : rawCause;
      const loadFailure = this.#mcpLoadFailureMessage(thread, detail);
      turn.providerForbidden = loadFailure === null && isForbiddenReply(detail);
      turn.providerError = loadFailure ?? this.options.savedKeyLimitMessage?.(detail) ?? sdkHarness.turnFailure(detail);
      if (!logged && !loadFailure && !turn.providerError.includes(detail))
        this.emit("diagnostic", this.#redact(`${this.#label} turn failed: ${detail}`));
      turn.sessionLost = sdkHarness.sessionLost?.test(detail) === true;
    }
  }

  readonly #steerReply = Effect.fn("AcpAgentClient.steerReply")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
    steer: AcpTurn["steerReplies"][number],
  ): Effect.fn.Return<Result.Result<PromptResponse, ProviderClientOperationError>> {
    const reply = yield* Effect.raceFirst(Deferred.await(steer), this.#runFailed(thread, turn));
    if (reply !== null) return reply;
    logger.warn("An ACP agent left a steer prompt open after its run failed. OpenBot ends the turn.", {
      provider: this.provider,
    });
    turn.failedRunOpen = true;
    for (const messageId of unansweredPromptSteerIds(turn)) turn.unreadSteers.set(messageId, true);
    yield* this.#cancelSession(thread).pipe(Effect.timeoutOption(ACP_STOP_GRACE_MS), Effect.ignore);
    const closed = yield* Deferred.await(steer).pipe(Effect.timeoutOption(ACP_STOP_GRACE_MS));
    if (Option.isNone(closed)) thread.needsResume = true;
    return Result.succeed({ stopReason: "end_turn" });
  });

  readonly #runFailed = Effect.fn("AcpAgentClient.runFailed")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
  ) {
    for (;;) {
      yield* Effect.sleep(ACP_FAILED_RUN_CHECK_MS);
      if (turnEnded(thread, turn)) return yield* Effect.never;
      if (turn.runFailure === null || Date.now() - turn.runFailure.at < ACP_FAILED_RUN_QUIET_MS) continue;
      if (turn.stoppedAtUsageLimit || turn.toolItems.size > 0 || turn.waitingOnUser > 0) continue;
      if (turn.openbotToolCalls > 0 || (thread.workHold?.commands.size ?? 0) > 0) continue;
      if (thread.subagentsMayRun || this.#selfWakesStarted(turn) > 0) continue;
      return null;
    }
  });

  #reportSteersUnreadAtExit(): void {
    for (const id of this.#threads.ids()) {
      const turn = this.#threads.get(id)?.activeTurn;
      if (!turn || turn.stopped || turn.completing) continue;
      const unreadSteers = [
        ...[...turn.unreadSteers].flatMap(([messageId, accepted]) => (accepted ? [messageId] : [])),
        ...unansweredPromptSteerIds(turn),
      ];
      if (unreadSteers.length === 0) continue;
      turn.unreadSteers.clear();
      turn.unansweredPromptSteers.clear();
      this.emit("notification", {
        method: "openbot/unread-steers",
        params: { threadId: id, turnId: turn.id, unreadSteers },
      });
    }
  }

  readonly #steerByPrompt = Effect.fn("AcpAgentClient.steerByPrompt")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
    prompt: ContentBlock[],
    userSteer: boolean,
    messageId: string | null,
    answered: () => void = () => {},
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    if (
      thread.activeTurn !== turn ||
      turn.stopped ||
      turn.completing ||
      turn.stoppedAtUsageLimit ||
      turn.waitingOnUser > 0
    )
      return yield* providerFailure(new Error(sourceText("error.backend.steerTurnChanged")));
    const open = openSteeredPrompt(thread, turn);
    const ownReplyEnded = turn.awaitingCommands && turn.ownReply === "ended";
    const running = userSteer ? this.#backgroundCommandIds(turn) : [];
    if (running.length > 0 && thread.responseEndedAt !== null && !turn.text.trim())
      this.#keepReplyDuringCommands(thread, turn);
    const { openPrompt, replyEnd, lastActivityAt, replyDuringCommands } = turn;
    if (running.length) prompt.unshift({ type: "text", text: geminiCommandSteerNote(running.length) });
    const reply = Deferred.makeUnsafe<Result.Result<PromptResponse, ProviderClientOperationError>>();
    turn.continuesWhenCut = false;
    turn.runFailure = null;
    turn.steerReplies.push(reply);
    if (running.length > 0)
      turn.replyDuringCommands = { commands: new Set(running), lastNote: null, textOpenAtEnd: false };
    if (messageId !== null && this.#responseInProgress(thread, turn)) this.#noteSteerAfterResponse(turn, messageId);
    yield* Effect.forkIn(
      this.#turnPrompt(thread, turn, prompt, running.length > 0).pipe(
        Effect.tap((result) => Effect.sync(() => Result.isSuccess(result) && answered())),
        Effect.flatMap((result) => Deferred.succeed(reply, result)),
      ),
      this.#scope,
      { startImmediately: true },
    );
    if (this.#flavor.steerByPromptSince === undefined || !open || Deferred.isDoneUnsafe(open)) return;
    turn.steerUndecided = true;
    const first = yield* Effect.raceFirst(
      Effect.raceFirst(Deferred.await(reply), Deferred.await(open).pipe(Effect.as("taken" as const))),
      Effect.sleep(ACP_STEER_ANSWER_MS).pipe(Effect.as(null)),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          turn.steerUndecided = false;
        }),
      ),
    );
    if (first === "taken") {
      if (thread.activeTurn !== turn || turn.completing) return;
      turn.replyEnd = null;
      if (turn.replyStreaming && !ownReplyEnded) turn.steerCut = "pending";
      else this.#closeReplyBeforeSteer(thread, turn);
      return;
    }
    if (first === null || Result.isSuccess(first)) return;
    const index = turn.steerReplies.indexOf(reply);
    if (index >= 0) turn.steerReplies.splice(index, 1);
    turn.lastPrompt = open;
    turn.openPrompt = openPrompt;
    if (replyEnd !== null && turn.lastActivityAt === lastActivityAt) this.#noteReplyEnd(thread, turn);
    turn.commandReplyPending = false;
    turn.replyDuringCommands = replyDuringCommands;
    this.#forgetSteerAfterResponse(turn, messageId);
    logger.warn("An ACP agent refused a steer prompt. The message waits in the queue.", {
      provider: this.provider,
      cause: this.#redact(failureText(first.failure.cause)),
    });
    return yield* providerFailure(new Error(sourceText("error.backend.steerTurnChanged")));
  });

  #responseInProgress(thread: AcpThread, turn: AcpTurn): boolean {
    if (!this.#flavor.usageUpdatePerResponse || thread.responseEndedAt !== null) return false;
    return [...turn.toolItems].every(
      ([id, item]) => this.#flavor.subagentToolCallId?.test(id) === true || this.#leftInBackground(turn, id, item),
    );
  }

  #noteSteerAfterResponse(turn: AcpTurn, messageId: string): void {
    if (!isUuidV4(messageId)) return;
    turn.steersAfterResponse = { ids: [...(turn.steersAfterResponse?.ids ?? []), messageId], ended: false };
    this.#markEmptyNote(turn);
  }

  #forgetSteerAfterResponse(turn: AcpTurn, messageId: string | null): void {
    const steers = turn.steersAfterResponse;
    if (steers === null) return;
    const ids = steers.ids.filter((id) => id !== messageId);
    turn.steersAfterResponse = ids.length > 0 ? { ...steers, ids } : null;
    this.#markEmptyNote(turn);
  }

  #noteSteersRead(thread: AcpThread, turn: AcpTurn, update: SessionUpdate): void {
    const steers = turn.steersAfterResponse;
    if (steers === null) return;
    if (update.sessionUpdate === "tool_call") {
      if (this.#flavor.subagentToolCallId?.test(update.toolCallId)) return;
      turn.steersAfterResponse = null;
      this.#markEmptyNote(turn);
      return;
    }
    if (update.sessionUpdate !== "agent_message_chunk" && update.sessionUpdate !== "agent_thought_chunk") return;
    const messageId = contentMessageId(update);
    const unknownEnd = update.sessionUpdate === "agent_message_chunk" && messageId === null;
    if (!unknownEnd) {
      const text = update.content.type === "text" ? update.content.text.trim() : "";
      if (!steers.ended || !text || (messageId !== null && messageId === turn.textMessageId)) return;
    }
    turn.steersAfterResponse = null;
    if (turn.text.trim() && !unknownEnd) this.#closeReplyBeforeSteer(thread, turn);
    this.#markEmptyNote(turn);
  }

  #markEmptyNote(turn: AcpTurn): void {
    if (!turn.text) turn.itemId = acpNoteIdBeforeSteers(turn.itemId, turn.steersAfterResponse?.ids ?? []);
  }

  #turnPrompt(
    thread: AcpThread,
    turn: AcpTurn,
    prompt: ContentBlock[],
    commandReplyPending = false,
  ): Effect.Effect<Result.Result<PromptResponse, ProviderClientOperationError>> {
    return Effect.suspend(() => {
      const answered = Deferred.makeUnsafe<void>();
      const open: AcpOpenPrompt = {
        replied: Deferred.makeUnsafe<void>(),
        answered: Deferred.makeUnsafe<void>(),
        outlivesTurn: false,
      };
      turn.commandReplyPending = commandReplyPending;
      turn.lastPrompt = answered;
      turn.openPrompt = open;
      turn.replyEnd = null;
      thread.replyIdle = null;
      thread.responseEndedAt = null;
      thread.bookedTotals ??= this.options.storedSessionTotals?.(thread.id) ?? null;
      const answer = providerCall(() =>
        this.#trackedPrompt(
          thread,
          turn,
          open,
          this.#sessionConnection(thread).prompt({ sessionId: thread.id, prompt }),
        ),
      ).pipe(Effect.result);
      const reply = Deferred.await(open.replied).pipe(
        Effect.map(() => Result.succeed({ stopReason: "end_turn" } satisfies PromptResponse)),
      );
      return Effect.raceFirst(answer, reply).pipe(Effect.ensuring(Deferred.succeed(answered, undefined)));
    });
  }

  #trackedPrompt(
    thread: AcpThread,
    turn: AcpTurn,
    open: AcpOpenPrompt,
    request: Promise<PromptResponse>,
  ): Promise<PromptResponse> {
    thread.openPrompts += 1;
    const settle = (failure: unknown) => {
      thread.openPrompts -= 1;
      Deferred.doneUnsafe(open.answered, Exit.void);
      if (!open.outlivesTurn) return;
      thread.promptsOutlivingTurn -= 1;
      this.#settleLatePrompt(thread, failure);
    };
    request.then((response) => {
      if (open.outlivesTurn) this.#reportPromptUsage(thread, turn, response);
      const ended = response.stopReason === "end_turn" || response.stopReason === "cancelled";
      settle(ended ? null : response.stopReason);
    }, settle);
    return request;
  }

  #settleLatePrompt(thread: AcpThread, failure: unknown): void {
    if (this.#threads.get(thread.id) !== thread) return;
    if (this.#flavor.sessionWork) {
      this.#heldPromptEnded(thread);
      return;
    }
    const active = thread.activeTurn;
    if (active) {
      if (!active.awaitingCommands || active.ownReply === "none") return;
      if (failure === null) active.ownReply = "ended";
      else if (isString(failure) || failure instanceof RequestError)
        Effect.runFork(this.#completeTurn(thread, active, "failed", failure).pipe(Effect.forkIn(this.#scope)));
      return;
    }
    const wake = this.#selfWakes.get(thread);
    if (!wake?.commands || this.#earlierCommandRuns(thread)) return;
    this.#selfWakes.delete(thread);
    this.#showCommandWait(thread, false);
  }

  #noteReplyEnd(thread: AcpThread, turn: AcpTurn, settleMs = ACP_OWN_REPLY_SETTLE_MS): void {
    if (turn.openPrompt === null) return;
    const end = Symbol("reply end");
    turn.replyEnd = end;
    const settle = Effect.sync(() => {
      const open = turn.openPrompt;
      if (turn.replyEnd !== end || open === null || !this.#onlyCommandsHoldPrompt(thread, turn)) return;
      this.#letPromptOutliveTurn(thread, open);
    });
    Effect.runFork(Effect.sleep(settleMs).pipe(Effect.andThen(settle), Effect.forkIn(this.#scope)));
  }

  #letPromptOutliveTurn(thread: AcpThread, open: AcpOpenPrompt): void {
    open.outlivesTurn = true;
    thread.promptsOutlivingTurn += 1;
    thread.promptHeldSince = Date.now();
    thread.outlivingPrompt = open.answered;
    Deferred.doneUnsafe(open.replied, Exit.void);
    if (this.#flavor.sessionWork)
      Effect.runFork(this.#releaseAfterHeldPrompt(thread, open).pipe(Effect.forkIn(this.#scope)));
  }

  readonly #releaseAfterHeldPrompt = Effect.fn("AcpAgentClient.releaseAfterHeldPrompt")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    open: AcpOpenPrompt,
  ) {
    const answered = yield* Deferred.await(open.answered).pipe(
      Effect.timeoutOption(ACP_WORK_HOLD_MAX_MS + ACP_REPLY_IDLE_SETTLE_MS),
    );
    if (Option.isSome(answered) || this.#threads.get(thread.id) !== thread || thread.activeTurn) return;
    yield* this.#threads.markIdle(thread);
  });

  #holdsPrompt(thread: AcpThread): boolean {
    return this.#flavor.sessionWork !== undefined && thread.promptsOutlivingTurn > 0;
  }

  #keepsHeldPrompt(thread: AcpThread): boolean {
    return this.#holdsPrompt(thread) && Date.now() - thread.promptHeldSince < ACP_WORK_HOLD_MAX_MS;
  }

  #heldPromptEnded(thread: AcpThread): void {
    if (thread.openPrompts > 0) return;
    this.#stopThreadSubagents(thread.id);
    if (thread.activeTurn) {
      if (thread.activeTurn.unprompted && thread.replyIdle === null) this.#endReplyWhenIdle(thread);
      return;
    }
    this.#showCommandWait(thread, false);
    Effect.runFork(this.#threads.markIdle(thread).pipe(Effect.ignore, Effect.forkIn(this.#scope)));
  }

  #endReplyWhenIdle(thread: AcpThread): void {
    const idle = Symbol("reply idle");
    thread.replyIdle = idle;
    const settle = Effect.gen({ self: this }, function* () {
      do yield* Effect.sleep(ACP_REPLY_IDLE_SETTLE_MS);
      while (thread.replyIdle === idle && thread.activeTurn && waitsForAnswer(thread.activeTurn));
      const turn = thread.activeTurn;
      if (thread.replyIdle !== idle || !turn || turnEnded(thread, turn) || turn.stallCancel !== null) return;
      if (turn.unprompted)
        return yield* this.#completeTurn(
          thread,
          turn,
          turn.providerError === null ? "completed" : "failed",
          turn.providerError,
        );
      const open = turn.openPrompt;
      if (open && !Deferred.isDoneUnsafe(open.answered)) this.#letPromptOutliveTurn(thread, open);
    });
    Effect.runFork(settle.pipe(Effect.forkIn(this.#scope)));
  }

  #catchHeldReply(thread: AcpThread, update: SessionUpdate): AcpTurn | null {
    if (!this.#holdsPrompt(thread) || this.#openingTurns.has(thread.id) || thread.needsResume) return null;
    if (ownReplyStep(update) !== "open") return null;
    const turn = this.#beginTurn(thread, randomUUID(), { unprompted: true, answerOptional: true });
    Effect.runFork(this.#watchStall(thread, turn).pipe(Effect.forkIn(this.#scope)));
    return turn;
  }

  #earlierCommandRuns(thread: AcpThread): boolean {
    const held = thread.workHold?.commands;
    if (!held?.size) return false;
    return (this.#selfWakes.get(thread)?.commands ?? "").split("\n").some((id) => held.has(id));
  }

  #openPromptGoesOn(thread: AcpThread, turn: AcpTurn): boolean {
    if (thread.promptsOutlivingTurn === 0 || !this.#waitsForCommands(turn)) return false;
    return this.#backgroundCommandIds(turn).length === 0 && !this.#earlierCommandRuns(thread);
  }

  #onlyCommandsHoldPrompt(thread: AcpThread, turn: AcpTurn): boolean {
    if (turnEnded(thread, turn) || turn.stallCancel !== null || turn.steerCut === "pending") return false;
    if (thread.openPrompts !== 1) return false;
    if (turn.waitingOnUser > 0 || turn.openbotToolCalls > 0) return false;
    const blankAfterResult = turn.channelResultPosted && turn.text.trim() === "";
    if (turn.textToolCallAt !== null && !blankAfterResult) return false;
    if (awaitsCompaction(turn) || this.#selfWakesStarted(turn) > 0 || !this.#mayLeaveCommands(turn)) return false;
    if ([...turn.toolItems.values()].some((item) => item.toolKind !== "execute")) return false;
    if (this.#openCommandIds(turn).length > 0) return turn.quietNoUpdate || this.#reportsCommandsLater(thread, turn);
    return (thread.workHold?.commands.size ?? 0) > 0;
  }

  readonly #sendPrompt = Effect.fn("AcpAgentClient.sendPrompt")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
    prompt: ContentBlock[],
    params: unknown,
  ): Effect.fn.Return<Result.Result<PromptResponse, ProviderClientOperationError>> {
    const send = this.#turnPrompt(thread, turn, prompt);
    if (!this.#flavor.promptOpenForBackgroundTasks || !this.#supportsSessionResume)
      return yield* this.#continueWithoutGoneEffort(thread, turn, yield* send);
    const limit = this.options.firstUpdateMs ?? ACP_FIRST_UPDATE_MS;
    const silent = Effect.sleep(limit).pipe(
      Effect.flatMap(() => (turn.answered || turn.stopped ? Effect.never : Effect.succeed(SILENT_PROMPT))),
    );
    for (let attempt = 1; ; attempt += 1) {
      turn.answered = false;
      if (Deferred.isDoneUnsafe(turn.answer)) turn.answer = Deferred.makeUnsafe();
      const outcome = yield* Effect.raceFirst(send, silent);
      if (outcome !== SILENT_PROMPT) return outcome;
      logger.warn("An ACP agent sent nothing for a prompt.", { provider: this.provider, attempt, silentMs: limit });
      yield* this.#cancelSession(thread).pipe(Effect.ignore);
      const resumed =
        attempt === 1
          ? yield* Effect.result(
              this.#resumeWithTurnSettings(thread, thread.restore, params).pipe(
                this.#backgroundTimeout("session/resume", Math.max(this.#requestTimeoutMs, limit)),
              ),
            )
          : Result.fail(providerFailure(new Error("The prompt got no update after it was sent again.")));
      if (thread.activeTurn !== turn || turn.completing || turn.stopped)
        return Result.succeed({ stopReason: "cancelled" } satisfies PromptResponse);
      if (Result.isFailure(resumed)) {
        if (resumed.failure.cause instanceof TimeoutError)
          yield* Effect.forkIn(this.#endIfUnresponsive(thread), this.#scope);
        logger.warn("OpenBot ended a turn whose prompt got no update.", {
          provider: this.provider,
          reason: this.#redact(failureText(resumed.failure.cause)),
        });
        thread.needsResume = true;
        turn.failureCause = "stalled";
        turn.stoppedByOpenBot = true;
        turn.needsFreshSession = true;
        return Result.fail(
          providerFailure(
            sourceText("error.agent.turnStalled", {
              provider: this.#providerName(thread),
            }),
          ),
        );
      }
      turn.lastActivityAt = Date.now();
    }
  });

  readonly #continueWithoutGoneEffort = Effect.fn("AcpAgentClient.continueWithoutGoneEffort")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
    sent: Result.Result<PromptResponse, ProviderClientOperationError>,
  ): Effect.fn.Return<Result.Result<PromptResponse, ProviderClientOperationError>> {
    if (
      Result.isSuccess(sent) ||
      this.#flavor.sessionEffortGone?.(sent.failure.cause) !== true ||
      turn.continuedWithoutEffort ||
      thread.currentModelId === null ||
      awaitsCompaction(turn) ||
      turnEnded(thread, turn)
    )
      return sent;
    turn.continuedWithoutEffort = true;
    const reset = yield* Effect.result(
      this.#configuration.applyConfig(thread, thread.currentModelId, null, this.#models),
    );
    if (turnEnded(thread, turn)) return Result.succeed({ stopReason: "cancelled" } satisfies PromptResponse);
    if (Result.isFailure(reset)) {
      logger.warn("OpenBot could not set the model again after its reasoning effort was gone.", {
        provider: this.provider,
        reason: this.#redact(failureText(reset.failure.cause)),
      });
      return sent;
    }
    logger.warn("The reasoning effort of a session was gone. OpenBot continues the turn without it.", {
      provider: this.provider,
      model: thread.currentModelId,
    });
    this.#publishSessionSettings(thread);
    turn.lastActivityAt = Date.now();
    return yield* this.#turnPrompt(thread, turn, [{ type: "text", text: CONTINUED_REQUEST_NOTE }]);
  });

  readonly #resumeWithTurnSettings = Effect.fn("AcpAgentClient.resumeWithTurnSettings")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    restore: AcpSessionRestore,
    params: unknown,
    method: "load" | "resume" = "resume",
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    const model = thread.currentModelId;
    const resumedAt = Date.now();
    thread.backgroundTurnsLive = false;
    const restored = yield* this.#restoreSessionEffect(
      () => this.#sessionConnection(thread),
      { sessionId: thread.id, ...restore },
      method,
    );
    if (!thread.mcpListed) thread.mcpListed = this.#toolsListedSince(thread.mcp, resumedAt, Date.now());
    thread.restore = restore;
    thread.configOptions = restored.configOptions ?? thread.configOptions;
    thread.currentModelId = currentModelFromSessionSetup(restored) ?? thread.currentModelId;
    yield* this.#configuration.applyConfig(thread, model, null, this.#models);
    yield* this.#applyTurnSettings(thread, params);
    thread.backgroundTurnsLive = this.#isHermes();
    this.#publishSessionSettings(thread);
  });

  readonly #sendAfterStaleSession = Effect.fn("AcpAgentClient.sendAfterStaleSession")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
    params: unknown,
    send: () => Effect.Effect<Result.Result<PromptResponse, ProviderClientOperationError>>,
  ): Effect.fn.Return<Result.Result<PromptResponse, ProviderClientOperationError>> {
    logger.warn("An ACP agent refused a prompt for a stale session. OpenBot opens it again.", {
      provider: this.provider,
    });
    yield* providerCall(() => this.#sessionConnection(thread).closeSession({ sessionId: thread.id })).pipe(
      this.#backgroundTimeout("session/close"),
      Effect.ignore,
    );
    const reopened = yield* Effect.result(
      this.#resumeWithTurnSettings(thread, thread.restore, params).pipe(this.#backgroundTimeout("session/resume")),
    );
    if (thread.activeTurn !== turn || turn.stopped)
      return Result.succeed({ stopReason: "cancelled" } satisfies PromptResponse);
    if (Result.isSuccess(reopened)) {
      const sent = yield* send();
      if (Result.isSuccess(sent) || !this.#flavor.staleSession?.(sent.failure.cause, thread.id)) return sent;
    } else {
      thread.needsResume = true;
      logger.warn("OpenBot could not open again a stale session.", {
        provider: this.provider,
        reason: this.#redact(failureText(reopened.failure.cause)),
      });
    }
    return Result.fail(
      providerFailure(sourceText("error.provider.acpSessionStale", { provider: this.#providerName(thread) })),
    );
  });

  #refusedStart(thread: AcpThread, turn: AcpTurn, error: unknown): boolean {
    return (
      this.#flavor.refusedStart?.refused(error, turn.text) === true &&
      thread.mcp.servers.length > 0 &&
      !turnEnded(thread, turn) &&
      !turn.reasoned &&
      !turn.thoughtStarted &&
      turn.toolNames.size === 0
    );
  }

  readonly #reopenAfterRefusedStart = Effect.fn("AcpAgentClient.reopenAfterRefusedStart")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
    params: unknown,
  ): Effect.fn.Return<boolean> {
    const own = new Set(thread.mcp.servers.map((server) => server.name));
    const apps = thread.restore.mcpServers.filter((server) => !own.has(server.name));
    const restore = { ...thread.restore, mcpServers: [...apps, ...thread.mcp.renewAll()] };
    const sentAt = Date.now();
    const method = this.#supportsSessionResume ? "resume" : "load";
    const loadedLists: string[][] = [];
    this.#reopeningSessions.add(thread.id);
    this.#serversLoadedOnReopen.set(thread.id, loadedLists);
    const reopened = yield* Effect.result(
      this.#resumeWithTurnSettings(thread, restore, params, method).pipe(
        this.#backgroundTimeout(`session/${method}`, ACP_REPEAT_REOPEN_MS),
        Effect.ensuring(
          Effect.sync(() => {
            this.#reopeningSessions.delete(thread.id);
            this.#serversLoadedOnReopen.delete(thread.id);
          }),
        ),
      ),
    );
    const loaded = loadedLists.at(-1);
    if (Result.isFailure(reopened)) {
      thread.restore = restore;
      thread.needsResume = true;
      logger.warn("OpenBot could not open a chat again after its agent refused to start a turn.", {
        provider: this.provider,
        reason: this.#redact(failureText(reopened.failure.cause)),
      });
      return false;
    }
    const missing = loaded ? apps.filter((server) => !loaded.includes(server.name)) : [];
    logger.warn("An ACP agent refused to start a turn. OpenBot opened the chat again and repeats the message.", {
      provider: this.provider,
      appsLeftOut: missing.length,
    });
    this.#reportAppsLeftOut(thread, missing);
    thread.mcpSentAt = sentAt;
    thread.toolsMissingWarning = thread.mcp.unlistedSince(sentAt);
    this.#warnOfMissingTools(thread, turn);
    this.#clearMessage(turn);
    turn.receivedOutput = false;
    turn.lastActivityAt = Date.now();
    return true;
  });

  #reportAppsLeftOut(thread: AcpThread, servers: readonly McpServer[]): void {
    if (servers.length === 0) return;
    const provider = agentProviderName(this.provider);
    this.options.reportMcpDrops?.(
      this.provider,
      servers.map((server) => {
        const name = this.#savedMcpServerName(thread.cwd, server.name);
        const detail = sourceText("error.backend.mcpServerFailedInProvider", { provider, name });
        return { name, reason: "failed_in_provider" as const, detail };
      }),
    );
  }

  #canRepeatWithoutLoopingApps(thread: AcpThread, turn: AcpTurn, error: unknown): boolean {
    const refusal = this.#flavor.toolLoopRefusal;
    const version = this.#initialization?.agentInfo?.version;
    return (
      refusal?.refused(error) === true &&
      typeof version === "string" &&
      isVersion(version) &&
      olderVersion(version, refusal.sentBefore) &&
      this.#supportsSessionResume &&
      thread.activeTurn === turn &&
      !turn.stopped &&
      !turn.receivedOutput &&
      !turn.thoughtStarted &&
      turn.toolItems.size === 0
    );
  }

  readonly #loopingApps = Effect.fn("AcpAgentClient.loopingApps")(function* (this: AcpAgentClient, thread: AcpThread) {
    const check = this.#toolLoopCheck;
    if (!check) return [];
    const own = this.#ownMcpServerNames(thread.cwd);
    const given = new Set(thread.restore.mcpServers.map((server) => server.name));
    const usable = yield* usableMcpServers(
      sessionMcpServers(this.options.mcpServers, thread),
      this.options.mcpToolRuntimes?.(),
      this.options.mcpEndpoint,
      thread.agentId,
    ).pipe(toProviderClientOperationError);
    const sessionName = (config: McpServerConfig) => acpMcpServerName(config, own, this.#flavor.mcpServerName);
    const offered = usable.filter(({ config }) => given.has(sessionName(config)));
    const { dropped } = yield* check.handoff(offered, { servers: [], dropped: [] }, own, this.#flavor.mcpServerName);
    return dropped.flatMap(({ name, detail }) => {
      const server = offered.find(({ config }) => config.name === name);
      return server ? [{ name, tool: detail, sessionName: sessionName(server.config) }] : [];
    });
  });

  readonly #leaveOutLoopingApps = Effect.fn("AcpAgentClient.leaveOutLoopingApps")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
    params: unknown,
  ): Effect.fn.Return<boolean> {
    const apps = yield* this.#loopingApps(thread).pipe(Effect.orElseSucceed(() => []));
    if (apps.length === 0 || turnEnded(thread, turn)) return false;
    const leftOut = new Set(apps.map((app) => app.sessionName));
    const restore = {
      ...thread.restore,
      mcpServers: thread.restore.mcpServers.filter((server) => !leftOut.has(server.name)),
    };
    const reopened = yield* Effect.result(this.#reopenInOwnProcess(thread, restore, params));
    if (Result.isFailure(reopened)) {
      logger.warn("OpenBot could not open a chat again without the apps that its model refused.", {
        provider: this.provider,
        reason: this.#redact(failureText(reopened.failure.cause)),
      });
      return false;
    }
    this.options.reportMcpDrops?.(
      this.provider,
      apps.map(({ name, tool }) => ({
        name,
        reason: "failed_in_provider" as const,
        detail: sourceText("error.backend.mcpServerToolFormatRefusedByModel", { name, tool }),
      })),
    );
    turn.lastActivityAt = Date.now();
    return true;
  });

  readonly #testMcpServersAfterSlowStart = Effect.fn("AcpAgentClient.testMcpServersAfterSlowStart")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    usable: readonly UsableMcpServer[],
    own: readonly string[],
  ) {
    const given = new Set(thread.restore.mcpServers.map((server) => server.name));
    const servers = usable
      .filter(isHttpMcpServer)
      .map((server) => [acpMcpServerName(server.config, own, this.#flavor.mcpServerName), server] as const)
      .filter(([name]) => given.has(name));
    thread.slowStartMcpServers = new Map(servers);
    for (const [, server] of servers) yield* this.#testMcpServer(server);
  });

  readonly #testMcpServer = Effect.fn("AcpAgentClient.testMcpServer")(function* (
    this: AcpAgentClient,
    server: ResolvedMcpServer,
  ) {
    const key = mcpServerFingerprint(server);
    if (this.#mcpServersInTest.has(key)) return;
    this.#mcpServersInTest.add(key);
    yield* isSilentMcpServer(server, ACP_SILENT_MCP_CHECK_MS).pipe(
      Effect.tap((silent) =>
        Effect.sync(() => {
          if (silent) this.#silentMcpServers.add(key);
          else this.#silentMcpServers.delete(key);
        }),
      ),
      Effect.ensuring(Effect.sync(() => this.#mcpServersInTest.delete(key))),
      Effect.forkIn(this.#scope),
    );
  });

  readonly reloadMcpServers = Effect.fn("AcpAgentClient.reloadMcpServers")(function* (this: AcpAgentClient) {
    yield* Effect.sync(() => this.#silentMcpServers.clear());
  });

  readonly #withoutSilentMcpServers = Effect.fn("AcpAgentClient.withoutSilentMcpServers")(function* (
    this: AcpAgentClient,
    usable: readonly UsableMcpServer[],
  ) {
    const silent = usable.filter(isHttpMcpServer).filter((server) => this.#isSilentMcpServer(server));
    if (silent.length === 0) return usable;
    for (const server of silent) yield* this.#testMcpServer(server);
    this.#reportSilentMcpServers(silent);
    const leftOut = new Set<UsableMcpServer>(silent);
    return usable.filter((server) => !leftOut.has(server));
  });

  #isSilentMcpServer(server: ResolvedMcpServer): boolean {
    return this.#silentMcpServers.has(mcpServerFingerprint(server));
  }

  #reportSilentMcpServers(servers: readonly ResolvedMcpServer[]): void {
    const provider = agentProviderName(this.provider);
    this.options.reportMcpDrops?.(
      this.provider,
      servers.map(({ config: { name } }) => ({
        name,
        reason: "failed_in_provider" as const,
        detail: sourceText(MCP_PROVIDER_FAILURE_TEXT.timeout, { provider, name }),
      })),
    );
  }

  readonly #leaveOutSilentMcpServers = Effect.fn("AcpAgentClient.leaveOutSilentMcpServers")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    params: unknown,
  ) {
    const silent = new Map([...thread.slowStartMcpServers].filter(([, server]) => this.#isSilentMcpServer(server)));
    if (
      silent.size === 0 ||
      thread.activeTurn ||
      thread.needsResume ||
      thread.stepOutlivedTurn ||
      thread.workHold !== null ||
      thread.backgroundUntil !== 0 ||
      this.#heldByBackgroundSubagent(thread) ||
      !this.#supportsSessionResume
    )
      return;
    const stale = thread.transport;
    const restore = {
      ...thread.restore,
      mcpServers: thread.restore.mcpServers.filter((server) => !silent.has(server.name)),
    };
    const reopened = yield* Effect.result(this.#reopenInOwnProcess(thread, restore, params));
    if (thread.transport !== stale) {
      this.#noteIdleStop(thread);
      thread.slowStartMcpServers = new Map([...thread.slowStartMcpServers].filter(([name]) => !silent.has(name)));
    }
    if (Result.isFailure(reopened)) {
      logger.warn("OpenBot could not open a chat again without the MCP servers that did not answer.", {
        provider: this.provider,
        reason: this.#redact(failureText(reopened.failure.cause)),
      });
      return;
    }
    this.#reportSilentMcpServers([...silent.values()]);
  });

  readonly #reopenInOwnProcess = Effect.fn("AcpAgentClient.reopenInOwnProcess")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    restore: AcpSessionRestore,
    params: unknown,
  ): Effect.fn.Return<void, ProviderClientOperationError> {
    const transport = yield* this.#startSessionProcess(thread.cwd, () => thread);
    this.#openingSessionProcesses.delete(transport);
    if (this.#threads.get(thread.id) !== thread) {
      yield* transport.stop(Effect.void);
      return yield* providerFailure(this.#stoppedBeforeStart());
    }
    const stale = thread.transport;
    this.#replaceSessionProcess(thread, transport);
    const closeStale = stale
      ? stale.stop(Effect.void)
      : this.#closesSessions
        ? providerCall(() => this.#requireConnection().closeSession({ sessionId: thread.id })).pipe(
            this.#backgroundTimeout("session/close", ACP_REPEAT_CLOSE_MS),
          )
        : Effect.void;
    yield* closeStale.pipe(
      Effect.ignore,
      Effect.andThen(
        this.#resumeWithTurnSettings(thread, restore, params).pipe(
          this.#backgroundTimeout("session/resume", ACP_REPEAT_REOPEN_MS),
        ),
      ),
      Effect.onError(() =>
        Effect.sync(() => {
          thread.needsResume = true;
        }),
      ),
    );
  });

  readonly #discardLostTurns = Effect.fn("AcpAgentClient.discardLostTurns")(function* (
    this: AcpAgentClient,
    sessionId: string,
    error: unknown,
  ): Effect.fn.Return<boolean> {
    const lostTurns = this.#flavor.lostTurns;
    if (!lostTurns || !(error instanceof RequestError) || !lostTurns.refusal.test(failureText(error))) return false;
    const transport = this.#threads.get(sessionId)?.transport ?? this.#transport;
    const discarded = yield* Effect.result(transport.run(lostTurns.discard(sessionId), this.#requestTimeoutMs));
    if (Result.isFailure(discarded)) {
      logger.warn("OpenBot could not discard the turns that an ACP agent lost.", {
        provider: this.provider,
        reason: this.#redact(failureText(discarded.failure.cause)),
      });
      return false;
    }
    logger.info("OpenBot discarded the turns that an ACP agent lost.", { provider: this.provider });
    return true;
  });

  readonly #leaveOutFailedMcpServer = Effect.fn("AcpAgentClient.leaveOutFailedMcpServer")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
    response: PromptResponse,
    params: unknown,
  ): Effect.fn.Return<boolean, ProviderClientOperationError> {
    if (
      !this.#flavor.sdkHarness ||
      thread.activeTurn !== turn ||
      turn.completing ||
      turn.stopped ||
      response.stopReason !== "end_turn" ||
      turn.sdkFailureAt !== 0 ||
      turn.thoughtStarted ||
      turn.toolItems.size > 0 ||
      !this.#supportsSessionResume
    )
      return false;
    const failed = this.#failedMcpServer(thread, turn, turn.text);
    if (!failed) return false;
    const { server, detail, started } = failed;
    thread.leftOutMcpServers.set(server, turn.id);
    this.#reportFailedMcpServer(thread.cwd, server.name, detail, mcpSessionChat(thread));
    const stale = thread.transport;
    if (started && stale) {
      const transport = yield* this.#startSessionProcess(thread.cwd, () => thread);
      this.#openingSessionProcesses.delete(transport);
      this.#replaceSessionProcess(thread, transport);
      yield* stale.stop(Effect.void).pipe(Effect.ignore);
    }
    const restore = { ...thread.restore, mcpServers: thread.restore.mcpServers.filter((entry) => entry !== server) };
    yield* this.#resumeWithTurnSettings(thread, restore, params).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          if (started && stale) thread.needsResume = true;
        }),
      ),
    );
    this.#clearMessage(turn);
    turn.receivedOutput = false;
    return true;
  });

  #failedMcpServer(
    thread: AcpThread,
    turn: AcpTurn,
    text: string,
  ): { server: McpServer; detail: string; started: boolean } | undefined {
    const harness = this.#flavor.sdkHarness;
    const given = thread.restore.mcpServers.filter((entry) => !thread.mcp.servers.some((bridge) => bridge === entry));
    const failure = harness?.mcpLoadFailure(text);
    if (failure) {
      const server = given.find((entry) => entry.name === failure.name);
      const detail = sourceText("error.backend.mcpServerFailedToStart", { reason: failure.reason });
      return server && { server, detail, started: false };
    }
    const refusable = [...given];
    for (const [server, turnId] of thread.leftOutMcpServers) if (turnId !== turn.id) refusable.push(server);
    if (refusable.length === 0 || !harness?.refusedMcpTools) return undefined;
    const names = [...refusable.map((entry) => entry.name), ...this.#ownMcpServerNames(thread.cwd)];
    for (const tool of harness.refusedMcpTools(text, this.options.argv, thread.id, this.#chatProcess(thread))) {
      const name = names
        .filter((candidate) => tool.startsWith(`mcp_${candidate}_`))
        .sort((a, b) => b.length - a.length)[0];
      const server = refusable.find((entry) => entry.name === name);
      if (server) {
        const shown = tool.slice(`mcp_${server.name}_`.length);
        return { server, detail: sourceText("error.backend.mcpToolSchemaRefused", { tool: shown }), started: true };
      }
    }
    return undefined;
  }

  #reportMcpServerFailure(thread: AcpThread, { name, reason }: AcpMcpServerFailure): void {
    const server = thread.restore.mcpServers.find((entry) => entry.name === name);
    if (!server) return;
    if (thread.mcp.servers.some((bridge) => bridge === server)) {
      this.emit("diagnostic", this.#redact(`${this.#label} could not start OpenBot's MCP server ${name}: ${reason}`));
      return;
    }
    const kind = mcpProviderFailureKind(reason);
    if (kind === "failed") {
      this.#reportFailedMcpServer(
        thread.cwd,
        name,
        sourceText("error.backend.mcpServerFailedToStart", { reason }),
        mcpSessionChat(thread),
      );
      return;
    }
    const saved = this.#savedMcpServerName(thread.cwd, name);
    logger.warn("An ACP agent could not start an MCP server.", {
      provider: this.provider,
      server: saved,
      reason: this.#redact(reason),
    });
    this.options.reportMcpDrops?.(this.provider, [
      {
        name: saved,
        reason: "failed_in_provider",
        detail: sourceText(MCP_PROVIDER_FAILURE_TEXT[kind], {
          provider: agentProviderName(this.provider),
          name: saved,
        }),
        ...(kind === "sign_in" ? { signIn: true } : {}),
      },
    ]);
  }

  #refusedMcpServer(error: unknown, given: readonly AcpMcpServer[]): AcpMcpServer | undefined {
    const names = given.map((entry) => entry.name);
    const refused = this.#flavor.mcpStartupRefusal?.(failureText(error), names);
    return refused ? given.find((entry) => entry.name === refused) : undefined;
  }

  #reportFailedMcpServer(cwd: string, name: string, detail: string, chat: McpSessionChat | null): void {
    this.options.reportMcpDrops?.(
      this.provider,
      [{ name: this.#savedMcpServerName(cwd, name), reason: "failed_to_start", detail }],
      chat,
    );
  }

  #savedMcpServerName(cwd: string, name: string): string {
    const own = this.#ownMcpServerNames(cwd);
    const configured = this.options
      .mcpServers?.()
      .find((config) => acpMcpServerName(config, own, this.#flavor.mcpServerName) === name);
    return configured?.name ?? name;
  }

  #ownMcpServerNames(cwd: string): readonly string[] {
    return this.#flavor.ownMcpServerNames?.(cwd, this.options.argv) ?? [];
  }

  #holdDirectoryMcpServers(cwd: string, agentId: string | null, servers: readonly AcpMcpServer[]): AcpMcpServer[] {
    if (!this.#flavor.mcpServersPerDirectory) return [...servers];
    const allowed = new Set(this.#allowedMcpServerNames(cwd, agentId));
    const given = servers.filter((server) => allowed.has(server.name));
    if (given.length === 0) return given;
    const held = this.#directoryMcpServers.get(cwd) ?? { names: new Set<string>(), agents: new Set<string | null>() };
    for (const server of given) held.names.add(server.name);
    held.agents.add(agentId);
    this.#directoryMcpServers.set(cwd, held);
    return given;
  }

  #allowedMcpServerNames(cwd: string, agentId: string | null): string[] {
    const own = this.#ownMcpServerNames(cwd);
    return (this.options.mcpServers?.(agentId) ?? []).map((config) =>
      acpMcpServerName(config, own, this.#flavor.mcpServerName),
    );
  }

  readonly holdsRetiredMcpServers = (): boolean => {
    for (const [cwd, held] of this.#directoryMcpServers) {
      const wanted = new Set([...held.agents].flatMap((agentId) => this.#allowedMcpServerNames(cwd, agentId)));
      for (const name of held.names) if (!wanted.has(name)) return true;
    }
    return false;
  };

  #mcpPermissionCall(
    thread: AcpThread,
    toolCall: RequestPermissionRequest["toolCall"],
  ): { reason: string; input: string | null; appTool: string } | null {
    const names = [...thread.restore.mcpServers.map((entry) => entry.name), ...this.#ownMcpServerNames(thread.cwd)];
    const call = mcpToolCallTarget(toolCall, names, this.#flavor.serverToolTitle);
    if (!call) return null;
    const app = this.#savedMcpServerName(thread.cwd, call.server);
    const input = printableInput(call.input);
    return {
      reason: sourceText("status.agent.mcpToolApproval", { app, tool: readableToolName(call.tool, call.server) }),
      input: input && input !== "{}" ? this.#redact(input) : null,
      appTool: [call.server, call.tool].join("\u0000"),
    };
  }

  #withMcpReconnects(
    servers: readonly AcpMcpServer[],
    usable: readonly UsableMcpServer[],
    own: readonly string[],
  ): AcpMcpServer[] {
    const reconnect = this.#flavor.mcpServersPerDirectory ? this.options.mcpReconnect : undefined;
    if (!reconnect) return [...servers];
    const counts = new Map<string, number>();
    for (const { config, error } of usable) {
      const name = acpMcpServerName(config, own, this.#flavor.mcpServerName);
      if (error === undefined && !counts.has(name)) counts.set(name, reconnect(config.id));
    }
    return servers.map((server) => {
      const count = counts.get(server.name) ?? 0;
      if (!("type" in server) || count === 0) return server;
      return { ...server, headers: [...server.headers, { name: MCP_RECONNECT_HEADER, value: String(count) }] };
    });
  }

  #mcpConnectionOwner(cwd: string): readonly string[] | null {
    const queue = this.#flavor.mcpConnectsOneByOnePerUrl;
    if (!queue) return null;
    const version = this.#initialization?.agentInfo?.version;
    return typeof version === "string" && olderVersion(version, queue.acrossFoldersBefore) ? [cwd] : [];
  }

  #mcpLoadFailureMessage(thread: AcpThread, detail: string): string | null {
    const failure = this.#flavor.sdkHarness?.mcpLoadFailure(detail);
    if (!failure || thread.mcp.servers.some((bridge) => bridge.name === failure.name)) return null;
    this.emit("diagnostic", this.#redact(detail));
    const own = this.#ownMcpServerNames(thread.cwd);
    const configured = this.options
      .mcpServers?.()
      .find((config) => acpMcpServerName(config, own, this.#flavor.mcpServerName) === failure.name);
    return configured
      ? sourceText("error.backend.mcpServerFailedForProvider", { provider: this.#label, name: configured.name })
      : sourceText("error.provider.acpOwnMcpServerFailed", { provider: this.#label, name: failure.name });
  }

  #noteServersLoadedOnReopen({ sessionId, update }: SessionNotification): void {
    const lists = this.#serversLoadedOnReopen.get(sessionId);
    if (!lists || update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") return;
    const loaded = this.#flavor.refusedStart?.loadedServers(update.content.text);
    if (loaded) lists.push(loaded);
  }

  #sessionUpdate(notification: SessionNotification): Promise<void> | undefined {
    if (this.#reopeningSessions.has(notification.sessionId)) {
      this.#noteServersLoadedOnReopen(notification);
      return;
    }
    if (notification.sessionId === this.#privateSession?.sessionId) {
      const update = notification.update;
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text")
        this.#privateAnswer?.push(update.content.text);
      return;
    }
    const replay = this.#historyReplays.get(notification.sessionId);
    if (replay) {
      this.#historyUpdate(replay, notification);
      return replay.pending >= ACP_HISTORY_BATCH_SIZE ? (replay.draining ?? undefined) : undefined;
    }
    const background = this.#backgroundReplays.get(notification.sessionId);
    if (background) {
      this.#bufferBackgroundUpdate(background, notification.update);
      return;
    }
    const thread = this.#threads.get(notification.sessionId);
    if (!thread) return;
    const update = identifiedUpdate(thread, notification.update);
    const active = thread.activeTurn;
    const endedCommand =
      update.sessionUpdate === "tool_call_update" && (update.status === "completed" || update.status === "failed")
        ? thread.workHold?.commands.get(update.toolCallId)
        : undefined;
    if (endedCommand && update.sessionUpdate === "tool_call_update") {
      thread.workHold?.commands.delete(update.toolCallId);
      if (!active) thread.endedCommandOrigins.push(...endedCommand.origins);
      else if (active.wake) active.wakeOrigins.push(...endedCommand.origins);
    }
    if (active && this.#confirmsPrompt(thread, update)) active.promptConfirmed = true;
    if (active && !this.#flavor.modelRetryUpdate?.(update)) {
      active.lastActivityAt = Date.now();
      active.modelRetries = 0;
    } else if (active && ++active.modelRetries === 1) {
      active.lastActivityAt = Date.now();
    }
    if (update.sessionUpdate === "config_option_update") {
      thread.configOptions = update.configOptions;
      this.#configuration.learnSessionEfforts(thread);
      this.#publishSessionSettings(thread);
      return;
    }
    if (active && !active.completing && STREAMED_REPLY_END_UPDATES.has(update.sessionUpdate)) {
      this.#settleAnswerMarker(thread, active);
      active.replyStreaming = false;
      if (active.steersAfterResponse) active.steersAfterResponse.ended = true;
      if (active.steerCut === "pending" && active.textMessageId === null) this.#closeReplyBeforeSteer(thread, active);
    }
    const startedWork = this.#flavor.ownWork?.started(thread.id, update) ?? [];
    for (const [id, item] of startedWork) thread.ownWork.set(id, item);
    if (update.sessionUpdate === "usage_update") {
      const replyEnds =
        active !== null && !active.completing && (active.text.trim() !== "" || active.channelResultPosted);
      if (active?.awaitingCommands && active.ownReply === "open") active.ownReply = "ended";
      if (
        active?.commandReplyPending &&
        !active.completing &&
        active.steerCut !== "pending" &&
        active.text.trim() &&
        active.textToolCallAt === null &&
        this.#backgroundCommandIds(active).length > 0
      ) {
        active.commandReplyPending = false;
        this.#completeMessage(thread, active, "final_answer");
      }
      if (this.#flavor.usageUpdatePerResponse) thread.responseEndedAt = Date.now();
      if (active && this.#flavor.usageUpdatePerResponse) {
        this.#endResponse(thread, active);
        if (replyEnds) this.#noteReplyEnd(thread, active);
      }
      const cost = update.cost;
      if (active && cost?.currency === "USD" && Number.isFinite(cost.amount) && cost.amount >= 0)
        active.reportedCost = cost.amount;
      const dropped = thread.contextUsed !== null && update.used < thread.contextUsed * ACP_COMPACTION_CONTEXT_RATIO;
      if (active && awaitsCompaction(active) && (!dropped || update.used === 0)) {
        active.compactionTokens = update.used;
        return;
      }
      if (dropped) this.#compacted(thread);
      thread.contextUsed = update.used;
      if (Number.isFinite(update.size) && update.size > 0)
        thread.reportedWindow = { model: thread.currentModelId, size: update.size };
      if (Number.isFinite(update.used) && update.used >= 0 && Number.isFinite(update.size) && update.size > 0)
        this.emit("notification", {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: thread.id,
            tokenUsage: { last: { totalTokens: update.used }, modelContextWindow: update.size },
          },
        });
      return;
    }
    if (update.sessionUpdate === "compaction_update") {
      if (update.status === "completed") this.#compacted(thread);
      return;
    }
    const compactionId = this.#flavor.finishedCompaction?.(update);
    if (compactionId) {
      this.#compacted(thread, compactionId);
      return;
    }
    if (thread.activeTurn?.compactionRequested && this.#flavor.compactionNoOp?.(update))
      thread.activeTurn.nothingToCompact = true;
    if (this.#isHermes() && thread.stoppedEntries.has(shownEntryId(update) ?? "")) return;
    const turn =
      thread.activeTurn ??
      this.#catchOwnReply(thread, update) ??
      this.#catchBackgroundTurn(thread, update) ??
      this.#catchHeldReply(thread, update);
    if (!turn || turn.completing || (turn.unprompted && turn.stopped)) return;
    if (endedCommand) turn.backgroundEnded = true;
    this.#noteCommandEnd(thread, turn, update);
    const lateText = this.#isLateReplyText(thread, update);
    if (ownReplyStep(update) !== null) {
      turn.replyEnd = null;
      if (!lateText) thread.responseEndedAt = null;
    }
    const step = turn.awaitingCommands ? ownReplyStep(update) : null;
    if (step === "open") turn.ownReply = lateText ? "ended" : "open";
    else if (step === "reported" && turn.ownReply === "none") turn.ownReply = step;
    if (turn.beforeWakeEcho) {
      if (update.sessionUpdate === "user_message_chunk" && update.content.type === "text") {
        if (isTurnContextBlock(update.content.text)) turn.beforeWakeEcho = null;
        return;
      }
      if (SESSION_STATE_UPDATES.has(update.sessionUpdate) || update.sessionUpdate === "tool_call_update") return;
      if (update.sessionUpdate !== "tool_call") {
        markAnswered(turn);
        turn.beforeWakeEcho.push(update);
        return;
      }
      this.#releaseBeforeWakeEcho(thread, turn);
    }
    if (this.#isEventReply(thread, turn, update)) return;
    if (!turn.stopped && this.#flavor.attemptRetry?.(update)) this.#closeRetriedAttempt(thread, turn);
    const retry = turn.stopped ? null : this.#flavor.retryUpdate?.(update, (text) => this.#redact(text));
    if (retry || !SESSION_STATE_UPDATES.has(update.sessionUpdate) || this.#flavor.modelRetryUpdate?.(update))
      delete turn.retryWaitMs;
    if (retry) {
      turn.retrying = "model";
      if (retry.nextRetryAt !== undefined) turn.retryWaitMs = Math.max(0, retry.nextRetryAt - Date.now());
      this.#emitTurnProgress(thread, turn, this.#modelRetryStatus(thread, retry));
      if (retry.rateLimitFailure !== undefined)
        this.emit("notification", {
          method: RATE_LIMIT_RETRY_METHOD,
          params: {
            threadId: thread.id,
            turnId: turn.id,
            message: retry.rateLimitFailure,
            ...(retry.retryAfterMs === undefined ? {} : { retryAfterMs: retry.retryAfterMs }),
          },
        });
    }
    this.#closeSteeredResponse(thread, turn, notification);
    if (turn.retrying && !SESSION_STATE_UPDATES.has(update.sessionUpdate)) {
      const recovered =
        turn.retrying === "model"
          ? sourceText("status.provider.modelRetryRecovered")
          : sourceText("status.provider.retryRecovered", { provider: this.#providerName(thread) });
      delete turn.retrying;
      this.#emitTurnProgress(thread, turn, recovered);
    }
    this.#noteSteersRead(thread, turn, update);
    this.#applyTurnUpdate(thread, turn, update);
    if (lateText) this.#noteReplyEnd(thread, turn);
    else if ((turn.quietNoUpdate || turn.channelResultPosted) && turn.replyEnd === null)
      this.#noteReplyEnd(thread, turn, ACP_QUIET_RUN_SETTLE_MS);
  }

  #isLateReplyText(thread: AcpThread, update: SessionUpdate): boolean {
    return (
      update.sessionUpdate === "agent_message_chunk" &&
      thread.responseEndedAt !== null &&
      Date.now() - thread.responseEndedAt < ACP_LATE_REPLY_TEXT_MS
    );
  }

  #isEventReply(thread: AcpThread, turn: AcpTurn, update: SessionUpdate): boolean {
    const failure = turn.replyFailure;
    if (failure && !SESSION_STATE_UPDATES.has(update.sessionUpdate)) {
      turn.replyFailure = null;
      if (turn.providerError === failure.failure) {
        turn.providerError = null;
        if (failure.planUsedUp) turn.failureCause = null;
      }
      this.#applyTurnUpdate(thread, turn, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: failure.reply },
      });
    }
    const text =
      update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? update.content.text : null;
    const event = text === null ? undefined : turn.eventReplies.find(({ reply }) => reply === text);
    if (!event) return false;
    turn.eventReplies.splice(turn.eventReplies.indexOf(event), 1);
    if (event.declined) {
      turn.declined = true;
      return true;
    }
    if (event.failure === null) {
      turn.retrying = "model";
      turn.eventRetries += 1;
      this.#emitTurnProgress(
        thread,
        turn,
        sourceText("status.provider.modelRetryServerError", { provider: this.#label, attempt: turn.eventRetries }),
      );
      return true;
    }
    turn.receivedOutput = true;
    turn.replyFailure = event;
    if (event.planUsedUp && turn.providerError === null) turn.failureCause = "usage_limit";
    turn.providerError ??= event.failure;
    return true;
  }

  #consumeMessage(message: unknown, permissionRequests: PermissionRequestCalls): boolean {
    if (!isRecord(message) || typeof message.method !== "string" || !isRecord(message.params)) return false;
    if (message.method === CLIENT_METHODS.session_update && this.#promptSuggestionUpdate(message.params)) return true;
    if (message.method === CLIENT_METHODS.session_update && this.#subagentUpdate(message.params)) return true;
    if (message.method === CLIENT_METHODS.session_request_permission)
      this.#notePermissionRequest(permissionRequests, message.id, message.params);
    if (message.method === PROTOCOL_METHODS.cancel_request)
      this.#permissionRequestCancelled(permissionRequests, message.params.requestId);
    const work = this.#flavor.sessionWork?.(message.method, message.params);
    if (work) this.#noteSessionWork(work);
    const event = this.#flavor.replyEvent?.(message.method, message.params);
    const turn = event ? this.#threads.get(event.sessionId)?.activeTurn : undefined;
    if (!event || !turn || turn.completing || turn.stopped) return false;
    if (event.planUsedUp)
      logger.warn("An ACP agent reported a used-up plan.", {
        provider: this.provider,
        message: this.#redact(event.reply),
      });
    turn.eventReplies.push({
      reply: event.reply,
      failure: event.planUsedUp ? sourceText("error.provider.acpPlanUsedUp", { provider: this.#label }) : event.failure,
      planUsedUp: event.planUsedUp,
      ...(event.declined ? { declined: true } : {}),
    });
    return false;
  }

  #subagentUpdate(params: DynamicRecord): boolean {
    const update = getRecord(params, "update");
    if (!update || !this.#flavor.updateAgentId) return false;
    const thread = this.#threads.get(getString(params, "sessionId") ?? "");
    const replays = thread !== undefined && this.#historyReplays.has(thread.id);
    if (thread && !replays) thread.subagents.noteTask(update);
    const agentId = this.#flavor.updateAgentId(update);
    if (agentId === null) return false;
    if (!thread || replays) return true;
    const turn = thread.activeTurn;
    if (turn) turn.lastActivityAt = Date.now();
    if (this.#flavor.noiseChunk?.test(getString(getRecord(update, "content"), "text") ?? "")) {
      if (turn && !thread.subagents.runsInBackground(agentId)) turn.declined = true;
      return true;
    }
    if (isString(update.toolCallId) && (update.status === "completed" || update.status === "failed")) {
      this.#openPermissionToolCalls.get(toolCallKey(thread.id, update.toolCallId))?.abort(PROVIDER_STOPPED_WAITING);
      thread.toolIdentities.delete(update.toolCallId);
    }
    this.#showSessionSubagents(thread, thread.subagents.update(agentId, update, new Date().toISOString()));
    return true;
  }

  #showSessionSubagents(thread: AcpThread, change: SubagentChange | null): void {
    if (!change) return;
    this.#subagentThreads.set(change.turnId, thread.id);
    this.#emitSubagents(change);
  }

  #noteSessionWork(work: AcpSessionWork): void {
    const thread = this.#threads.get(work.sessionId);
    if (!thread || this.#historyReplays.has(thread.id)) return;
    const now = new Date().toISOString();
    const turn = { id: thread.activeTurn?.id ?? thread.lastTurnId ?? randomUUID(), ended: thread.activeTurn === null };
    switch (work.type) {
      case "reply-idle":
        this.#endReplyWhenIdle(thread);
        return;
      case "reply-starts":
        thread.replyIdle = null;
        return;
      case "app-tool":
        thread.toolIdentities.set(work.toolCallId, { title: `Run mcp_${work.server}_${work.tool}` });
        return;
      case "search-tool":
        thread.toolIdentities.set(work.toolCallId, { kind: "search" });
        return;
      case "subagent-started":
        this.#showSessionSubagents(thread, thread.subagents.start(turn, work, now));
        return;
      case "subagent-works":
        this.#showSessionSubagents(thread, thread.subagents.works(turn, work.agentId, now));
        return;
      case "subagent-ended":
        this.#showSessionSubagents(thread, thread.subagents.end(work.agentId, work.status, work.error, now));
    }
  }

  #promptSuggestionUpdate(params: DynamicRecord): boolean {
    const update = getRecord(params, "update");
    if (getString(update, "sessionUpdate") !== PROMPT_SUGGESTIONS_UPDATE) return false;
    const sessionId = getString(params, "sessionId");
    const thread = sessionId ? this.#threads.get(sessionId) : undefined;
    const turnId = thread?.activeTurn?.id ?? thread?.lastTurnId;
    const text = promptSuggestionText(update);
    if (thread && turnId && text)
      this.emit("notification", {
        method: "openbot/prompt-suggestion",
        params: { threadId: thread.id, turnId, text },
      });
    return true;
  }

  #notePermissionRequest(permissionRequests: PermissionRequestCalls, id: unknown, params: DynamicRecord): void {
    const sessionId = getString(params, "sessionId");
    const toolCallId = getString(getRecord(params, "toolCall"), "toolCallId");
    if ((typeof id === "string" || typeof id === "number") && sessionId && toolCallId)
      permissionRequests.set(id, toolCallKey(sessionId, toolCallId));
  }

  #permissionRequestCancelled(permissionRequests: PermissionRequestCalls, requestId: unknown): void {
    if (typeof requestId !== "string" && typeof requestId !== "number") return;
    const call = permissionRequests.get(requestId);
    if (call === undefined) return;
    permissionRequests.delete(requestId);
    const waiting = this.#openPermissionToolCalls.get(call);
    if (waiting) waiting.abort(PROVIDER_STOPPED_WAITING);
    else this.#cancelledPermissionCalls.add(call);
  }

  #forgetPermissionRequest(permissionRequests: PermissionRequestCalls, params: RequestPermissionRequest): void {
    const call = toolCallKey(params.sessionId, params.toolCall.toolCallId);
    this.#cancelledPermissionCalls.delete(call);
    for (const [requestId, requestCall] of permissionRequests) {
      if (requestCall !== call) continue;
      permissionRequests.delete(requestId);
      return;
    }
  }

  #releaseBeforeWakeEcho(thread: AcpThread, turn: AcpTurn): void {
    const held = turn.beforeWakeEcho ?? [];
    turn.beforeWakeEcho = null;
    for (const update of held) this.#applyTurnUpdate(thread, turn, update);
  }

  #emitTurnProgress(thread: AcpThread, turn: AcpTurn, detail: string): void {
    this.emit("notification", {
      method: "openbot/turn-progress",
      params: { threadId: thread.id, turnId: turn.id, detail },
    });
  }

  contextWindow(externalThreadId: string): number | null {
    const thread = this.#threads.get(externalThreadId);
    return (thread && this.options.customEndpoint?.(thread.currentModelId)?.contextWindow) ?? null;
  }

  modelResponseSignal(): ModelResponseSignal | undefined {
    return this.#flavor.backgroundCallsStayOpen
      ? { method: "thread/tokenUsage/updated", precedesCalls: true }
      : undefined;
  }

  servesLocalModel(externalThreadId: string): boolean {
    const thread = this.#threads.get(externalThreadId);
    return thread !== undefined && this.options.localModel?.(thread.currentModelId) === true;
  }

  readsOnlyText(externalThreadId: string): Effect.Effect<boolean> {
    const thread = this.#threads.get(externalThreadId);
    if (!thread?.currentModelId || !this.options.modelReadsOnlyText) return Effect.succeed(false);
    return this.options.modelReadsOnlyText(thread.currentModelId, thread.cwd);
  }

  #modelRetryStatus(
    thread: AcpThread,
    retry: { attempt: number; cause: AcpRetryCause; connection?: AcpConnectionFailure },
  ): string {
    const endpoint = this.options.customEndpoint?.(thread.currentModelId);
    if (retry.connection && endpoint?.host)
      return sourceText(ENDPOINT_RETRY_STATUS[retry.connection], {
        provider: endpoint.name,
        host: endpoint.host,
        attempt: retry.attempt,
      });
    return sourceText(MODEL_RETRY_STATUS[retry.cause], { provider: this.#label, attempt: retry.attempt });
  }

  #providerName(thread: AcpThread): string {
    return this.options.customEndpoint?.(thread.currentModelId)?.name ?? this.#label;
  }

  #applyTurnUpdate(thread: AcpThread, turn: AcpTurn, update: SessionUpdate): void {
    const heldFailure =
      update.sessionUpdate === "tool_call_update" &&
      update.status === "failed" &&
      turn.unshownTools.has(update.toolCallId);
    if (!SESSION_STATE_UPDATES.has(update.sessionUpdate) && !heldFailure) this.#releaseHeldToolFailures(thread, turn);
    if (STEER_READ_UPDATES.has(update.sessionUpdate))
      for (const [messageId, accepted] of turn.unreadSteers) if (accepted) turn.unreadSteers.delete(messageId);
    const text =
      update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? update.content.text : null;
    const runFailed = text !== null && endsRun(this.#flavor, text);
    if (!SESSION_STATE_UPDATES.has(update.sessionUpdate)) {
      turn.runFailure = runFailed ? { at: Date.now(), text: text.trim() } : null;
      markAnswered(turn);
    }
    const attempt = text === null ? null : (this.#flavor.sdkHarness?.retryNotice?.(text) ?? null);
    if (text !== null && attempt !== null) {
      turn.retryNotices += text;
      this.#emitTurnProgress(
        thread,
        turn,
        sourceText("status.provider.modelRetryServerError", { provider: this.#label, attempt }),
      );
      return;
    }
    if (turn.retryNotices && !SESSION_STATE_UPDATES.has(update.sessionUpdate)) {
      const notices = turn.retryNotices;
      turn.retryNotices = "";
      if (text !== null && this.#flavor.sdkHarness?.answerIsFailure.test(`\n${text.replace(/^\n+/u, "")}`)) {
        turn.sdkFailureAt ??= turn.text.length;
        turn.text += notices;
      } else this.#emitTurnProgress(thread, turn, sourceText("status.provider.modelRetryRecovered"));
    }
    if (this.#flavor.unsentBackgroundTurns) {
      const taskTurns = this.#flavor.unsentTaskTurns;
      const id = shownEntryId(update, taskTurns?.toolCallKey);
      if (taskTurns && !id) thread.shownTail = withShownText(thread.shownTail, update);
      else if (id && taskTurns && !thread.shownIds.has(id)) thread.shownTail = EMPTY_SHOWN_TAIL;
      if (id) thread.shownIds.add(id);
    } else if (this.#isHermes() && !turn.unprompted) {
      const id = shownEntryId(update);
      if (id) thread.shownIds.add(id);
    }
    const subagentCall =
      update.sessionUpdate === "tool_call" && this.#flavor.subagentToolCallId?.test(update.toolCallId) === true;
    const replyGoesOn = subagentCall && turn.replyStreaming;
    if (!replyGoesOn && endsAnswerMarker(turn, update)) this.#settleAnswerMarker(thread, turn);
    if (!replyGoesOn && turn.steerCut === "pending" && endsSteeredReply(turn, update))
      this.#closeReplyBeforeSteer(thread, turn);
    if (
      (update.sessionUpdate === "agent_message_chunk" || (update.sessionUpdate === "tool_call" && !subagentCall)) &&
      turn.steerCut !== "pending" &&
      !runFailed
    )
      for (const [messageId, { earlierPrompt }] of turn.unansweredPromptSteers)
        if (!earlierPrompt || Deferred.isDoneUnsafe(earlierPrompt)) turn.unansweredPromptSteers.delete(messageId);
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      if (turn.stoppedAtUsageLimit) return;
      const body = update.content.text.trimStart();
      const reasoningBlock = this.#flavor.replyReasoningBlock?.exec(body)?.[0];
      const received = reasoningBlock
        ? `${turn.text ? update.content.text.slice(0, update.content.text.length - body.length) : ""}${body.slice(reasoningBlock.length)}`
        : update.content.text;
      if (this.#flavor.noiseChunk?.test(update.content.text)) return;
      if (turn.stallCancel !== null && this.#flavor.stallCancelNotice?.test(update.content.text)) return;
      if (this.#flavor.signInLostChunk?.test(update.content.text)) {
        turn.receivedOutput = true;
        turn.signInLost = true;
        turn.failureCause = "authentication";
        turn.providerError = sourceText("error.provider.acpSignInLost", { provider: this.#label });
        return;
      }
      const paymentNeeded = this.#flavor.paymentNeededChunk?.test(update.content.text) === true;
      if (paymentNeeded || this.#flavor.planUsedUpChunk?.test(update.content.text)) {
        logger.warn("An ACP agent sent a plan or payment notice as its answer.", {
          provider: this.provider,
          message: this.#redact(update.content.text.trim()),
        });
        turn.receivedOutput = true;
        turn.failureCause = "usage_limit";
        turn.providerError = sourceText(
          paymentNeeded ? "error.provider.acpPaymentNeeded" : "error.provider.acpPlanUsedUp",
          { provider: this.#label },
        );
        return;
      }
      if (this.#flavor.connectionLostChunk?.test(update.content.text)) {
        turn.receivedOutput = true;
        turn.failureCause = "network";
        turn.providerError = sourceText("error.provider.acpServerLost", { provider: this.#label });
        return;
      }
      if (this.#flavor.modelLimitChunk?.test(update.content.text)) {
        turn.receivedOutput = true;
        turn.failureCause = "rate_limit";
        turn.providerError = sourceText("error.provider.acpModelLimited", { provider: this.#label });
        return;
      }
      if (this.#flavor.providerFailedChunk?.test(update.content.text)) {
        logger.warn("An ACP agent sent a provider error as its answer.", {
          provider: this.provider,
          message: this.#redact(update.content.text.trim()),
        });
        turn.receivedOutput = true;
        turn.failureCause = "provider_internal_error";
        turn.providerError = sourceText("error.provider.acpProviderFailed", { provider: this.#label });
        return;
      }
      if (!turn.text.trim() && this.#flavor.emptyReplyChunk?.test(received)) {
        if (turn.answerOptional || turn.allowEmptyTaskUpdate) return;
        turn.receivedOutput = true;
        turn.failureCause = "empty_answer";
        turn.providerError = sourceText("error.provider.acpNoAnswer", { provider: this.#label });
        return;
      }
      const quota = this.#flavor.sdkHarness?.quota(update.content.text) ?? null;
      if (quota !== null) {
        if (turn.sdkFailureAt !== null) {
          turn.text = turn.text.slice(0, turn.sdkFailureAt);
          turn.sdkFailureAt = null;
        }
        turn.receivedOutput = true;
        turn.failureCause = "usage_limit";
        turn.providerError = quota;
        this.#stopAtUsageLimit(thread, turn);
        return;
      }
      if (this.#flavor.resumesAnswerAfterThought?.report.test(update.content.text)) {
        turn.receivedOutput = true;
        this.#completeThought(thread, turn);
        this.#appendThought(thread, turn, update.content.text.trim());
        this.#completeThought(thread, turn);
        return;
      }
      if (HARNESS_ERROR_CHUNK.test(update.content.text)) {
        const error = update.content.text.trim();
        turn.receivedOutput = true;
        this.#dropCutLeadingThought(thread, turn);
        turn.interruptedAnswer = [turn.text.trim() || turn.interruptedAnswer, error].filter(Boolean).join("\n\n");
        this.#completeThought(thread, turn);
        this.#completeMessage(thread, turn, "commentary");
        this.#appendThought(thread, turn, error);
        this.#completeThought(thread, turn);
        return;
      }
      if (CLEARED_BY_ANSWER.has(turn.failureCause) && update.content.text.trim()) {
        turn.failureCause = null;
        turn.providerError = null;
      }
      const messageId = contentMessageId(update);
      const continuesThought = this.#flavor.leadingTaggedThoughts && turn.leadingThought.thinking;
      if (update.content.text && !continuesThought) this.#completeThought(thread, turn);
      if (startsHarnessText(this.#flavor.sdkHarness, received)) this.#settleAnswerMarker(thread, turn);
      let text = this.#holdAnswerMarker(turn, messageId, received);
      if (!text && (turn.answerMarkerTail || turn.inventedPrompt?.hiding)) {
        turn.replyStreaming = true;
        return;
      }
      const startsWakeReply = turn.wake && turn.text === "";
      if (turn.steerCut === "closed" || startsWakeReply) {
        text = text.replace(/^\n+/u, "");
        if (text && turn.steerCut === "closed") turn.steerCut = "none";
      }
      if (this.#flavor.leadingTaggedThoughts) {
        text = this.#takeLeadingThought(thread, turn, messageId, text);
        if (!text && update.content.text) return;
      }
      const chunk = text;
      if (
        this.#flavor.messagePerId &&
        text &&
        messageId &&
        turn.textMessageId &&
        messageId !== turn.textMessageId &&
        turn.text
      ) {
        if (answersSteer(turn)) this.#holdReply(turn);
        else if (!(turn.steeredReplyId === turn.textMessageId && this.#settleHeldAnswer(turn))) {
          text = `${turn.text.endsWith("\n\n") ? "" : turn.text.endsWith("\n") ? "\n" : "\n\n"}${text}`;
          turn.textMessageStart = turn.text.length + text.length - chunk.length;
        }
      }
      if (text && this.#resendsAnswer()) {
        turn.messageChunks = turn.text && messageId === turn.textMessageId ? turn.messageChunks + 1 : 1;
        const resent = turn.messageChunks > 2 || (turn.messageChunks === 2 && repeatsWholeText(turn.text, text));
        turn.lastChunkAt = resent || reasoningBlock ? turn.text.length : null;
      }
      if (messageId && (text || !turn.textMessageId)) turn.textMessageId = messageId;
      trackSdkFailure(
        turn,
        this.#flavor.sdkHarness,
        (startsWakeReply && isPlanLimitDiagnostic(received)) || (runFailed && holdsRunFailure(turn)) ? received : text,
      );
      const textToolCall = turn.sdkFailureAt === null ? this.#flavor.sdkHarness?.textToolCall : undefined;
      const answerToolCall = turn.sdkFailureAt === null ? this.#flavor.answerToolCall : undefined;
      let released = "";
      if (
        textToolCall &&
        turn.textToolCallAt === null &&
        textToolCall.starts.some((start) => text.trimStart().startsWith(start))
      )
        turn.textToolCallAt = turn.text.length;
      else if (
        (textToolCall || answerToolCall) &&
        (turn.textToolCallAt === 0 || (turn.textToolCallAt === null && !turn.text))
      ) {
        const message = (turn.text + text).trimStart();
        if (
          textToolCall?.starts.some((start) => message.startsWith(start) || start.startsWith(message)) ||
          answerToolCall?.mayStart(message)
        )
          turn.textToolCallAt = 0;
        else if (turn.textToolCallAt === 0) {
          turn.textToolCallAt = null;
          released = turn.text;
        }
      }
      const held = turn.sdkFailureAt !== null || turn.textToolCallAt !== null;
      const counted = !held || (answerToolCall !== undefined && turn.textToolCallAt === 0);
      if (text) text = afterAnswerPause(turn, afterDroppedMarker(turn, text));
      if (counted) {
        const hasChunkText = chunk.trim().length > 0;
        if (hasChunkText || released.trim()) recordAnswerText(turn, "stream");
        if (hasChunkText) {
          turn.attemptText = true;
          this.#replaceRetriedAttempt(thread, turn);
        }
      }
      if (this.#flavor.streamAnswerBeforePromptReturns && text && !held)
        this.#showAnswerText(thread, turn, released + text, !turn.text || released !== "");
      turn.text += text;
      if (text) turn.replyStreaming = true;
      return;
    }
    if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text") {
      if (update.content.text.trim()) turn.reasoned = true;
      const part = update.content.text ? this.#thoughtPart(update) : null;
      const opensPart = part !== null && turn.thoughtPart !== null && part !== turn.thoughtPart;
      turn.thoughtPart = part ?? turn.thoughtPart;
      this.#appendThought(thread, turn, thoughtPartText(turn.thought, opensPart, update.content.text));
      return;
    }
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      turn.allowEmptyTaskUpdate = false;
      turn.receivedOutput = true;
      if (update.sessionUpdate === "tool_call" && !replyGoesOn) {
        if (subagentCall) turn.answeredTextLength = turn.text.length;
        this.#completeThought(thread, turn);
        this.#completeAnswerBeforeWake(thread, turn);
        this.#completeMessage(thread, turn, "commentary");
      }
      if (!turn.stepsCountedAtCall.has(update.toolCallId))
        turn.stepsCountedAtCall.set(update.toolCallId, turn.countedSteps);
      const name = update.name ?? update.title ?? turn.toolNames.get(update.toolCallId) ?? "tool";
      turn.toolNames.set(update.toolCallId, name);
      const toolKind = update.kind ?? turn.toolKinds.get(update.toolCallId) ?? "other";
      turn.toolKinds.set(update.toolCallId, toolKind);
      const swept = this.#isApprovedEditSweep(turn, update, toolKind);
      const withoutResult = this.#commandWithoutResult(turn, update, toolKind);
      const reported = swept ? "completed" : withoutResult ? "failed" : update.status;
      const status = reported ?? turn.toolItems.get(update.toolCallId)?.status;
      const item: ThreadItem = {
        ...(turn.toolItems.get(update.toolCallId) ?? {}),
        id: update.toolCallId,
        type: "toolCall",
        name,
        toolKind,
        ...(status === undefined ? {} : { status }),
        arguments: update.rawInput ?? turn.toolItems.get(update.toolCallId)?.arguments,
        result: (swept ? undefined : update.rawOutput) ?? turn.toolItems.get(update.toolCallId)?.result,
        ...(holdsPicture(update.content) ? { returnedPicture: true } : {}),
        ...(reported === "failed" && update.content ? { error: update.content } : {}),
        ...(withoutResult ? { error: withoutResult } : {}),
      };
      if (status === "in_progress" && turn.toolItems.get(update.toolCallId)?.status !== "in_progress")
        turn.toolStartedAt.set(update.toolCallId, Date.now());
      turn.toolItems.set(update.toolCallId, item);
      if (this.#flavor.startsSubagent?.(update)) turn.subagentSteps.add(update.toolCallId);
      if (update.locations?.length) turn.toolLocations.set(update.toolCallId, update.locations);
      if (this.#holdsUnshownTool(turn, update, reported)) return;
      if (reported === "in_progress" || reported === "completed" || reported === "failed") turn.attemptText = false;
      this.#foldSubagentTool(thread, turn, update.toolCallId, update.content, item);
      const mediaKind = this.#flavor.mediaTools?.kind(update) ?? turn.mediaKinds.get(update.toolCallId);
      if (mediaKind) turn.mediaKinds.set(update.toolCallId, mediaKind);
      const shown =
        mediaKind && this.#flavor.mediaTools ? this.#flavor.mediaTools.item(mediaKind, item, update.content) : item;
      this.emit("notification", {
        method: reported === "completed" || reported === "failed" ? "item/completed" : "item/started",
        params: {
          threadId: thread.id,
          turnId: turn.id,
          filePaths: (update.locations?.length ? update.locations : turn.toolLocations.get(update.toolCallId))?.map(
            (location) => location.path,
          ),
          item: shown,
        },
      });
      const toolPlan = this.#flavor.toolPlan?.(name, update, item.arguments) ?? null;
      if (toolPlan) this.#showPlan(thread, turn, toolPlan);
      if (reported === "completed" || reported === "failed") {
        if (!turn.stopped) {
          const call = toolCallKey(thread.id, update.toolCallId);
          this.#openQuestionToolCalls.get(call)?.abort(PROVIDER_STOPPED_WAITING);
          this.#openPermissionToolCalls.get(call)?.abort(PROVIDER_STOPPED_WAITING);
        }
        if (this.#endedInBackground(turn, update.toolCallId, item)) turn.backgroundEnded = true;
        turn.toolStartedAt.delete(update.toolCallId);
        turn.messages.push(shown);
        turn.toolItems.delete(update.toolCallId);
        turn.toolLocations.delete(update.toolCallId);
        turn.mediaKinds.delete(update.toolCallId);
        const failed = reported === "failed" && !withoutResult;
        this.#countRepeatedStep(thread, turn, update.toolCallId, item, update.content, failed);
        if (!withoutResult) {
          this.#handleLoopGuard(
            thread,
            turn,
            shown,
            update.locations?.map((location) => location.path),
            reported,
          );
        }
      }
      if (
        this.#flavor.unsentBackgroundTurns &&
        ((update.status === "completed" &&
          startsBackgroundTask(update.rawOutput, this.#flavor.backgroundJobTurns === true)) ||
          this.#flavor.unsentTaskTurns?.startsTask(update.toolCallId, update.rawInput))
      ) {
        const pollsAlready = thread.backgroundUntil > 0 && !thread.backgroundTurnsLive;
        thread.backgroundTurnsLive =
          !pollsAlready && this.#sendsBackgroundTurns(startsBackgroundJob(update.rawOutput) ? "jobs" : "tasks");
        this.#watchStartedWork(thread, turn);
      }
      if (this.#isHermes() && update.status === "completed" && startsHermesBackgroundWork(contentText(update.content)))
        this.#watchStartedWork(thread, turn);
      return;
    }
    if (update.sessionUpdate === "plan") this.#showPlan(thread, turn, acpPlanSteps(update.entries));
  }

  #showPlan(thread: AcpThread, turn: AcpTurn, plan: PlanUpdateStep[]): void {
    turn.showedPlanOrCompaction = true;
    this.emit("notification", {
      method: PLAN_UPDATED_METHOD,
      params: { threadId: thread.id, turnId: turn.id, explanation: null, plan },
    });
  }

  #holdAnswerMarker(turn: AcpTurn, messageId: string | null, received: string): string {
    const text = turn.inventedPrompt?.push(received) ?? received;
    const markers = this.#flavor.trailingAnswerMarkers;
    if (!markers) return text;
    const pending = turn.answerMarkerTail + text;
    const tailAt = answerMarkerTailStart(pending, markers);
    turn.answerMarkerTail = pending.slice(tailAt);
    turn.answerMarkerMessageId = messageId;
    return pending.slice(0, tailAt);
  }

  #settleAnswerMarker(thread: AcpThread, turn: AcpTurn): void {
    const invented = turn.inventedPrompt?.end();
    if (invented?.cut) this.#noteInventedPrompt(turn);
    const markers = this.#flavor.trailingAnswerMarkers ?? [];
    const held = turn.answerMarkerTail + (invented?.rest ?? "");
    const tail = invented?.rest ? held.slice(answerMarkerTailStart(held, markers)) : held;
    turn.answerMarkerTail = "";
    if (tail.length < held.length) this.#releaseHeldText(thread, turn, held.slice(0, held.length - tail.length));
    if (!tail) return;
    if (!isAnswerMarker(tail, markers)) {
      this.#releaseHeldText(thread, turn, tail);
      return;
    }
    if (turn.sdkFailureAt === null && turn.textToolCallAt === 0 && turn.text && !turn.text.trim())
      turn.textToolCallAt = null;
    turn.receivedOutput = true;
    if (turn.stallCancel) turn.stallCancel = "answered";
    if (turn.sdkFailureAt === null && turn.textToolCallAt === null && !turn.text.trim()) turn.text = "";
    turn.answerMarkerDropped = turn.text !== "";
  }

  #releaseHeldText(thread: AcpThread, turn: AcpTurn, held: string): void {
    const hiddenBlank = turn.sdkFailureAt === null && turn.textToolCallAt === 0 && !turn.text.trim() ? turn.text : "";
    if (hiddenBlank) turn.textToolCallAt = null;
    recordAnswerText(turn, "stream");
    const text = afterAnswerPause(turn, afterDroppedMarker(turn, held));
    if (this.#flavor.streamAnswerBeforePromptReturns && turn.sdkFailureAt === null && turn.textToolCallAt === null)
      this.#showAnswerText(thread, turn, hiddenBlank + text, !turn.text || hiddenBlank !== "");
    turn.text += text;
  }

  #noteInventedPrompt(turn: AcpTurn): void {
    turn.receivedOutput = true;
    turn.answerMarkerDropped = turn.text !== "";
    if (turn.stallCancel) turn.stallCancel = "answered";
    logger.warn("An ACP agent wrote its next prompt in a reply. OpenBot removed it.", {
      provider: this.provider,
      version: this.#initialization?.agentInfo?.version ?? null,
    });
  }

  #cleanReply(turn: AcpTurn, clean: ((answer: string) => string) | undefined): boolean {
    const reply = clean?.(turn.text) ?? turn.text;
    if (reply === turn.text) return false;
    turn.text = reply;
    logger.warn("An ACP agent wrote tool-call text in a reply. OpenBot removed it.", {
      provider: this.provider,
      version: this.#initialization?.agentInfo?.version ?? null,
    });
    return !reply;
  }

  #holdReply(turn: AcpTurn, phase?: "final_answer"): void {
    if (this.#cleanReply(turn, this.#flavor.withoutLeftoverToolTags)) {
      this.#endMessage(turn);
      return;
    }
    const item = {
      id: turn.itemId,
      type: "agentMessage",
      text: turn.text,
      ...(phase === undefined ? {} : { phase }),
    } satisfies ThreadItem;
    turn.messages.push(item);
    turn.heldReplies.push(item);
    this.#endMessage(turn);
  }

  #closeSteeredResponse(thread: AcpThread, turn: AcpTurn, notification: SessionNotification): void {
    if (!STEER_READ_UPDATES.has(notification.update.sessionUpdate)) return;
    const responseId = this.#flavor.modelResponseId?.(notification) ?? null;
    if (responseId === null || responseId === turn.modelResponseId) return;
    const continuesCutResponse = Boolean(turn.retrying) && !turn.modelResponseEnded;
    turn.modelResponseId = responseId;
    turn.modelResponseEnded = false;
    if (!turn.steered || continuesCutResponse) return;
    this.#closeReplyBeforeSteer(thread, turn);
    this.#settleHeldReplies(thread, turn, "commentary");
  }

  #closeReplyBeforeSteer(thread: AcpThread, turn: AcpTurn): void {
    this.#completeThought(thread, turn);
    turn.steerCut = "none";
    if (this.#settleHeldAnswer(turn, "final_answer")) return;
    if (!turn.text.trim() || turn.sdkFailureAt !== null || turn.textToolCallAt !== null) return;
    this.#holdReply(turn, "final_answer");
    turn.steerCut = "closed";
  }

  #settleHeldAnswer(turn: AcpTurn, phase?: "final_answer"): boolean {
    const answerToolCall = this.#flavor.answerToolCall;
    if (!answerToolCall || turn.textToolCallAt !== 0 || turn.sdkFailureAt !== null || !turn.text.trim()) return false;
    if (answerToolCall.whole(turn.text)) this.#endMessage(turn);
    else this.#holdReply(turn, phase);
    return true;
  }

  #settleHeldReplies(thread: AcpThread, turn: AcpTurn, phase: "commentary" | "final_answer"): void {
    for (const held of turn.heldReplies.splice(0)) {
      held.phase ??= phase;
      this.emit("notification", {
        method: "item/completed",
        params: { threadId: thread.id, turnId: turn.id, item: held },
      });
    }
    if (phase === "final_answer") {
      if (turn.interruptedAnswer && !turn.text.trim()) turn.text = turn.interruptedAnswer;
      turn.interruptedAnswer = null;
    }
  }

  #holdsUnshownTool(turn: AcpTurn, update: AcpToolCallUpdate, reported: string | null | undefined): boolean {
    if (!this.#flavor.attemptRetry) return false;
    const id = update.toolCallId;
    const waitsForInput = reported === "pending" && isEmptyToolInput(update.rawInput);
    if (update.sessionUpdate === "tool_call" && waitsForInput) {
      turn.unshownTools.add(id);
      return true;
    }
    if (!turn.unshownTools.has(id)) return false;
    if (reported === "failed") {
      turn.heldToolFailures.set(id, update);
      return true;
    }
    if (waitsForInput) return true;
    turn.unshownTools.delete(id);
    return false;
  }

  #releaseHeldToolFailures(thread: AcpThread, turn: AcpTurn): void {
    for (const [id, failure] of turn.heldToolFailures) {
      turn.heldToolFailures.delete(id);
      turn.unshownTools.delete(id);
      this.#applyTurnUpdate(thread, turn, failure);
    }
  }

  #forgetUnshownTools(turn: AcpTurn): void {
    for (const id of turn.unshownTools) {
      turn.toolItems.delete(id);
      turn.toolNames.delete(id);
      turn.toolKinds.delete(id);
      turn.toolLocations.delete(id);
      turn.mediaKinds.delete(id);
    }
    turn.unshownTools.clear();
    turn.heldToolFailures.clear();
  }

  #closeRetriedAttempt(thread: AcpThread, turn: AcpTurn): void {
    this.#forgetUnshownTools(turn);
    this.#dropCutLeadingThought(thread, turn);
    if (!turn.attemptText) return;
    turn.attemptText = false;
    this.#completeThought(thread, turn);
    const cutItemId = turn.itemId;
    this.#completeMessage(thread, turn, "commentary");
    if (turn.messages.some((item) => item.id === cutItemId)) turn.retriedAttemptItemId = cutItemId;
    else this.#showRetryNote(thread, turn);
    turn.repeatedTexts.delete("commentary");
  }

  #completeWaitText(thread: AcpThread, turn: AcpTurn): void {
    this.#settleHeldReplies(thread, turn, "final_answer");
    const itemId = turn.itemId;
    const counted = turn.repeatedTexts.get("commentary");
    turn.repeatedTexts.delete("commentary");
    this.#completeMessage(thread, turn, "commentary");
    if (counted) turn.repeatedTexts.set("commentary", counted);
    else turn.repeatedTexts.delete("commentary");
    if (turn.messages.some((item) => item.id === itemId)) turn.waitTextItemId = itemId;
  }

  #answerWithWaitText(thread: AcpThread, turn: AcpTurn, status: string): void {
    const id = turn.waitTextItemId;
    turn.waitTextItemId = null;
    if (id === null || status !== "completed" || turn.stopped || turn.providerError !== null) return;
    const index = turn.messages.findIndex((item) => item.id === id);
    const waitText = turn.messages[index];
    if (waitText === undefined) return;
    const answered = turn.messages
      .slice(index + 1)
      .some((item) => item.type === "agentMessage" && item.phase === "final_answer" && item.text?.trim());
    if (answered) return;
    const item = { ...waitText, phase: "final_answer" } satisfies ThreadItem;
    turn.messages[index] = item;
    this.emit("notification", { method: "item/completed", params: { threadId: thread.id, turnId: turn.id, item } });
  }

  #showRetryNote(thread: AcpThread, turn: AcpTurn): void {
    if (turn.retryNoteShown) return;
    turn.retryNoteShown = true;
    turn.text = sourceText("status.provider.modelAttemptRetried", { provider: this.#label });
    this.#completeMessage(thread, turn, "commentary");
  }

  #replaceRetriedAttempt(thread: AcpThread, turn: AcpTurn): void {
    const id = turn.retriedAttemptItemId;
    if (id === null) return;
    turn.retriedAttemptItemId = null;
    const index = turn.messages.findIndex((item) => item.id === id);
    if (index < 0) return;
    const replacedAttempt = turn.retryNoteShown;
    turn.retryNoteShown = true;
    const item = {
      id,
      type: "agentMessage",
      phase: "commentary",
      text: replacedAttempt ? "" : sourceText("status.provider.modelAttemptRetried", { provider: this.#label }),
      ...(replacedAttempt ? { replacedAttempt } : {}),
    } satisfies ThreadItem;
    turn.messages[index] = item;
    this.emit("notification", { method: "item/completed", params: { threadId: thread.id, turnId: turn.id, item } });
  }

  #completeMessage(
    thread: AcpThread,
    turn: AcpTurn,
    phase: "commentary" | "final_answer",
    mark: { failureReport?: true; beforeWake?: true } = {},
  ): void {
    if (this.#flavor.leadingTaggedThoughts) this.#releaseLeadingThought(thread, turn);
    this.#settleAnswerMarker(thread, turn);
    this.#settleHeldReplies(thread, turn, phase);
    if (!turn.quietCallText && this.#cleanReply(turn, this.#flavor.withoutLeftoverToolTags)) {
      this.#endMessage(turn);
      return;
    }
    const textToolCallAt = turn.textToolCallAt;
    if (textToolCallAt !== null) {
      const held = turn.text.slice(textToolCallAt);
      if (
        !turn.quietCallText &&
        (this.#flavor.sdkHarness?.textToolCall?.whole.test(held) ||
          (textToolCallAt === 0 && this.#flavor.answerToolCall?.whole(held)))
      ) {
        turn.text = turn.text.slice(0, textToolCallAt);
        if (!turn.text.trim()) {
          this.#endMessage(turn);
          return;
        }
      } else if (held.trim() && turn.sdkFailureAt === null) recordAnswerText(turn, "buffer");
    }
    const failureAt = turn.sdkFailureAt;
    if (
      phase === "commentary" &&
      failureAt !== null &&
      ignoreEmptyAnswer(turn, this.#flavor.sdkHarness?.emptyOutputFailure, turn.text.slice(failureAt))
    ) {
      turn.text = turn.text.slice(0, failureAt);
      if (!turn.text) {
        this.#endMessage(turn);
        return;
      }
    }
    if (!turn.text) return;
    const item = {
      id: turn.itemId,
      type: "agentMessage",
      phase,
      text: turn.text,
      ...mark,
    } satisfies ThreadItem;
    turn.messages.push(item);
    this.emit("notification", { method: "item/completed", params: { threadId: thread.id, turnId: turn.id, item } });
    this.#noteTextDuringCommands(turn, item, phase === "commentary" && mark.beforeWake !== true);
    if (phase === "commentary") this.#countRepeatedText(thread, turn, "commentary", turn.text);
    this.#endMessage(turn);
  }

  #noteTextDuringCommands(turn: AcpTurn, item: ThreadItem, hidden: boolean): void {
    const reply = turn.replyDuringCommands;
    if (reply === null || !item.text?.trim()) return;
    if (!hidden) reply.lastNote = null;
    else if (reply.lastNote === null || !onlyAnnouncesNextStep(item.text)) reply.lastNote = item;
  }

  #noteCommandEnd(thread: AcpThread, turn: AcpTurn, update: SessionUpdate): void {
    const reply = turn.replyDuringCommands;
    if (reply === null || update.sessionUpdate !== "tool_call_update") return;
    if (update.status !== "completed" && update.status !== "failed") return;
    if (!reply.commands.delete(update.toolCallId)) return;
    const agentWaits = thread.responseEndedAt !== null;
    if (!agentWaits && reply.commands.size > 0) return;
    if (!turn.text.trim() || onlyAnnouncesNextStep(turn.text)) this.#keepReplyDuringCommands(thread, turn);
    else reply.textOpenAtEnd = true;
  }

  #keepReplyDuringCommands(thread: AcpThread, turn: AcpTurn): void {
    const note = turn.replyDuringCommands?.lastNote;
    turn.replyDuringCommands = null;
    if (!note || turn.stopped || turn.quietNoUpdate) return;
    note.beforeWake = true;
    this.emit("notification", {
      method: "item/completed",
      params: { threadId: thread.id, turnId: turn.id, item: { ...note, keptNote: true } },
    });
  }

  #endedInBackground(turn: AcpTurn, id: string, item: ThreadItem): boolean {
    return turn.text.length > turn.lastResponse.end || this.#leftInBackground(turn, id, item);
  }

  #leftInBackground(turn: AcpTurn, id: string, item: ThreadItem): boolean {
    if (isString(item.name) && this.#flavor.selfWakeTools?.test(item.name)) return true;
    const startedAt = turn.toolStartedAt.get(id);
    if (item.toolKind !== "execute" || startedAt === undefined) return false;
    const wait = this.#flavor.commandBackgroundWaitMs?.(this.options.argv, item.arguments) ?? null;
    return wait !== null && Date.now() - startedAt >= wait;
  }

  #endResponse(thread: AcpThread, turn: AcpTurn): void {
    const { start, end, background } = turn.lastResponse;
    const previous = turn.text.slice(start, end).trim();
    const current = turn.text.slice(end).trim();
    const retried = current !== "" && (current.startsWith(previous) || previous.startsWith(current));
    if (background && !retried) turn.answeredTextLength = end;
    turn.lastResponse = {
      start: end,
      end: turn.text.length,
      background:
        turn.backgroundEnded ||
        (thread.workHold?.commands.size ?? 0) > 0 ||
        [...turn.toolItems.values()].some(runsInBackground),
    };
    turn.backgroundEnded = false;
  }

  #completeAnswerBeforeWake(thread: AcpThread, turn: AcpTurn): void {
    const reply = turn.replyDuringCommands;
    if (reply?.textOpenAtEnd && turn.answeredTextLength === 0) {
      if (reply.lastNote !== null && onlyAnnouncesNextStep(turn.text)) this.#keepReplyDuringCommands(thread, turn);
      else turn.answeredTextLength = turn.text.length;
    }
    const answer = turn.text.slice(0, turn.answeredTextLength);
    const note = turn.text.slice(turn.answeredTextLength);
    if (
      !answer.trim() ||
      turn.sdkFailureAt !== null ||
      turn.textToolCallAt !== null ||
      turn.stopped ||
      turn.quietNoUpdate
    )
      return;
    turn.text = answer;
    this.#completeMessage(thread, turn, "commentary", { beforeWake: true });
    if (note.trim()) turn.text = note;
  }

  #endMessage(turn: AcpTurn): void {
    if (turn.replyDuringCommands?.textOpenAtEnd) turn.replyDuringCommands = null;
    this.#clearMessage(turn);
    turn.answerPaused = false;
    turn.itemId = acpNoteIdBeforeSteers(
      `${turn.id}:assistant:${turn.messages.length}`,
      turn.steersAfterResponse?.ids ?? [],
    );
  }

  #clearMessage(turn: AcpTurn): void {
    turn.text = "";
    resetResponses(turn);
    turn.sdkFailureAt = null;
    turn.textToolCallAt = null;
    turn.answerMarkerTail = "";
    turn.answerMarkerDropped = false;
    turn.inventedPrompt?.end();
    turn.textMessageId = null;
    turn.textMessageStart = 0;
    turn.leadingThought = new LeadingThoughtSplitter();
    turn.steeredReplyId = null;
    turn.replyStreaming = false;
    turn.steerCut = "none";
    turn.messageChunks = 0;
    turn.lastChunkAt = null;
  }

  #takeLeadingThought(thread: AcpThread, turn: AcpTurn, messageId: string | null, text: string): string {
    if (messageId && turn.leadingThought.messageId && messageId !== turn.leadingThought.messageId)
      this.#releaseLeadingThought(thread, turn);
    turn.leadingThought.messageId ??= messageId;
    const { thought, answer } = turn.leadingThought.feed(text);
    if (thought) this.#appendLeadingThought(thread, turn, thought);
    if (answer) this.#completeThought(thread, turn);
    return answer;
  }

  #appendLeadingThought(thread: AcpThread, turn: AcpTurn, thought: string): void {
    turn.leadingThought.thoughtFrom ??= turn.thoughtStarted ? turn.thought.length : 0;
    turn.reasoned = true;
    this.#appendThought(thread, turn, thought);
  }

  #releaseLeadingThought(thread: AcpThread, turn: AcpTurn): void {
    const { messageId, thinking } = turn.leadingThought;
    const { thought, answer } = turn.leadingThought.release();
    if (thought) this.#appendLeadingThought(thread, turn, thought);
    if (thinking) this.#completeThought(thread, turn);
    if (answer)
      this.#applyTurnUpdate(thread, turn, {
        sessionUpdate: "agent_message_chunk",
        ...(messageId ? { messageId } : {}),
        content: { type: "text", text: answer },
      });
    turn.leadingThought = new LeadingThoughtSplitter();
  }

  #resendsAnswer(): boolean {
    return this.#flavor.resendsAnswer === true || this.#isHermes();
  }

  #dropCutLeadingThought(thread: AcpThread, turn: AcpTurn): void {
    const { thinking, thoughtFrom } = turn.leadingThought;
    turn.leadingThought = new LeadingThoughtSplitter();
    if (!thinking || thoughtFrom === null || !turn.thoughtStarted) return;
    turn.thought = turn.thought.slice(0, thoughtFrom);
    this.#completeThought(thread, turn);
  }

  #dropStreamedCopy(turn: AcpTurn): void {
    if (turn.lastChunkAt === null) return;
    const streamed = turn.text.slice(0, turn.lastChunkAt).trim();
    const last = turn.text.slice(turn.lastChunkAt);
    if (streamed && last.includes(streamed)) turn.text = last.replace(/^(?:[ \t]*\n)+/u, "");
    turn.lastChunkAt = null;
  }

  #appendThought(thread: AcpThread, turn: AcpTurn, text: string): void {
    const resumes =
      this.#flavor.resumesAnswerAfterThought !== undefined &&
      turn.text.trim() !== "" &&
      turn.sdkFailureAt === null &&
      turn.textToolCallAt === null;
    if (resumes) turn.answerPaused = true;
    else if (!this.#flavor.thoughtsInsideAnswer) this.#completeMessage(thread, turn, "commentary");
    if (!turn.thoughtStarted) {
      turn.thoughtStarted = true;
      this.emit("notification", {
        method: "item/started",
        params: {
          threadId: thread.id,
          turnId: turn.id,
          item: { id: turn.thoughtItemId, type: "agentMessage", phase: "commentary" },
        },
      });
    }
    turn.thought += text;
    this.emit("notification", {
      method: "item/agentMessage/delta",
      params: { threadId: thread.id, turnId: turn.id, itemId: turn.thoughtItemId, delta: text },
    });
  }

  #completeThought(thread: AcpThread, turn: AcpTurn): void {
    if (!turn.thoughtStarted) return;
    const item = {
      id: turn.thoughtItemId,
      type: "agentMessage",
      phase: "commentary",
      text: turn.thought,
    } satisfies ThreadItem;
    turn.messages.push(item);
    this.emit("notification", { method: "item/completed", params: { threadId: thread.id, turnId: turn.id, item } });
    this.#countRepeatedText(thread, turn, "thought", turn.thought);
    turn.thought = "";
    turn.thoughtStarted = false;
    turn.thoughtPart = null;
    turn.leadingThought.thoughtFrom = null;
    turn.thoughtItemId = `${turn.id}:thought:${turn.messages.length}`;
  }

  #thoughtPart(update: SessionNotification["update"]): string | null {
    const id = contentMessageId(update);
    return id !== null && this.#flavor.thoughtPartIds?.test(id) ? id : null;
  }

  #countRepeatedStep(
    thread: AcpThread,
    turn: AcpTurn,
    id: string,
    step: ThreadItem,
    content: unknown,
    failed: boolean,
  ): void {
    if (turn.unprompted || turn.endedStepIds.has(id)) return;
    turn.endedStepIds.add(id);
    if (!failed && waitsOrPolls(step)) {
      turn.recentSteps = [];
      turn.repeatedTexts.clear();
      turn.toolFailures = null;
      return;
    }
    const output = JSON.stringify(step.error ?? step.result ?? content ?? null);
    if (!turn.recentSteps.some((recent) => recent.output === output)) turn.repeatedTexts.clear();
    const key = JSON.stringify([step.name, step.arguments ?? null, output]);
    if (calledBeforeSameStepEnded(turn, id, key)) return;
    turn.countedSteps += 1;
    turn.recentSteps = [...turn.recentSteps, { key, output, failed, order: turn.countedSteps }].slice(
      -ACP_REPEATED_STEPS * ACP_REPEATED_STEP_CYCLE,
    );
    turn.toolFailures = nextToolFailures(turn.toolFailures, id, step, failed);
    const repeated =
      repeatsSteps(turn.recentSteps) ?? (this.#keepsFailingTool(thread, turn) ? "error.agent.toolLoopStopped" : null);
    if (repeated) this.#stopRepeatingTurn(thread, turn, repeated);
  }

  #keepsFailingTool(thread: AcpThread, turn: AcpTurn): boolean {
    const failures = turn.toolFailures;
    if (!failures || failures.callIds.length < failures.checkAt) return false;
    const turnStart = Math.floor(turn.startedAt * 1_000);
    const replies = this.options.failedReplies?.(thread.id, failures.callIds, turnStart) ?? 0;
    turn.toolFailures = { ...failures, checkAt: failures.callIds.length + ACP_REPEATED_STEPS - replies };
    return replies >= ACP_REPEATED_STEPS;
  }

  #countRepeatedText(thread: AcpThread, turn: AcpTurn, kind: AcpTextKind, text: string): void {
    if (turn.unprompted) return;
    const key = text.trim();
    if (key.length < ACP_REPEATED_TEXT_MIN_LENGTH) return;
    const last = turn.repeatedTexts.get(kind);
    const count = last?.key === key ? last.count + 1 : 1;
    turn.repeatedTexts.set(kind, { key, count });
    if (count >= ACP_REPEATED_STEPS) this.#stopRepeatingTurn(thread, turn, "error.agent.repeatedStepStopped");
  }

  #stopRepeatingTurn(thread: AcpThread, turn: AcpTurn, reason: RepeatedStepStop): void {
    if (turn.stopped || turn.stoppedByOpenBot) return;
    turn.quietStop = turn.quietNoUpdate;
    if (!turn.quietStop) turn.failureCause = "turn_limit";
    turn.stoppedByOpenBot = true;
    Effect.runFork(
      Effect.gen({ self: this }, function* () {
        yield* this.#cancelSession(thread).pipe(Effect.ignore);
        if (turn.quietStop) {
          yield* this.#abandonTurn(thread, turn, "interrupted", null);
          return;
        }
        yield* this.#abandonTurn(
          thread,
          turn,
          "failed",
          sourceText(reason, {
            provider: this.options.customEndpoint?.(thread.currentModelId)?.name ?? this.#label,
          }),
        );
      }).pipe(Effect.forkIn(this.#scope)),
    );
  }

  #cancelSession(thread: AcpThread): Effect.Effect<void, ProviderClientOperationError> {
    return Effect.suspend(() => {
      thread.workHold?.commands.clear();
      return providerCall(() => this.#sessionConnection(thread).cancel({ sessionId: thread.id }));
    });
  }

  #stopAtUsageLimit(thread: AcpThread, turn: AcpTurn): void {
    if (turn.stopped || turn.stoppedByOpenBot || turn.stoppedAtUsageLimit || turn.completing) return;
    turn.stoppedAtUsageLimit = true;
    Effect.runFork(this.#endAtUsageLimit(thread, turn).pipe(Effect.forkIn(this.#scope, { startImmediately: true })));
  }

  readonly #endAtUsageLimit = Effect.fn("AcpAgentClient.endAtUsageLimit")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
  ) {
    turn.stoppedAtUsageLimit = true;
    yield* this.#cancelSession(thread).pipe(Effect.timeoutOption(ACP_STOP_GRACE_MS), Effect.ignore);
    if (turn.task) yield* Fiber.await(turn.task).pipe(Effect.timeoutOption(ACP_STOP_GRACE_MS));
    if (turn.stopped) return;
    yield* this.#abandonTurn(thread, turn, "failed", usageLimitFailure(turn));
  });

  #handleLoopGuard(
    thread: AcpThread,
    turn: AcpTurn,
    item: ThreadItem,
    filePaths: readonly string[] | undefined,
    status: "completed" | "failed",
  ): void {
    if (turn.unprompted || turn.stopped) return;
    const errorText =
      typeof item.error === "string"
        ? item.error
        : Array.isArray(item.error)
          ? item.error
              .map((part) => (typeof part === "object" && part && "text" in part ? String(part.text) : ""))
              .join(" ")
          : typeof item.result === "string"
            ? item.result
            : undefined;
    const decision = this.#loopGuards.get(thread.agentId, thread.id).record({
      name: typeof item.name === "string" ? item.name : "tool",
      toolKind: typeof item.toolKind === "string" ? item.toolKind : undefined,
      arguments: item.arguments,
      filePaths,
      status,
      errorText,
    });
    if (decision.action === "allow") return;

    if (decision.action === "steer") {
      const steer = this.#steerExtension;
      const byPrompt = this.#steersByPrompt;
      if (steer || byPrompt) {
        const blocks: ContentBlock[] = [{ type: "text", text: decision.message }];
        Effect.runFork(
          Effect.gen({ self: this }, function* () {
            if (steer) yield* this.#steerSession(steer, thread, turn, null, blocks);
            else yield* turn.steerLock.withPermit(this.#steerByPrompt(thread, turn, blocks, false, null));
          }).pipe(Effect.ignore, Effect.forkIn(this.#scope)),
        );
        return;
      }
    }

    Effect.runFork(
      Effect.gen({ self: this }, function* () {
        turn.failureCause = "turn_limit";
        yield* providerCall(() => this.#sessionConnection(thread).cancel({ sessionId: thread.id })).pipe(Effect.ignore);
        yield* this.#abandonTurn(
          thread,
          turn,
          "failed",
          sourceText("error.agent.toolLoopStopped", {
            provider: this.options.customEndpoint?.(thread.currentModelId)?.name ?? this.#label,
          }),
        );
      }).pipe(Effect.forkIn(this.#scope)),
    );
  }

  readonly #abandonTurn = Effect.fn("AcpAgentClient.abandonTurn")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
    status: "interrupted" | "failed",
    error: string | null,
  ) {
    if (thread.activeTurn !== turn || turn.completing) return;
    if (this.#supportsSessionResume || this.#loadsSessions) {
      thread.needsResume = true;
      thread.abandonedTurn = true;
      if (turn.stopped && this.#flavor.restartsWhenStopStaysBusy)
        this.#stoppedBusySessions.set(thread.id, { refusals: 0, stoppedAt: Date.now() });
    }
    turn.abandoned = true;
    if (turn.task) yield* Fiber.interrupt(turn.task);
    yield* this.#completeTurn(thread, turn, status, error);
  });

  readonly #watchStall = Effect.fn("AcpAgentClient.watchStall")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
  ) {
    let answeredAt = 0;
    let checkedAt = 0;
    while (thread.activeTurn === turn && !turn.completing && !turn.stopped) {
      const limit = this.#turnStallLimit(thread);
      if (this.#flavor.promptOpenForBackgroundTasks) {
        const silentFor = Date.now() - Math.max(turn.lastActivityAt, answeredAt);
        if (silentFor < limit) {
          const asleep = yield* sleepMeasuringSystemSleep(Math.min(limit - silentFor, ACP_STALL_CHECK_MS));
          turn.lastActivityAt = skipSystemSleep(turn.lastActivityAt, asleep);
          if (answeredAt > 0) answeredAt = skipSystemSleep(answeredAt, asleep);
          continue;
        }
        if (yield* this.#endIfUnresponsive(thread)) return;
        answeredAt = Date.now();
        if (yield* this.#endSilentTurn(thread, turn)) return;
        continue;
      }
      const silentFor = Date.now() - turn.lastActivityAt;
      const silenceLimit = this.#silenceLimit(thread, turn, limit) + (turn.retryWaitMs ?? 0);
      if (silentFor < silenceLimit) {
        const endpoint = this.options.customEndpoint?.(thread.currentModelId);
        const checkIn = this.#endpointCheckIn(turn, endpoint, checkedAt);
        if (checkIn > 0 || !endpoint?.answers) {
          const asleep = yield* sleepMeasuringSystemSleep(
            Math.min(silenceLimit - silentFor, limit, checkIn, ACP_STALL_CHECK_MS),
          );
          turn.lastActivityAt = skipSystemSleep(turn.lastActivityAt, asleep);
          if (checkedAt > 0) checkedAt = skipSystemSleep(checkedAt, asleep);
          continue;
        }
        checkedAt = Date.now();
        const unreachable = yield* this.#endpointUnreachable(endpoint.answers);
        if (!unreachable || turn.lastActivityAt >= checkedAt || !waitsOnModel(turn)) continue;
        if (thread.activeTurn !== turn || turn.completing || turn.stopped) return;
        this.emit("diagnostic", `${this.#label} could not connect to its model endpoint; ending turn ${turn.id}.`);
        const failure = sourceText("error.agent.endpointUnreachable", { provider: this.#providerName(thread) });
        return yield* this.#endStalledTurn(thread, turn, silentFor, limit, "network", failure);
      }
      yield* this.#endStalledTurn(thread, turn, silentFor, limit);
    }
  });

  readonly #endpointUnreachable = Effect.fn("AcpAgentClient.endpointUnreachable")(function* (
    this: AcpAgentClient,
    answers: Effect.Effect<boolean>,
  ) {
    const recheckMs = Math.min(this.options.endpointCheckMs ?? ACP_ENDPOINT_CHECK_MS, ACP_ENDPOINT_RECHECK_MS);
    return !(yield* answers) && !(yield* Effect.sleep(recheckMs).pipe(Effect.andThen(answers)));
  });

  #endpointCheckIn(turn: AcpTurn, endpoint: AcpCustomEndpoint | null | undefined, checkedAt: number): number {
    if (!endpoint?.answers || !waitsOnModel(turn)) return Number.POSITIVE_INFINITY;
    const checkMs = this.options.endpointCheckMs ?? ACP_ENDPOINT_CHECK_MS;
    return Math.max(turn.lastActivityAt, checkedAt) + checkMs - Date.now();
  }

  readonly #endStalledTurn = Effect.fn("AcpAgentClient.endStalledTurn")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
    silentFor: number,
    limit: number,
    cause: CauseCode = "stalled",
    failure = this.#stallFailure(thread, turn),
  ) {
    if (usageLimitFailure(turn) !== null) {
      yield* this.#endAtUsageLimit(thread, turn);
      return;
    }
    this.emit("diagnostic", `${this.#label} sent nothing for ${silentFor} ms; ending turn ${turn.id}.`);
    turn.stallCancel = "waiting";
    yield* this.#cancelSession(thread).pipe(Effect.ignore);
    if (turn.task) yield* Fiber.await(turn.task).pipe(Effect.timeoutOption(Math.min(ACP_STOP_GRACE_MS, limit)));
    if (thread.activeTurn !== turn || turn.completing || turn.stopped) return;
    turn.failureCause = cause;
    turn.stoppedByOpenBot = true;
    yield* this.#abandonTurn(thread, turn, "failed", failure);
  });

  #modelStallMs(thread: AcpThread, agentLimit: number): number {
    const endpoint = this.options.customEndpoint?.(thread.currentModelId);
    if (endpoint) return endpoint.stallMs ?? agentLimit;
    return agentLimit * (this.#flavor.modelStallFactor?.(thread.currentModelId) ?? 1);
  }

  #truncatedContextUse(thread: AcpThread, endpoint: AcpCustomEndpoint | null): AcpContextUse | null {
    const reported = thread.reportedWindow?.model === thread.currentModelId ? thread.reportedWindow.size : null;
    const size = endpoint?.contextWindow ?? reported;
    if (size === null) return null;
    const used = this.options.truncatedReplyTokens?.(thread.id) ?? null;
    return used === null ? null : { used, size };
  }

  #stalledWithoutWork(turn: AcpTurn): boolean {
    return (
      this.#flavor.stallMovesToBackup === true &&
      turn.failureCause === "stalled" &&
      turn.stoppedByOpenBot &&
      !turn.receivedOutput &&
      !turn.reasoned &&
      turn.text.length === 0 &&
      turn.toolNames.size === 0
    );
  }

  #stallFailure(thread: AcpThread, turn: AcpTurn): string {
    const openStep = [...turn.toolItems.values()].at(-1);
    const step = openStep ? toolProgressText(openStep, false, (text) => this.#redact(text)) : null;
    return step
      ? sourceText("error.agent.stepStalled", { detail: step })
      : sourceText("error.agent.turnStalled", { provider: this.#providerName(thread) });
  }

  #turnStallLimit(thread: AcpThread): number {
    const agentLimit = this.options.turnStallMs ?? this.#flavor.turnStallMs ?? ACP_TURN_STALL_MS;
    const grace = this.#flavor.modelRetryUpdate ? ACP_MODEL_RETRY_GRACE : 1;
    return this.#modelStallMs(thread, agentLimit) * grace;
  }

  #silenceLimit(thread: AcpThread, turn: AcpTurn, limit: number): number {
    if (turn.waitingOnUser > 0) return Number.POSITIVE_INFINITY;
    if (turn.compacting) return Math.max(limit, ACP_COMPACTION_STALL_MS);
    if (awaitsCompaction(turn) && this.servesLocalModel(thread.id))
      return Math.max(limit, LOCAL_MODEL_COMPACTION_TIMEOUT_MS);
    if (turn.toolItems.size === 0) return limit;
    if (turn.openbotToolCalls > 0 || this.#flavor.openToolStallMs === undefined) return Number.POSITIVE_INFINITY;
    if (this.#onlyRunsCommands(thread, turn)) return Number.POSITIVE_INFINITY;
    if (this.#flavor.awaitedCommandStallMs !== undefined && this.#onlyAwaitsCommands(turn))
      return Math.max(limit, this.#flavor.awaitedCommandStallMs);
    if ([...turn.toolItems.keys()].some((id) => turn.subagentSteps.has(id))) return Number.POSITIVE_INFINITY;
    return Math.max(limit, this.#flavor.openToolStallMs);
  }

  #onlyRunsCommands(thread: AcpThread, turn: AcpTurn): boolean {
    const runsCommand = this.#flavor.runsCommand;
    const approvalCanBeLost = turn.unprompted && !thread.backgroundTurnsLive;
    if (runsCommand === undefined || approvalCanBeLost) return false;
    const open = [...turn.toolItems.values()].filter((step) => step.status !== "failed");
    return open.length > 0 && open.every(runsCommand);
  }

  #onlyAwaitsCommands(turn: AcpTurn): boolean {
    const open = [...turn.toolItems.values()].filter((step) => step.status !== "failed");
    return (
      this.#backgroundCommandIds(turn).length > 0 &&
      open.every((step) => step.toolKind === "execute" && step.status === "in_progress")
    );
  }

  readonly #endSilentTurn = Effect.fn("AcpAgentClient.endSilentTurn")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
  ) {
    const limit = this.#flavor.silentTurnLimitMs;
    const silentFor = Date.now() - turn.lastActivityAt;
    if (limit === undefined || turn.awaitingCommands || silentFor < this.#silenceLimit(thread, turn, limit))
      return false;
    if (thread.activeTurn !== turn || turn.completing || turn.stopped) return false;
    if (usageLimitFailure(turn) !== null) {
      yield* this.#endAtUsageLimit(thread, turn);
      return true;
    }
    const sdkHarness = this.#flavor.sdkHarness;
    const logged =
      sdkHarness?.silentFailure?.(this.options.argv, thread.id, turn.startedAt, this.#chatProcess(thread)) ?? null;
    this.emit("diagnostic", `${this.#label} sent nothing for ${silentFor} ms; ending turn ${turn.id}.`);
    if (logged) this.emit("diagnostic", this.#redact(logged));
    const accountDisabled = logged !== null && sdkHarness?.accountDisabled?.test(logged) === true;
    const cause = accountDisabled ? "authentication" : logged ? classifyFailure(logged) : "stalled";
    turn.providerForbidden = logged !== null && isForbiddenReply(logged);
    turn.failureCause =
      cause === "unknown"
        ? (sdkHarness?.fallbackCause?.(
            logged ?? "",
            turn.text.length > 0 || turn.reasoned || turn.toolNames.size > 0 || this.#answeredOnModel(thread),
          ) ?? cause)
        : cause;
    turn.stoppedByOpenBot = true;
    const failure = logged && sdkHarness ? sdkHarness.turnFailure(logged) : this.#stallFailure(thread, turn);
    yield* this.#cancelSession(thread).pipe(Effect.ignore);
    yield* this.#abandonTurn(thread, turn, "failed", failure);
    return true;
  });

  readonly #endIfUnresponsive = Effect.fn("AcpAgentClient.endIfUnresponsive")(function* (
    this: AcpAgentClient,
    thread?: AcpThread,
  ) {
    const transport = thread?.transport ?? this.#transport;
    if (!this.#flavor.promptOpenForBackgroundTasks || this.#probing || !transport.running) return false;
    this.#probing = true;
    const probedAt = Date.now();
    const hung = yield* Effect.gen({ self: this }, function* () {
      const connection = yield* providerSync(() => transport.requireConnection());
      const cwd = this.options.discoveryCwd?.() ?? process.cwd();
      yield* providerCall(() => connection.resumeSession({ sessionId: NO_SESSION_ID, cwd, mcpServers: [] })).pipe(
        this.#backgroundTimeout("session/resume"),
      );
    }).pipe(
      Effect.as(false),
      Effect.catch((failure) => Effect.succeed(failure.cause instanceof TimeoutError)),
      Effect.ensuring(
        Effect.sync(() => {
          this.#probing = false;
        }),
      ),
    );
    if (!hung || !transport.running) return false;
    if (transport.lastStdoutAt >= probedAt) {
      this.emit(
        "diagnostic",
        `${this.#label} did not answer a check in ${Date.now() - probedAt} ms but still sends ACP messages; keeping its process.`,
      );
      return false;
    }
    this.emit("diagnostic", `${this.#label} did not answer a check in ${Date.now() - probedAt} ms.`);
    if (thread && transport !== this.#transport) {
      const turn = thread.activeTurn;
      const message = sourceText("error.provider.acpUnresponsive", { provider: this.#label });
      if (turn) {
        turn.failureCause = "timeout";
        yield* this.#abandonTurn(thread, turn, "failed", message);
      }
      thread.needsResume = true;
      yield* transport.stop(Effect.void).pipe(Effect.ignore);
      return true;
    }
    yield* this.#endAgentProcess(sourceText("error.provider.acpUnresponsive", { provider: this.#label }));
    return true;
  });

  #boundSessionOpen<A>(
    request: Effect.Effect<A, ProviderClientOperationError>,
    method: string,
    sessionTransport: AcpConnection | null,
  ) {
    const opened = request.pipe(
      Effect.catchIf(
        (failure) =>
          method === "session/new" ? this.#newSessionRecovers(failure.cause) : this.#openWaitEnded(failure.cause),
        () => {
          logger.warn("An ACP agent stopped waiting for a session each time. Only this message fails.", {
            provider: this.provider,
            method,
          });
          return providerFailure(this.#sessionOpenTimeout(method));
        },
      ),
    );
    if (!sessionTransport) return this.#whileProcessWrites(opened, method);
    const limit = this.options.turnStallMs ?? ACP_TURN_STALL_MS;
    return Effect.raceFirst(
      opened,
      Effect.sleep(limit).pipe(Effect.andThen(Effect.suspend(() => this.#sessionOpenTimedOut(method, limit)))),
    );
  }

  readonly #awaitBackgroundReplay = Effect.fn("AcpAgentClient.awaitBackgroundReplay")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
  ) {
    const replay = thread.backgroundReplay;
    if (!replay) return;
    const limit = this.options.turnStallMs ?? ACP_TURN_STALL_MS;
    const ended = yield* Deferred.await(replay).pipe(Effect.timeoutOption(limit));
    if (Option.isSome(ended) || thread.backgroundReplay !== replay) return;
    this.#backgroundReplays.delete(thread.id);
    Deferred.doneUnsafe(replay, Exit.void);
    thread.needsResume = true;
    logger.warn("An ACP agent did not end a background session read in time, so OpenBot opens the session again.", {
      provider: this.provider,
      limitMs: limit,
    });
  });

  #sessionOpenTimedOut(method: string, limit: number): Effect.Effect<never, ProviderClientOperationError> {
    logger.warn("An ACP agent did not open a session in time. Only this message fails.", {
      provider: this.provider,
      method,
      limitMs: limit,
    });
    return providerFailure(this.#sessionOpenTimeout(method));
  }

  #sessionOpenTimeout(method: string): Error {
    const message = sourceText("error.provider.acpSessionOpenTimedOut", { provider: this.#label });
    return method === "session/new"
      ? new ProviderSessionOpenTimedOutError(message)
      : new ProviderSavedSessionOpenTimedOutError(message);
  }

  #sentHistory(sessionId: string): boolean {
    return (
      this.#historyReplays.get(sessionId)?.hasUpdates === true ||
      this.#backgroundReplays.get(sessionId)?.hasUpdates === true
    );
  }

  #openWaitEnded(error: unknown): boolean {
    return !this.#sessionProcesses && this.#flavor.openWaitEnded?.(error) === true;
  }

  #lostServerWhileOpening(error: unknown): boolean {
    return (
      !this.#sessionProcesses &&
      this.#flavor.openWaitEnded !== undefined &&
      this.#flavor.lostServerUntilRestart?.(error) === true
    );
  }

  #newSessionRecovers(error: unknown): boolean {
    return this.#openWaitEnded(error) || this.#lostServerWhileOpening(error);
  }

  #repeatsNewSession(error: unknown): Effect.Effect<boolean> {
    return this.#lostServerWhileOpening(error)
      ? Effect.sleep(ACP_LOST_SERVER_PAUSE_MS).pipe(Effect.as(true))
      : Effect.succeed(this.#openWaitEnded(error));
  }

  #whileProcessWrites<A>(request: Effect.Effect<A, ProviderClientOperationError>, method: string) {
    const limit = this.options.turnStallMs ?? ACP_TURN_STALL_MS;
    const startedAt = Date.now();
    const busy = () =>
      [...this.#threads.ids()].some((id) => {
        const thread = this.#threads.get(id);
        const turn = thread?.transport ? null : thread?.activeTurn;
        return turn ? turn.toolItems.size > 0 || turn.waitingOnUser > 0 : false;
      });
    const silent = Effect.gen({ self: this }, function* () {
      for (let openFor = 0; openFor < limit; openFor = Date.now() - startedAt) yield* Effect.sleep(limit - openFor);
      const silentFor = Date.now() - Math.max(startedAt, this.#transport.lastOutputAt);
      if (silentFor < limit || busy()) return yield* this.#sessionOpenTimedOut(method, limit);
      const message = sourceText("error.provider.acpUnresponsive", { provider: this.#label });
      logger.warn("An ACP agent wrote nothing while a session opened, so OpenBot ended its process.", {
        provider: this.provider,
        method,
        silentMs: limit,
      });
      yield* this.#endAgentProcess(message);
      return yield* providerFailure(new TimeoutError(message));
    });
    return Effect.raceFirst(request, silent);
  }

  #endAgentProcess(message: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      this.#reportSteersUnreadAtExit();
      this.emit("exit", new Error(message));
      return Effect.forkDetach(this.stop().pipe(Effect.ignore), { startImmediately: true }).pipe(Effect.asVoid);
    });
  }

  #sendsBackgroundTurns(kind: "tasks" | "jobs"): boolean {
    return this.#agentIsSince(this.#flavor.backgroundTurnsSentSince?.[kind]);
  }

  #isHermes(): boolean {
    return this.#initialization?.agentInfo?.name === HERMES_AGENT_NAME;
  }

  #hidesHermesTurn(thread: AcpThread): boolean {
    return thread.backgroundSkipUntil === Number.POSITIVE_INFINITY;
  }

  #agentIsSince(since: string | undefined): boolean {
    const version = this.#initialization?.agentInfo?.version;
    return (
      since !== undefined && typeof version === "string" && isVersion(version) && compareReleases(version, since) >= 0
    );
  }

  readonly #onlyBackgroundWorkRuns = Effect.fn("AcpAgentClient.onlyBackgroundWorkRuns")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
  ) {
    if (!this.#flavor.steeringTellsRunningTurn || !this.#sendsBackgroundTurns("tasks")) return false;
    const idle = providerSync(() => this.#sessionConnection(thread)).pipe(
      Effect.flatMap((connection) => acpSessionIsIdle(connection, thread.id)),
      this.#backgroundTimeout("_session/steering", ACP_STOP_CHECK_MS),
      Effect.orElseSucceed(() => false),
    );
    if (!(yield* idle)) return false;
    yield* Effect.sleep(ACP_STOP_SETTLE_MS);
    if (!(yield* idle)) return false;
    if (turn.waitingOnUser > 0) yield* Effect.sleep(ACP_STOP_SETTLE_MS);
    return turn.waitingOnUser === 0;
  });

  readonly #endRunningSubagents = Effect.fn("AcpAgentClient.endRunningSubagents")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
  ) {
    if (!this.#flavor.steeringTellsRunningTurn) return;
    const closed = new Set<string>();
    const close = (sessionIds: string[]) =>
      Effect.forEach(
        sessionIds.filter((sessionId) => !closed.has(sessionId)),
        (sessionId) => {
          closed.add(sessionId);
          return providerCall(() => this.#sessionConnection(thread).closeSession({ sessionId })).pipe(Effect.ignore);
        },
        { concurrency: "unbounded", discard: true },
      );
    const ended = yield* Effect.gen({ self: this }, function* () {
      for (;;) {
        const running = this.#runningSubagents(thread).map((subagent) => subagent.id);
        if (running.length === 0) return;
        const nested = [...this.#subagents.aliases].flatMap(([id, top]) => (running.includes(top) ? [id] : []));
        yield* close(nested.reverse());
        yield* close(running);
        yield* Effect.sleep(ACP_SUBAGENT_STOP_POLL_MS);
      }
    }).pipe(Effect.timeoutOption(ACP_SUBAGENT_STOP_MS));
    if (Option.isNone(ended))
      logger.warn("OpenCode did not confirm in time that the subagents of a stopped agent ended.", {
        provider: this.provider,
        subagents: this.#runningSubagents(thread).length,
      });
    this.#stopThreadSubagents(thread.id);
  });

  readonly #endBackgroundRun = Effect.fn("AcpAgentClient.endBackgroundRun")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
  ) {
    const resumed = yield* Effect.result(
      this.#endRunningSubagents(thread).pipe(
        Effect.andThen(providerCall(() => this.#sessionConnection(thread).closeSession({ sessionId: thread.id }))),
        Effect.andThen(this.#resumeWithTurnSettings(thread, thread.restore, {})),
        this.#backgroundTimeout("session/resume", ACP_STOP_GRACE_MS),
      ),
    );
    if (Result.isSuccess(resumed)) return;
    thread.needsResume = true;
    logger.warn("OpenBot could not open a session again after a stop. The next message opens it.", {
      provider: this.provider,
      reason: this.#redact(failureText(resumed.failure.cause)),
    });
  });

  #catchBackgroundTurn(thread: AcpThread, update: SessionUpdate): AcpTurn | null {
    if (!thread.backgroundTurnsLive || thread.needsResume || this.#openingTurns.has(thread.id)) return null;
    if (update.sessionUpdate === "tool_call_update") return null;
    const id = shownEntryId(update);
    if (id === null || thread.shownIds.has(id)) return null;
    if (Date.now() < thread.backgroundSkipUntil) {
      thread.shownIds.add(id);
      if (update.sessionUpdate === "tool_call" || this.#isHermes()) thread.stoppedEntries.add(id);
      return null;
    }
    this.#watchBackground(thread);
    return this.#beginTurn(thread, randomUUID(), { unprompted: true, answerOptional: true });
  }

  #watchStartedWork(thread: AcpThread, turn: AcpTurn): void {
    if (!turn.unprompted || thread.backgroundOrigin === null) thread.backgroundOrigin = turn.id;
    this.#watchBackground(thread);
  }

  #watchBackground(thread: AcpThread): void {
    if (!this.#loadsSessions) return;
    const watching = thread.backgroundUntil > 0;
    thread.backgroundUntil = Date.now() + ACP_BACKGROUND_WATCH_MS;
    thread.backgroundSince = Date.now();
    if (watching) return;
    this.#threads.holdForTurn(thread);
    Effect.runFork(this.#watchBackgroundTurns(thread).pipe(Effect.forkIn(this.#scope)));
  }

  readonly #watchBackgroundTurns = Effect.fn("AcpAgentClient.watchBackgroundTurns")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
  ) {
    const stallLimit = this.options.turnStallMs ?? ACP_TURN_STALL_MS;
    while (
      this.#threads.get(thread.id) === thread &&
      (Date.now() < thread.backgroundUntil ||
        thread.activeTurn?.unprompted === true ||
        this.#heldByBackgroundSubagent(thread))
    ) {
      const asleep = yield* sleepMeasuringSystemSleep(ACP_BACKGROUND_POLL_MS);
      if (this.#threads.get(thread.id) !== thread) break;
      const active = thread.activeTurn;
      if ((active && (!active.unprompted || active.stopped)) || this.#openingTurns.has(thread.id)) continue;
      const updatedAt =
        thread.backgroundTurnsLive || this.#backgroundSubagentRuns(thread)
          ? null
          : yield* this.#sessionUpdatedAt(thread).pipe(Effect.orElseSucceed(() => null));
      if (updatedAt !== null && updatedAt !== thread.backgroundUpdatedAt) {
        const replayed = yield* this.#replayBackground(thread).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              this.emit("diagnostic", this.#redact(`ACP background replay failed: ${failureText(error)}`));
              return false;
            }),
          ),
        );
        if (replayed) {
          thread.backgroundUpdatedAt = updatedAt;
          thread.backgroundUntil = Math.max(thread.backgroundUntil, Date.now() + ACP_BACKGROUND_WATCH_MS);
        }
      }
      const turn = thread.activeTurn;
      if (!turn?.unprompted || turn.completing || turn.waitingOnUser > 0 || this.#onlyRunsCommands(thread, turn))
        continue;
      turn.lastActivityAt = skipSystemSleep(turn.lastActivityAt, asleep);
      const silentFor = Date.now() - turn.lastActivityAt;
      const openStepLimit =
        turn.toolItems.size > 0 ? this.#silenceLimit(thread, turn, stallLimit) : Number.POSITIVE_INFINITY;
      if (Number.isFinite(openStepLimit)) {
        if (silentFor >= openStepLimit) yield* this.#endStalledTurn(thread, turn, silentFor, openStepLimit);
        continue;
      }
      const limit = turn.toolItems.size > 0 ? stallLimit : ACP_BACKGROUND_TURN_QUIET_MS;
      if (silentFor < limit) continue;
      const { lastActivityAt } = turn;
      if (yield* this.#backgroundReplyComes(thread, turn, silentFor)) continue;
      if (thread.activeTurn !== turn || turn.stopped || turn.waitingOnUser > 0) continue;
      if (turn.lastActivityAt !== lastActivityAt) continue;
      yield* this.#completeTurn(thread, turn, "completed", null);
    }
    thread.backgroundUntil = 0;
    thread.backgroundSince = 0;
    thread.backgroundUpdatedAt = null;
    if (this.#threads.get(thread.id) === thread && !thread.activeTurn) yield* this.#threads.markIdle(thread);
  });

  readonly #backgroundReplyComes = Effect.fn("AcpAgentClient.backgroundReplyComes")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
    silentFor: number,
  ) {
    if (!this.#flavor.steeringTellsRunningTurn || turn.toolItems.size > 0 || turn.text.trim()) return false;
    if (silentFor >= this.#turnStallLimit(thread) + (turn.retryWaitMs ?? 0)) return false;
    const runs = yield* providerSync(() => this.#sessionConnection(thread)).pipe(
      Effect.flatMap((connection) => acpSessionRunsTurn(connection, thread.id)),
      this.#backgroundTimeout("_session/steering", ACP_STOP_GRACE_MS),
      Effect.orElseSucceed(() => false),
    );
    const idleBefore = turn.seenIdle === true;
    turn.seenIdle = !runs;
    if (!runs) return !idleBefore;
    const endpoint = this.options.customEndpoint?.(thread.currentModelId);
    if (!endpoint?.answers || this.#endpointCheckIn(turn, endpoint, turn.endpointCheckedAt ?? 0) > 0) return true;
    turn.endpointCheckedAt = Date.now();
    return !(yield* this.#endpointUnreachable(endpoint.answers));
  });

  #backgroundSubagentRuns(thread: AcpThread): boolean {
    return this.#runningBackgroundSubagents(thread).length > 0;
  }

  #watchesBackground(thread: AcpThread): boolean {
    const now = Date.now();
    return now < thread.backgroundUntil && now - thread.backgroundSince < ACP_WORK_HOLD_MAX_MS;
  }

  #heldByBackgroundSubagent(thread: AcpThread): boolean {
    const since = Date.now() - ACP_WORK_HOLD_MAX_MS;
    return this.#runningBackgroundSubagents(thread).some((subagent) => Date.parse(subagent.startedAt) > since);
  }

  #runningBackgroundSubagents(thread: AcpThread) {
    return this.#runningSubagents(thread).filter((subagent) => subagent.background);
  }

  #runningSubagents(thread: AcpThread) {
    return [...this.#subagentThreads]
      .filter(([, threadId]) => threadId === thread.id)
      .flatMap(([turnId]) => this.#subagents.turns.get(turnId)?.subagents ?? [])
      .filter((subagent) => subagent.status === "running");
  }

  readonly #sessionUpdatedAt = Effect.fn("AcpAgentClient.sessionUpdatedAt")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
  ) {
    const connection = yield* providerSync(() => this.#sessionConnection(thread));
    const lastStep = yield* providerSync(() => this.#flavor.sessionLastStep?.(this.options.argv, thread.id));
    if (lastStep !== undefined) return lastStep;
    const response = yield* providerCall(() => connection.listSessions({ cwd: thread.cwd })).pipe(
      this.#backgroundTimeout("session/list"),
    );
    return response.sessions.find((session) => session.sessionId === thread.id)?.updatedAt ?? null;
  });

  readonly #replayBackground = Effect.fn("AcpAgentClient.replayBackground")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
  ) {
    if (
      thread.backgroundReplay ||
      this.#openingTurns.has(thread.id) ||
      (thread.activeTurn && !thread.activeTurn.unprompted)
    )
      return false;
    const done = Deferred.makeUnsafe<void>();
    const buffer: BackgroundReplayBuffer = {
      thread,
      updates: [],
      bytes: 0,
      hasUpdates: false,
      seenShown: false,
      overflowed: false,
      afterTool: null,
      chunks: 0,
    };
    thread.backgroundReplay = done;
    this.#backgroundReplays.set(thread.id, buffer);
    const release = () => {
      if (this.#backgroundReplays.get(thread.id) === buffer) this.#backgroundReplays.delete(thread.id);
      if (thread.backgroundReplay === done) thread.backgroundReplay = null;
      Deferred.doneUnsafe(done, Exit.void);
    };
    let started = false;
    let settled = false;
    let givenUp = false;
    const settle = () => {
      settled = true;
      if (givenUp) release();
    };
    yield* Effect.gen({ self: this }, function* () {
      const connection = yield* providerSync(() => this.#sessionConnection(thread));
      const load = Promise.resolve().then(() => connection.loadSession({ sessionId: thread.id, ...thread.restore }));
      started = true;
      load.then(settle, settle);
      yield* providerCall(() => load).pipe(this.#backgroundTimeout("session/load"));
      yield* this.#sendOpenedSessionNotice(connection, thread.id);
      if (this.#threads.get(thread.id) === thread) {
        if (buffer.overflowed) {
          logger.warn(
            "An ACP background session read exceeded its unseen tail buffer limit; applying a bounded tail.",
            {
              provider: this.provider,
              maxUpdates: ACP_BACKGROUND_REPLAY_MAX_UPDATES,
              maxBytes: ACP_BACKGROUND_REPLAY_MAX_BYTES,
              retainedUpdates: buffer.updates.length,
              retainedBytes: buffer.bytes,
            },
          );
        }
        this.#applyBackgroundEntries(thread, buffer.updates);
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (!started || settled) release();
          else givenUp = true;
        }),
      ),
    );
    return true;
  });

  #bufferBackgroundUpdate(buffer: BackgroundReplayBuffer, rawUpdate: SessionUpdate): void {
    buffer.hasUpdates = true;
    if (
      rawUpdate.sessionUpdate !== "tool_call" &&
      rawUpdate.sessionUpdate !== "tool_call_update" &&
      rawUpdate.sessionUpdate !== "agent_message_chunk" &&
      rawUpdate.sessionUpdate !== "agent_thought_chunk"
    )
      return;
    const { thread } = buffer;
    const taskTurns = this.#flavor.unsentTaskTurns;
    let update: SessionUpdate = rawUpdate;
    if (taskTurns) {
      if (rawUpdate.sessionUpdate === "tool_call" || rawUpdate.sessionUpdate === "tool_call_update") {
        buffer.afterTool = taskTurns.toolCallKey(rawUpdate.toolCallId);
        buffer.chunks = 0;
      } else if (
        buffer.afterTool !== null &&
        (rawUpdate.sessionUpdate === "agent_message_chunk" || rawUpdate.sessionUpdate === "agent_thought_chunk") &&
        contentMessageId(rawUpdate) === null
      ) {
        buffer.chunks += 1;
        update = { ...rawUpdate, messageId: `loaded:${buffer.afterTool}:${buffer.chunks}` };
      }
    }
    const open = thread.activeTurn?.unprompted ? thread.activeTurn : null;
    const held = open?.leadingThought.hidden ? open.leadingThought.messageId : null;
    const growingId = held ?? open?.textMessageId ?? null;
    const openToolIds = open?.toolItems;
    const toolCallKey = taskTurns?.toolCallKey;
    const id = shownEntryId(update, toolCallKey);
    if (id === null && !taskTurns) return;
    const keepForOpen = (candidate: SessionUpdate): boolean => {
      const candidateId = shownEntryId(candidate, toolCallKey);
      if (candidateId !== null && candidateId === growingId) return true;
      if (!openToolIds?.size) return false;
      const itemId =
        candidate.sessionUpdate === "tool_call" || candidate.sessionUpdate === "tool_call_update"
          ? candidate.toolCallId
          : candidateId;
      return itemId !== null && openToolIds.has(itemId);
    };
    const isShownEntry = (candidate: SessionUpdate): boolean => {
      const candidateId = shownEntryId(candidate, toolCallKey);
      return candidateId !== null && thread.shownIds.has(candidateId);
    };
    const isShown = id !== null && thread.shownIds.has(id);
    const forOpen = keepForOpen(update);
    if (thread.shownIds.size > 0 && !buffer.seenShown && !isShown && !forOpen) return;
    if (isShown && !forOpen && isToolSessionUpdate(update)) {
      update = compactToolUpdate(update);
    }
    if (isShown) {
      buffer.seenShown = true;
      buffer.overflowed = false;
      const openOnly: SessionUpdate[] = [];
      let openBytes = 0;
      for (const existing of buffer.updates) {
        if (!keepForOpen(existing)) continue;
        openOnly.push(existing);
        openBytes += estimateUpdateBytes(existing);
      }
      buffer.updates = openOnly;
      buffer.bytes = openBytes;
    }
    const last = buffer.updates.at(-1);
    const coalesced = coalesceTextChunk(last, update);
    if (
      coalesced &&
      (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") &&
      update.content.type === "text"
    ) {
      const addedTextBytes = update.content.text.length * 2;
      if (buffer.bytes + addedTextBytes > ACP_BACKGROUND_REPLAY_MAX_BYTES) {
        buffer.overflowed = true;
        trimBackgroundTail(buffer, keepForOpen, isShownEntry, 0, addedTextBytes, true);
        const remainingBytes = ACP_BACKGROUND_REPLAY_MAX_BYTES - buffer.bytes;
        if (remainingBytes < 2) return;
        const maxChars = Math.floor(remainingBytes / 2);
        if (update.content.text.length > maxChars) {
          const partial = coalesceTextChunk(buffer.updates.at(-1), {
            ...update,
            content: { ...update.content, text: update.content.text.slice(0, maxChars) },
          });
          if (!partial) return;
          buffer.updates[buffer.updates.length - 1] = partial;
          buffer.bytes += maxChars * 2;
          return;
        }
      }
      buffer.updates[buffer.updates.length - 1] = coalesced;
      buffer.bytes += addedTextBytes;
      return;
    }
    let updateBytes = estimateUpdateBytes(update);
    if (
      buffer.updates.length >= ACP_BACKGROUND_REPLAY_MAX_UPDATES ||
      buffer.bytes + updateBytes > ACP_BACKGROUND_REPLAY_MAX_BYTES
    ) {
      buffer.overflowed = true;
      if (isToolSessionUpdate(update)) {
        update = compactToolUpdate(update);
        updateBytes = estimateUpdateBytes(update);
      }
      trimBackgroundTail(buffer, keepForOpen, isShownEntry, 1, updateBytes, false);
      if (buffer.updates.length >= ACP_BACKGROUND_REPLAY_MAX_UPDATES) return;
      if (buffer.bytes + updateBytes > ACP_BACKGROUND_REPLAY_MAX_BYTES) {
        const fitted = truncateTextUpdate(update, ACP_BACKGROUND_REPLAY_MAX_BYTES - buffer.bytes);
        if (!fitted) return;
        update = fitted;
        updateBytes = estimateUpdateBytes(update);
      }
    }
    buffer.updates.push(update);
    buffer.bytes += updateBytes;
  }

  #backgroundTimeout(method: string, duration = this.#requestTimeoutMs) {
    return <A>(request: Effect.Effect<A, ProviderClientOperationError>) =>
      request.pipe(
        Effect.timeoutOrElse({
          duration,
          orElse: () => Effect.fail(providerFailure(new TimeoutError(`${this.#label} request timed out: ${method}`))),
        }),
      );
  }

  #applyBackgroundEntries(thread: AcpThread, loaded: SessionUpdate[]): void {
    const taskTurns = this.#flavor.unsentTaskTurns;
    const updates = taskTurns ? withLoadedMessageIds(loaded, taskTurns.toolCallKey) : loaded;
    const ids = updates.map((update) => shownEntryId(update, taskTurns?.toolCallKey));
    const lastShown = ids.findLastIndex((id) => id !== null && thread.shownIds.has(id));
    if (lastShown < 0) return;
    const firstUnshown = taskTurns ? afterShownTail(updates, lastShown + 1, thread.shownTail) : lastShown + 1;
    const fresh = new Set(ids.slice(firstUnshown).filter((id) => id !== null && !thread.shownIds.has(id)));
    if (Date.now() < thread.backgroundSkipUntil) {
      for (const id of fresh) if (id) thread.shownIds.add(id);
      if (taskTurns && fresh.size > 0) thread.shownTail = EMPTY_SHOWN_TAIL;
      return;
    }
    const open = thread.activeTurn?.unprompted ? thread.activeTurn : null;
    const held = open?.leadingThought.hidden ? open.leadingThought.messageId : null;
    const growing = held ?? open?.textMessageId ?? null;
    const grown = growing ? replayedText(updates, growing) : "";
    const shown = open
      ? `${held ? open.leadingThought.hidden : ""}${open.textMessageId === growing ? open.text.slice(open.textMessageStart) : ""}`
      : "";
    const added = open && grown.startsWith(shown) ? grown.slice(shown.length) : "";
    if (fresh.size === 0 && !open?.toolItems.size && !added) return;
    const turn = open ?? this.#beginTurn(thread, randomUUID(), { unprompted: true, answerOptional: true });
    if (growing && added)
      this.#applyTurnUpdate(thread, turn, {
        sessionUpdate: "agent_message_chunk",
        messageId: growing,
        content: { type: "text", text: added },
      });
    for (const [index, update] of updates.entries()) {
      const id = ids[index];
      const itemId =
        update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update" ? update.toolCallId : id;
      if (id && (fresh.has(id) || turn.toolItems.has(itemId ?? id))) this.#applyTurnUpdate(thread, turn, update);
    }
    turn.lastActivityAt = Date.now();
  }

  #waitForUser<A, E>(turn: AcpTurn | null | undefined, request: Effect.Effect<A, E>): Effect.Effect<A, E> {
    if (!turn) return request;
    return Effect.suspend(() => {
      markAnswered(turn);
      turn.waitingOnUser += 1;
      turn.recentSteps = [];
      turn.repeatedTexts.clear();
      turn.toolFailures = null;
      return request;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          turn.waitingOnUser -= 1;
          turn.lastActivityAt = Date.now();
          if (turn.waitingOnUser === 0) releaseUserWait(turn);
        }),
      ),
    );
  }

  #foldSubagentTool(thread: AcpThread, turn: AcpTurn, toolCallId: string, content: unknown, item: ThreadItem): void {
    const call = {
      id: toolCallId,
      name: isString(item.name) ? item.name : "",
      status: isString(item.status) ? item.status : undefined,
      rawInput: item.arguments,
      rawOutput: item.result,
      content,
    };
    const subagentTools = this.#flavor.subagentTools;
    if (subagentTools) {
      this.#subagentThreads.set(turn.id, thread.id);
      this.#emitSubagents(
        foldAcpSubagentTool(this.#subagents, turn.id, subagentTools, call, new Date().toISOString(), this.provider),
      );
    }
    if (this.#flavor.childSessionUpdates) {
      const launches = this.#openCodeLaunches.get(thread.id) ?? new Map();
      this.#openCodeLaunches.set(thread.id, launches);
      this.#emitSubagents(foldOpenCodeLaunch(this.#subagents, launches, call));
    }
  }

  #agentRetryStatus(thread: AcpThread, retry: AcpRetryNotice): string {
    const provider = this.#providerName(thread);
    if (retry.attempts === null) return sourceText(AGENT_RETRY_AGAIN_STATUS[retry.cause], { provider });
    return sourceText(AGENT_RETRY_STATUS[retry.cause], { provider, ...retry.attempts });
  }

  #extNotification(method: string, params: DynamicRecord): void {
    const compaction = this.#flavor.compactionNotice?.(method, params);
    if (compaction) {
      this.#agentCompaction(compaction);
      return;
    }
    const endedResponse = this.#flavor.modelResponseEnd?.(method, params);
    if (endedResponse) {
      const turn = this.#threads.get(endedResponse)?.activeTurn;
      if (turn) turn.modelResponseEnded = true;
      return;
    }
    const retry = this.#flavor.retryNotice?.(method, params);
    if (retry) {
      const thread = this.#threads.get(retry.sessionId);
      const turn = thread?.activeTurn;
      if (!thread || !turn || turn.completing || turn.stopped) return;
      turn.lastActivityAt = Date.now();
      if (retry.cause === "emptyAnswer" && turn.quietNoUpdate) {
        this.emit("notification", {
          method: QUIET_TURN_EMPTY_ANSWER_METHOD,
          params: { threadId: thread.id, turnId: turn.id, detail: this.#agentRetryStatus(thread, retry) },
        });
        return;
      }
      turn.retrying = "agent";
      this.#emitTurnProgress(thread, turn, this.#agentRetryStatus(thread, retry));
      return;
    }
    const started = this.#flavor.mcpStartupWait?.ready(method.replace(/^_/, ""), params);
    if (started) {
      this.#noteMcpStarted(started);
      return;
    }
    const announced = this.#flavor.sessionMcpList?.announcedReady(method.replace(/^_/, ""), params);
    if (announced) {
      this.#noteAnnouncedMcpServer(announced);
      return;
    }
    const failure = this.#flavor.mcpServerFailure?.(method.replace(/^_/, ""), params);
    if (failure) {
      if (this.#closedRecently(failure.sessionId) || isMcpSessionClosingDiagnostic(failure.reason)) {
        logger.warn("An ACP agent did not start an MCP server of a closing session.", {
          provider: this.provider,
          server: failure.name,
          reason: this.#redact(failure.reason),
        });
        return;
      }
      const thread = this.#threads.get(failure.sessionId);
      if (thread) {
        this.#reportMcpServerFailure(thread, failure);
        return;
      }
      const now = Date.now();
      this.#unclaimedMcpFailures = [
        ...this.#unclaimedMcpFailures.filter((entry) => now - entry.at < UNCLAIMED_MCP_FAILURE_MS),
        { ...failure, at: now },
      ].slice(-UNCLAIMED_MCP_FAILURE_LIMIT);
      return;
    }
    if (method.replace(/^_/, "") !== OPENCODE_CHILD_UPDATE_METHOD || !this.#flavor.childSessionUpdates) return;
    const thread = isString(params.rootSessionId) ? this.#threads.get(params.rootSessionId) : undefined;
    const turn = thread?.activeTurn ?? null;
    if (isString(params.childSessionId)) thread?.mcp.linkChildSession(params.childSessionId);
    if (thread && turn) {
      turn.lastActivityAt = Date.now();
      this.#subagentThreads.set(turn.id, thread.id);
    }
    if (thread && thread.backgroundUntil > 0)
      thread.backgroundUntil = Math.max(thread.backgroundUntil, Date.now() + ACP_BACKGROUND_WATCH_MS);
    this.#emitSubagents(
      foldOpenCodeChildUpdate(
        this.#subagents,
        thread && this.#openCodeLaunches.get(thread.id),
        turn?.id ?? null,
        params,
        new Date().toISOString(),
        this.provider,
      ),
    );
  }

  #emitSubagents(change: SubagentChange | null): void {
    if (!change) return;
    const threadId = this.#subagentThreads.get(change.turnId);
    if (!this.#subagents.turns.has(change.turnId)) this.#subagentThreads.delete(change.turnId);
    if (!threadId) return;
    this.emit("notification", {
      method: SUBAGENTS_UPDATED_METHOD,
      params: {
        threadId,
        turnId: change.turnId,
        subagents: change.subagents,
        ended: change.ended,
      },
    });
  }

  #stopSubagents(): void {
    for (const change of stopSubagents(this.#subagents, new Date().toISOString())) this.#emitSubagents(change);
    this.#openCodeLaunches.clear();
  }

  #stopThreadSubagents(threadId: string): void {
    this.#openCodeLaunches.delete(threadId);
    const turnIds = new Set<string>();
    for (const [turnId, owner] of this.#subagentThreads) if (owner === threadId) turnIds.add(turnId);
    if (turnIds.size === 0) return;
    for (const change of stopSubagents(this.#subagents, new Date().toISOString(), turnIds)) this.#emitSubagents(change);
    for (const turnId of turnIds) if (!this.#subagents.turns.has(turnId)) this.#subagentThreads.delete(turnId);
  }

  #confirmsPrompt(thread: AcpThread, update: SessionUpdate): boolean {
    if (Date.now() < thread.backgroundSkipUntil) return false;
    if (PROMPT_CONFIRMING_UPDATES.has(update.sessionUpdate)) return true;
    return (
      this.#flavor.retryUpdate?.(update, (text) => this.#redact(text)) != null ||
      this.#flavor.modelRetryUpdate?.(update) === true
    );
  }

  #promptMayBeLost(thread: AcpThread, turn: AcpTurn, status: string, error: unknown): boolean {
    if (status === "completed") return false;
    if (!this.#flavor.keepsFailedPrompts) return status === "failed";
    if (turn.sessionLost || isSessionNotFound(error, thread.id, this.#flavor)) return true;
    return status === "failed" && !turn.unprompted && !turn.promptConfirmed;
  }

  readonly #saveHistory = Effect.fn("AcpAgentClient.saveHistory")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    append: NonNullable<AcpHistoryPersistence["append"]>,
    fragment: ProviderHistoryFragment,
  ) {
    const unsaved: ProviderHistoryFragment[] = [];
    let failure: unknown = null;
    for (const pending of [...thread.unsavedHistory, fragment]) {
      const saved = yield* Effect.exit(append(thread.id, pending));
      if (Exit.isSuccess(saved)) continue;
      failure ??= saved.cause;
      unsaved.push(pending);
    }
    thread.unsavedHistory = unsaved.slice(-ACP_UNSAVED_HISTORY_LIMIT);
    if (failure === null) return;
    this.emit(
      "diagnostic",
      this.#redact(`ACP history persistence failed for ${unsaved.length} turn(s): ${String(failure)}`),
    );
    const dropped = unsaved.slice(0, -ACP_UNSAVED_HISTORY_LIMIT).map(({ turnId }) => turnId);
    if (dropped.length > 0)
      this.emit("diagnostic", this.#redact(`ACP history dropped unsaved turns: ${dropped.join(", ")}`));
  });

  readonly #completeTurn = Effect.fn("AcpAgentClient.completeTurn")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
    status: string,
    error: unknown,
  ) {
    if (thread.activeTurn !== turn || turn.completing) return;
    this.#releaseBeforeWakeEcho(thread, turn);
    this.#releaseHeldToolFailures(thread, turn);
    this.#forgetUnshownTools(turn);
    if (this.#flavor.leadingTaggedThoughts) this.#releaseLeadingThought(thread, turn);
    this.#settleAnswerMarker(thread, turn);
    turn.completing = true;
    endAnswerWait(turn);
    if (status === "completed" && turn.receivedOutput && !thread.throwaway && thread.currentModelId !== null)
      this.#answeredModels.set(thread.id, thread.currentModelId);
    if (this.#flavor.childSessionUpdates) yield* Effect.promise(() => new Promise<void>((next) => setImmediate(next)));
    if (this.#promptMayBeLost(thread, turn, status, error)) {
      thread.instructionsSent = null;
      this.#turnContext.resend(thread.id);
    }
    thread.promptUnconfirmed = status !== "completed" && !turn.unprompted && !turn.promptConfirmed;
    if (status !== "completed") {
      const hermesGoesOn = turn.unprompted && turn.stopped && this.#isHermes();
      thread.backgroundSkipUntil = hermesGoesOn ? Number.POSITIVE_INFINITY : Date.now() + ACP_STOPPED_OUTPUT_MS;
      if (hermesGoesOn)
        for (const id of [turn.textMessageId, ...turn.toolItems.keys()]) if (id) thread.stoppedEntries.add(id);
    } else if (!turn.unprompted && (this.#isHermes() || this.#sendsBackgroundTurns("tasks"))) {
      thread.backgroundSkipUntil = 0;
      if (thread.backgroundUntil > 0 && this.#sendsBackgroundTurns("jobs")) thread.backgroundTurnsLive = true;
    }
    if (status === "failed" && (turn.sessionLost || isSessionNotFound(error, thread.id, this.#flavor))) {
      this.#forgetMissingSession(thread.id);
    }
    if (status === "failed" && this.#flavor.sessionEnded?.(error)) this.#endedSessions.add(thread.id);
    this.#completeThought(thread, turn);
    const workRuns =
      this.#flavor.wakesAfterPromptEnds === true &&
      status === "completed" &&
      !turn.stopped &&
      [...turn.toolItems.values()].some((item) => item.status === "in_progress");
    const heldCommands = workRuns ? this.#backgroundCommandIds(turn) : [];
    const quietCommands = workRuns && turn.quietNoUpdate ? this.#openCommandIds(turn) : [];
    if (turn.stopped) thread.workHold?.commands.clear();
    const awaitedCommands = [...heldCommands, ...this.#quietCommandsToReport(thread, turn, status)];
    const commands = this.#reportsCommandsLater(thread, turn) ? awaitedCommands.join("\n") : "";
    const earlierCommands = (this.#selfWakes.get(thread)?.commands ?? "").split("\n").filter(Boolean);
    const commandWake = commands !== "" && awaitedCommands.some((id) => !earlierCommands.includes(id));
    const endedTools = new Set(turn.messages.flatMap((item) => (item.type === "toolCall" ? [item.id] : [])));
    const stillRunning = earlierCommands
      .filter((id) => thread.workHold?.commands.has(id))
      .filter((id) => !endedTools.has(id) && (turn.toolItems.get(id)?.status ?? "in_progress") === "in_progress")
      .join("\n");
    const endedCommandWake = !turn.wake && earlierCommands.length > 0 && stillRunning === "" ? 1 : 0;
    if ([...turn.toolItems.values()].some((item) => item.status === "in_progress")) thread.stepOutlivedTurn = true;
    for (const item of turn.toolItems.values()) {
      const interrupted =
        ((this.#flavor.interruptToolsOnStop === true || turn.abandoned) && status !== "completed") ||
        (status === "completed" && !turn.stopped && !workRuns && this.#leftOpenAtTurnEnd(item));
      const settled = interrupted ? { ...item, status: status === "failed" ? "failed" : "interrupted" } : item;
      turn.messages.push(settled);
      if (interrupted)
        this.emit("notification", {
          method: "item/completed",
          params: { threadId: thread.id, turnId: turn.id, item: settled },
        });
    }
    turn.toolItems.clear();
    turn.toolLocations.clear();
    const selfWakes =
      this.#flavor.wakesAfterPromptEnds === true && this.#steersByPrompt && status === "completed" && !turn.stopped
        ? this.#selfWakesLeft(thread, turn) + (commandWake ? 1 : 0)
        : 0;
    this.#openCodeLaunches.delete(thread.id);
    this.#emitSubagents(endSubagentTurn(this.#subagents, turn.id, new Date().toISOString()));
    if (!this.#subagents.turns.has(turn.id)) this.#subagentThreads.delete(turn.id);
    this.#dropStreamedCopy(turn);
    if (turn.retriedAttemptItemId !== null && !turn.text) this.#showRetryNote(thread, turn);
    turn.retriedAttemptItemId = null;
    const answer = turn.text;
    const failureReport = status === "failed" && this.#flavor.failureReport?.test(answer) === true;
    if (status === "completed" && !answer.trim()) this.#keepReplyDuringCommands(thread, turn);
    this.#completeMessage(thread, turn, "final_answer", failureReport ? { failureReport } : {});
    this.#answerWithWaitText(thread, turn, status);
    if (status === "failed" || turn.unprompted) this.#reportStoredTurnUsage(thread, turn);
    if (status === "failed" && error) {
      const detail = this.#redact(failureText(error));
      if (this.#flavor.notReadyAtStart?.(error))
        logger.warn("An ACP agent message failed with a start or connection error.", {
          provider: this.provider,
          reason: detail,
        });
      const endpoint = this.options.customEndpoint?.(thread.currentModelId) ?? null;
      const verification =
        turn.accountVerification || this.#flavor.sdkHarness?.accountVerification?.test(detail) === true;
      if (verification) {
        turn.accountLink ??= this.#flavor.sdkHarness?.accountLink?.(detail, this.options.argv, thread.id) ?? null;
        turn.failureCause ??= "authentication";
      }
      if (this.#flavor.sdkHarness?.accountDisabled?.test(detail)) turn.failureCause ??= "authentication";
      const message =
        this.options.savedKeyLimitMessage?.(detail, error) ??
        this.#flavor.turnFailure?.(
          error,
          detail,
          (text) => this.#redact(text),
          (text) => this.emit("diagnostic", this.#redact(text)),
          thread.currentModelId,
          endpoint,
          this.options.savedKey?.(thread.currentModelId) ?? false,
          (provider) => this.options.providerKeyStored?.(provider, thread.cwd) ?? false,
          this.#label,
          () => this.options.providerRefusal?.(thread.id, thread.cwd) ?? null,
          () => this.options.savedKeyShadowed?.() ?? false,
          answer,
          () => this.#truncatedContextUse(thread, endpoint),
          this.#offersLowerEffort(thread),
        ) ??
        detail;
      const causeCode = turn.failureCause ?? acpFailureCause(error, this.#flavor, message, answer, endpoint);
      if (
        this.#flavor.planLimit?.(error) ||
        (turn.wake && (causeCode === "usage_limit" || isPlanLimitDiagnostic(detail)))
      )
        this.emit("notification", {
          method: USAGE_LIMIT_METHOD,
          params: {
            threadId: thread.id,
            turnId: turn.id,
            resetsAt: this.#flavor.planLimitResetsAt?.(error) ?? null,
            ...(turn.wakeOrigins.length > 0 ? { continues: turn.wakeOrigins } : {}),
          },
        });
      const forbidden =
        turn.failureCause !== null
          ? turn.providerForbidden
          : (error instanceof RequestError && dataHttpStatus(error.data) === 403) || isForbiddenReply(detail);
      const refusedRequest = this.#flavor.refusedRequest?.(error, message, detail) === true;
      const missingModel =
        error instanceof RequestError &&
        message === detail &&
        causeCode === "model_not_found" &&
        !refusedRequest &&
        MISSING_MODEL.test(detail);
      const shownMessage = this.#flavor.shownFailure?.(error, message, (text) => this.#redact(text)) ?? null;
      const lowMemory = agentScopeLowMemoryStopText(error, this.#label);
      this.emit("notification", {
        method: "error",
        params: {
          threadId: thread.id,
          turnId: turn.id,
          message:
            lowMemory ??
            (message === detail && error instanceof AgentProcessExitError
              ? processStoppedTurnText(
                  error,
                  this.#label,
                  (text) => this.#redact(text),
                  this.options.hostedPlan === true,
                )
              : missingModel
                ? this.#modelNotFoundText(thread, detail)
                : message),
          ...(lowMemory ? { lowMemory: true } : {}),
          ...(shownMessage === null ? {} : { shownMessage }),
          causeCode,
          ...this.#flavor.limitRetryAfter?.(error),
          ...(turn.stoppedByOpenBot ? { stoppedBy: "openbot" } : {}),
          ...(turn.answerCut ? { answerCut: true } : {}),
          ...(this.#stalledWithoutWork(turn) ? { silentWithoutWork: true } : {}),
          ...(turn.accountLink ? { link: turn.accountLink } : {}),
          ...(turn.needsFreshSession ? { freshSession: true } : {}),
          ...(this.#flavor.serverLost?.(error) ? { serverLost: true } : {}),
          ...(turn.failureCause === null && this.#flavor.continuesAfterWork?.(error)
            ? { continuesAfterWork: true }
            : {}),
          ...(refusedRequest ? { refusedRequest: true } : {}),
          ...(causeCode === "permission" && forbidden ? { httpStatus: 403 } : {}),
        },
      });
    }
    const unreadSteers = turn.stopped
      ? []
      : [
          ...turn.unreadSteers.keys(),
          ...(error instanceof AgentProcessExitError ? unansweredPromptSteerIds(turn) : []),
        ];
    const stoppedSteers = turn.stopped
      ? [...turn.unreadSteers].flatMap(([messageId, accepted]) => (accepted ? [messageId] : []))
      : [];
    const completedTurnFields = {
      ...(unreadSteers.length > 0 ? { unreadSteers } : {}),
      ...(stoppedSteers.length > 0 ? { stoppedSteers } : {}),
      ...(turn.refusedTool ? { refusedTool: true } : {}),
      ...(turn.quietStop ? { quietStop: true } : {}),
      ...(turn.nothingToCompact && !turn.contextCompacted ? { nothingToCompact: true } : {}),
    };
    const append = thread.keepsHistory ? this.options.history?.append : undefined;
    if (append)
      yield* this.#saveHistory(thread, append, {
        turnId: turn.id,
        status,
        startedAt: turn.startedAt,
        items: [...turn.messages],
        complete: true,
      });
    const waits = commandWake || (!turn.stopped && this.#holdsPrompt(thread));
    if (waits && this.#threads.get(thread.id) === thread) this.#showCommandWait(thread, true);
    const workContinues = heldCommands.length > 0 || selfWakes > 0;
    this.emit("notification", {
      method: "turn/completed",
      params: {
        threadId: thread.id,
        turn: { id: turn.id, status, ...completedTurnFields, ...(workContinues ? { workContinues: true } : {}) },
      },
    });
    thread.activeTurn = null;
    if (this.#threads.get(thread.id) !== thread) return;
    const subagentsEnded =
      status === "completed" &&
      turn.lastPrompt !== null &&
      thread.openPrompts === 0 &&
      this.#agentIsSince(this.#flavor.promptOutlastsSelfWakesSince);
    thread.subagentsMayRun =
      !turn.stopped &&
      !turn.abandoned &&
      !subagentsEnded &&
      (thread.subagentsMayRun || this.#selfWakesStarted(turn) > 0);
    const earlier = this.#selfWakes.get(thread);
    const kept = earlier && Date.now() < earlier.until ? earlier : null;
    const keptWakes = Math.max(0, (kept?.left ?? 0) - endedCommandWake);
    const repliedDuringCommand = turn.awaitedOwnReply && stillRunning !== "" ? 1 : 0;
    const commandOutlivesFailure = status === "failed" && !turn.abandoned && this.#earlierCommandRuns(thread);
    const keepsWait = !turn.stopped && (status === "completed" || commandOutlivesFailure);
    const left = keepsWait ? Math.max(keptWakes, repliedDuringCommand) + selfWakes : 0;
    if (left > 0) {
      const keptCommands = kept ? stillRunning : "";
      const wakeCommands = commandWake
        ? [...new Set([...keptCommands.split("\n"), ...awaitedCommands])].filter(Boolean).join("\n")
        : keptCommands;
      const wakeWindowMs = wakeCommands ? ACP_WORK_HOLD_MAX_MS : ACP_BACKGROUND_WATCH_MS;
      const until = selfWakes > 0 ? Date.now() + wakeWindowMs : (kept?.until ?? 0);
      const wake = { left, until, commands: wakeCommands };
      this.#selfWakes.set(thread, wake);
      this.#showCommandWait(thread, wake.commands !== "");
      Effect.runFork(this.#watchSelfWake(thread, wake).pipe(Effect.forkIn(this.#scope)));
    } else this.#selfWakes.delete(thread);
    if (quietCommands.length > 0) this.#holdForWork(thread, quietCommands, [], true);
    else if (workRuns || selfWakes > 0)
      this.#holdForWork(thread, heldCommands, turn.wake ? turn.wakeOrigins : [turn.id]);
    this.#followOwnWork(thread, !turn.stopped && !turn.abandoned);
    yield* this.#threads.markIdle(thread);
  }, Effect.uninterruptible);

  #takeEndedOwnWork(thread: AcpThread): boolean {
    let ended = false;
    for (const [id, item] of thread.ownWork) {
      const state = this.#flavor.ownWork?.state(thread.id, id, item) ?? "running";
      if (state === "running") continue;
      if (state === "ended") ended = true;
      thread.ownWork.delete(id);
      thread.workHold?.commands.delete(id);
    }
    return ended;
  }

  #followOwnWork(thread: AcpThread, wakes: boolean): void {
    const work = this.#flavor.ownWork;
    if (!work) return;
    this.#takeEndedOwnWork(thread);
    if (thread.ownWork.size === 0) {
      thread.workHold = null;
      return;
    }
    const readable = [...thread.ownWork].filter(([id, item]) => work.state(thread.id, id, item) !== null);
    this.#holdForWork(
      thread,
      readable.map(([id]) => id),
    );
    const watch = Symbol("own work");
    thread.ownWorkWatch = watch;
    Effect.runFork(this.#watchOwnWork(thread, watch, wakes).pipe(Effect.forkIn(this.#scope)));
  }

  readonly #watchOwnWork = Effect.fn("AcpAgentClient.watchOwnWork")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    watch: symbol,
    wakes: boolean,
  ) {
    for (;;) {
      yield* Effect.sleep(ACP_OWN_WORK_POLL_MS);
      if (thread.ownWorkWatch !== watch || this.#threads.get(thread.id) !== thread) return;
      if (thread.activeTurn || this.#openingTurns.has(thread.id)) continue;
      const lost = thread.workHold === null || thread.needsResume;
      if (lost) thread.ownWork.clear();
      else if (this.#takeEndedOwnWork(thread) && wakes) return yield* this.#startWakeTurn(thread, SELF_WAKE_NOTE);
      if (thread.ownWork.size > 0) continue;
      thread.workHold = null;
      return yield* this.#threads.markIdle(thread);
    }
  });

  readonly #startWakeTurn = Effect.fn("AcpAgentClient.startWakeTurn")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    note: string,
  ) {
    const turn = this.#beginTurn(thread, randomUUID(), { unprompted: false, answerOptional: true, wake: true });
    if (this.#flavor.ownWork) turn.beforeWakeEcho = null;
    const prompt = this.#consumePrompt(thread, turn, [{ type: "text", text: note }], {});
    turn.task = yield* Effect.forkIn(prompt, this.#scope, { startImmediately: true });
    yield* Effect.forkIn(this.#watchStall(thread, turn), this.#scope);
  });

  #quietCommandsToReport(thread: AcpThread, turn: AcpTurn, status: string): string[] {
    if (status !== "completed" || turn.stopped || turn.quietNoUpdate || !thread.wakesAfterCommands) return [];
    return [...(thread.workHold?.commands ?? [])].flatMap(([id, command]) => (command.quiet ? [id] : []));
  }

  #holdForWork(thread: AcpThread, commands: readonly string[], origins: readonly string[] = [], quiet = false): void {
    const watching = thread.workHold !== null;
    const now = Date.now();
    const running = new Map(thread.workHold?.commands);
    for (const id of commands) if (!running.has(id)) running.set(id, { startedAt: now, origins, quiet });
    thread.workHold = { since: now, changedAt: now, commands: running };
    if (!watching) Effect.runFork(this.#watchHeldWork(thread).pipe(Effect.forkIn(this.#scope)));
  }

  readonly #watchHeldWork = Effect.fn("AcpAgentClient.watchHeldWork")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
  ) {
    let before: string | null | undefined;
    for (;;) {
      yield* Effect.sleep(ACP_WORK_HOLD_POLL_MS);
      const hold = thread.workHold;
      if (hold === null || this.#threads.get(thread.id) !== thread) return;
      if (thread.activeTurn) before = undefined;
      else {
        const read = yield* Effect.result(this.#sessionUpdatedAt(thread));
        if (Result.isSuccess(read)) {
          if (before !== undefined && read.success !== before) hold.changedAt = Date.now();
          before = read.success;
        }
      }
      const now = Date.now();
      const working = now - hold.changedAt < ACP_BACKGROUND_WATCH_MS || this.#commandRuns(hold, now);
      if (working && now - hold.since < ACP_WORK_HOLD_MAX_MS) continue;
      thread.workHold = null;
      if (!thread.activeTurn) yield* this.#threads.markIdle(thread);
      return;
    }
  });

  #commandRuns(hold: NonNullable<AcpThread["workHold"]>, now: number): boolean {
    for (const { startedAt } of hold.commands.values()) if (now - startedAt < ACP_WORK_HOLD_MAX_MS) return true;
    return false;
  }

  #selfWakesStarted(turn: AcpTurn, onlyOpenCalls = false): number {
    const tools = this.#flavor.selfWakeTools;
    if (!tools) return 0;
    let count = 0;
    for (const item of turn.messages) {
      if (item.type !== "toolCall" || item.toolKind !== "other" || item.status === "failed") continue;
      if (onlyOpenCalls && item.status !== "in_progress") continue;
      if (!isString(item.name) || !tools.test(item.name)) continue;
      const list = isRecord(item.arguments) ? item.arguments.Subagents : undefined;
      count += Array.isArray(list) && list.length > 0 ? list.length : 1;
    }
    return count;
  }

  #selfWakesLeft(thread: AcpThread, turn: AcpTurn): number {
    const promptEnded = turn.lastPrompt !== null && thread.openPrompts === 0;
    return this.#selfWakesStarted(turn, promptEnded && this.#agentIsSince(this.#flavor.promptOutlastsSelfWakesSince));
  }

  readonly #watchSelfWake = Effect.fn("AcpAgentClient.watchSelfWake")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    wake: { left: number; until: number; commands: string },
  ) {
    let before: string | undefined;
    let changedAt: number | null = null;
    while (Date.now() < wake.until) {
      yield* Effect.sleep(ACP_BACKGROUND_POLL_MS);
      if (this.#selfWakes.get(thread) !== wake) return;
      if (thread.activeTurn || thread.promptsOutlivingTurn > 0 || this.#openingTurns.has(thread.id)) {
        before = undefined;
        changedAt = null;
        continue;
      }
      if (this.#threads.get(thread.id) !== thread || thread.needsResume) break;
      if (changedAt === null) {
        const read = yield* Effect.result(this.#sessionUpdatedAt(thread));
        if (Result.isFailure(read)) continue;
        if (read.success === null) break;
        if (before === undefined || read.success === before) {
          before = read.success;
          continue;
        }
        changedAt = Date.now();
      }
      if (wake.commands && Date.now() - changedAt < ACP_OWN_REPLY_WAIT_MS) continue;
      if (this.#selfWakes.get(thread) !== wake) return;
      if (thread.activeTurn || thread.promptsOutlivingTurn > 0 || this.#openingTurns.has(thread.id)) {
        before = undefined;
        changedAt = null;
        continue;
      }
      if (this.#threads.get(thread.id) !== thread || thread.needsResume) break;
      wake.left -= 1;
      yield* this.#startWakeTurn(thread, wake.commands ? BACKGROUND_WAKE_NOTE : SELF_WAKE_NOTE);
      return;
    }
    if (this.#selfWakes.get(thread) !== wake) return;
    this.#selfWakes.delete(thread);
    this.#showCommandWait(thread, false);
  });

  #catchOwnReply(thread: AcpThread, update: SessionUpdate): AcpTurn | null {
    const wake = this.#selfWakes.get(thread);
    if (!wake?.commands || this.#openingTurns.has(thread.id) || thread.needsResume) return null;
    if (this.#threads.get(thread.id) !== thread || ownReplyStep(update) === null) return null;
    wake.left -= 1;
    const turn = this.#beginTurn(thread, randomUUID(), { unprompted: false, answerOptional: true, wake: true });
    turn.beforeWakeEcho = null;
    turn.awaitingCommands = true;
    turn.awaitedOwnReply = true;
    thread.wakesAfterCommands = true;
    turn.task = Effect.runSync(
      Effect.forkIn(this.#followOwnReply(thread, turn), this.#scope, { startImmediately: true }),
    );
    Effect.runFork(this.#watchStall(thread, turn).pipe(Effect.forkIn(this.#scope)));
    return turn;
  }

  readonly #followOwnReply = Effect.fn("AcpAgentClient.followOwnReply")(function* (
    this: AcpAgentClient,
    thread: AcpThread,
    turn: AcpTurn,
  ) {
    const wake = yield* this.#awaitSessionChange(thread, turn);
    turn.awaitingCommands = false;
    if (thread.activeTurn !== turn || turn.completing || turn.stopped) return;
    if (wake === "changed") {
      this.#keepReplyDuringCommands(thread, turn);
      return yield* this.#consumePrompt(thread, turn, [{ type: "text", text: BACKGROUND_WAKE_NOTE }], {});
    }
    for (let steer = turn.steerReplies.shift(); steer; steer = turn.steerReplies.shift()) {
      const reply = yield* this.#steerReply(thread, turn, steer);
      if (thread.activeTurn !== turn || turn.completing) return;
      if (Result.isFailure(reply)) {
        const [status, error] = turn.stopped ? ["interrupted", null] : ["failed", reply.failure.cause];
        return yield* this.#completeTurn(thread, turn, status, error);
      }
      this.#reportPromptUsage(thread, turn, reply.success);
    }
    const sdkHarness = this.#flavor.sdkHarness;
    if (turn.failedRunOpen && turn.stopped) return yield* this.#completeTurn(thread, turn, "interrupted", null);
    if (turn.failedRunOpen && turn.runFailure && sdkHarness) {
      const failureAt = turn.sdkFailureAt ?? Math.max(0, turn.text.lastIndexOf(turn.runFailure.text));
      this.#noteSdkFailure(thread, turn, sdkHarness, failureAt, turn.runFailure.text);
      return yield* this.#completeTurn(thread, turn, "failed", turn.providerError ?? turn.runFailure.text);
    }
    takeOwnReplyLimit(turn, sdkHarness);
    const limit = usageLimitFailure(turn);
    yield* this.#completeTurn(thread, turn, limit === null ? "completed" : "failed", limit);
  });

  #showCommandWait(thread: AcpThread, shown: boolean): void {
    if (thread.showsCommandWait === shown) return;
    thread.showsCommandWait = shown;
    this.emit("notification", { method: "openbot/background-work", params: { threadId: thread.id, running: shown } });
  }

  wakesAfterBackgroundWork(threadId: string): Effect.Effect<boolean, ProviderClientOperationError> {
    return Effect.succeed(this.#threads.get(threadId)?.showsCommandWait === true);
  }

  waitsOnBackgroundSubagent(threadId: string): Effect.Effect<boolean, ProviderClientOperationError> {
    return Effect.sync(() => {
      const thread = this.#threads.get(threadId);
      return thread !== undefined && this.#holdsPrompt(thread) && this.#backgroundSubagentRuns(thread);
    });
  }

  #commandWithoutResult(turn: AcpTurn, update: AcpToolCallUpdate, toolKind: string): string | null {
    const id = update.toolCallId;
    if (toolKind !== "execute" || update.status !== "completed" || turn.stopped || turn.declinedToolCalls.has(id))
      return null;
    const earlier = turn.toolItems.get(id);
    if ((update.rawOutput ?? earlier?.result ?? null) !== null || update.content?.length) return null;
    const input = update.rawInput ?? earlier?.arguments;
    return isRecord(input) && isString(input.command) ? (this.#flavor.commandWithoutResult ?? null) : null;
  }

  #isApprovedEditSweep(turn: AcpTurn, update: AcpToolCallUpdate, toolKind: string): boolean {
    const sweep = this.#flavor.approvedEditSweep;
    if (!sweep) return false;
    const id = update.toolCallId;
    if (
      update.sessionUpdate === "tool_call" &&
      toolKind === "edit" &&
      update.status !== "pending" &&
      !turn.approvedEditRuns.has(id) &&
      !turn.approvedEdits.some((edit) => edit.id === id)
    ) {
      const approved = claimApprovedEdit(turn.approvedEdits, toolCallPaths(update));
      if (approved) turn.approvedEditRuns.set(id, approved);
    }
    if (update.status === "completed") {
      const approved = turn.approvedEditRuns.get(id);
      if (approved) turn.approvedEditsRan.add(approved);
      turn.approvedEdits = turn.approvedEdits.filter((edit) => edit.id !== id);
    }
    return update.status === "failed" && turn.approvedEditsRan.has(id) && sweep.test(toolOutputText(update.rawOutput));
  }

  #confineProcess(target: SpawnTarget): SpawnTarget {
    const confined = this.options.confine?.(target) ?? target;
    this.#sandboxWritableRoots = confined.sandboxWritableRoots ?? null;
    return confined;
  }

  #sandboxDeniesWrites(paths: readonly string[]): boolean {
    const roots = this.#sandboxWritableRoots;
    return (
      roots !== null && paths.length > 0 && paths.every((path) => isAbsolute(path) && !insideFoldersOnDisk(path, roots))
    );
  }

  readonly #requestPermission = Effect.fn("AcpAgentClient.requestPermission")(function* (
    this: AcpAgentClient,
    params: RequestPermissionRequest,
  ): Effect.fn.Return<RequestPermissionResponse, ProviderClientOperationError> {
    if (this.options.profileGeneration) {
      const allow = params.options.find((candidate) => candidate.kind === "allow_once");
      if (this.options.mediaGeneration && allow && this.#flavor.mediaTools?.permitted(params.toolCall))
        return { outcome: { outcome: "selected", optionId: allow.optionId } };
      const turn = this.#threads.get(params.sessionId)?.activeTurn;
      if (turn) turn.refusedTool = true;
      return { outcome: { outcome: "cancelled" } };
    }
    if (this.#historyReplays.has(params.sessionId)) return { outcome: { outcome: "cancelled" } };
    const thread = this.#threads.get(params.sessionId);
    if (thread?.needsResume && !thread.activeTurn) return { outcome: { outcome: "cancelled" } };
    if (thread && (this.#hidesHermesTurn(thread) || thread.stoppedEntries.has(params.toolCall.toolCallId)))
      return { outcome: { outcome: "cancelled" } };
    const turn = thread?.activeTurn;
    const turnId = turn?.id ?? randomUUID();
    const { toolCallId } = params.toolCall;
    const toolKind = params.toolCall.kind ?? turn?.toolKinds.get(toolCallId);
    const earlierInput = turn?.toolItems.get(toolCallId)?.arguments ?? thread?.subagents.toolInput(toolCallId);
    const identity = thread?.toolIdentities.get(toolCallId);
    const runs = turn ? !turn.stopped && !turn.completing : thread !== undefined && this.#holdsPrompt(thread);
    const toolCall = {
      ...params.toolCall,
      ...(identity && "title" in identity ? identity : {}),
      locations: params.toolCall.locations ?? turn?.toolLocations.get(toolCallId) ?? null,
      rawInput: params.toolCall.rawInput ?? earlierInput,
    };
    const kind =
      toolKind === "execute"
        ? "command"
        : ["edit", "delete", "move"].includes(toolKind ?? "")
          ? "file-change"
          : "permissions";
    const namedToolCall = { ...toolCall, title: toolCall.title ?? turn?.toolNames.get(toolCallId) ?? null };
    const question = acpPermissionQuestion(namedToolCall, toolKind, params.options);
    if (
      !question &&
      thread &&
      runs &&
      (((this.options.confine || this.#flavor.bridgeToolsWithoutCard) &&
        callsBridgeTool(thread, namedToolCall, kind, this.#flavor)) ||
        (this.options.confine && runsConfinedCommand(toolCall, kind, this.#flavor.mcpCallInputNamesServer)) ||
        (this.options.confine && this.#flavor.webRequest?.(namedToolCall)) ||
        (this.options.confine &&
          this.#flavor.toolNameInTitle &&
          kind === "permissions" &&
          runsTitledTool(thread, namedToolCall.title)) ||
        (kind === "permissions" &&
          turn?.quietNoUpdate &&
          callsNoUpdateTool(thread, namedToolCall.title, this.#flavor.serverToolTitle)))
    ) {
      const option = params.options.find((candidate) => candidate.kind === "allow_once");
      if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
    }
    const mcpCall = kind === "permissions" && thread ? this.#mcpPermissionCall(thread, namedToolCall) : null;
    const requestedPermissions = kind === "permissions" ? { [params.toolCall.kind ?? "file-system"]: true } : null;
    const filePaths = kind === "file-change" ? permissionFilePaths(toolCall, thread?.cwd) : [];
    const readPaths =
      this.options.confine && thread && (turn || runs) && toolKind === "read"
        ? (this.#flavor.untrustedReadPaths?.(namedToolCall, thread.cwd, getString(earlierInput, "command")) ?? [])
        : [];
    if (turn && filePaths.length > 0 && !turn.toolLocations.has(toolCallId))
      turn.toolLocations.set(
        toolCallId,
        filePaths.map((path) => ({ path })),
      );
    if (toolKind !== "move" && turn?.stopped !== true && this.#sandboxDeniesWrites(filePaths)) {
      const option = params.options.find((candidate) => candidate.kind === "allow_once");
      if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
    }
    const permissionCall = toolCallKey(params.sessionId, toolCallId);
    const stoppedWaiting = new AbortController();
    this.#openPermissionToolCalls.set(permissionCall, stoppedWaiting);
    if (this.#cancelledPermissionCalls.delete(permissionCall)) stoppedWaiting.abort(PROVIDER_STOPPED_WAITING);
    const answer = yield* this.#waitForUser(
      turn,
      this.#serverRequests
        .call(
          question
            ? "item/tool/requestUserInput"
            : `item/${kind === "command" ? "commandExecution" : kind === "file-change" ? "fileChange" : "permissions"}/requestApproval`,
          question
            ? { threadId: params.sessionId, turnId, questions: [question.question], onlyChoices: question.choices }
            : {
                threadId: params.sessionId,
                turnId,
                command: toolKind === "execute" ? printableInput(toolCall.rawInput) : (mcpCall?.input ?? null),
                reason: mcpCall?.reason ?? params.toolCall.title ?? toolCall.title ?? null,
                ...(mcpCall ? { appTool: mcpCall.appTool } : {}),
                permissions: requestedPermissions,
                grantRoot: filePaths.length === 1 ? filePaths[0] : null,
                ...(filePaths.length > 0 ? { filePaths } : {}),
                ...(this.options.confine && toolKind !== "move" ? { confinedWritePaths: filePaths } : {}),
                ...(readPaths.length > 0 ? { confinedReadPaths: readPaths } : {}),
              },
          turn ? AbortSignal.any([turn.stop.signal, stoppedWaiting.signal]) : stoppedWaiting.signal,
        )
        .pipe(
          toProviderClientOperationError,
          Effect.catchIf(
            () => turn?.stopped === true || stoppedWaiting.signal.aborted,
            () => Effect.succeed(null),
          ),
          Effect.map((result) => ({ result, turnEnded: turn?.stopped === true || turn?.completing === true })),
        ),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (this.#openPermissionToolCalls.get(permissionCall) === stoppedWaiting)
            this.#openPermissionToolCalls.delete(permissionCall);
        }),
      ),
    );
    const { result } = answer;
    if (answer.turnEnded || (result === null && stoppedWaiting.signal.aborted))
      return { outcome: { outcome: "cancelled" } };
    if (question) {
      const optionId = question.optionId(result);
      return optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } };
    }
    const accepted =
      isRecord(result) &&
      (result.decision === "accept" ||
        result.decision === "approved" ||
        (isRecord(result.permissions) && Object.keys(result.permissions).length > 0));
    if (!accepted) turn?.declinedToolCalls.add(toolCallId);
    const option = bestPermissionOption(params.options, accepted);
    if (turn && accepted && option && toolKind === "edit" && this.#flavor.approvedEditSweep) {
      turn.approvedEdits.push({
        id: toolCallId,
        paths: toolCallPaths(toolCall, turn.toolItems.get(toolCallId)?.arguments),
      });
    }
    return option
      ? { outcome: { outcome: "selected", optionId: option.optionId } }
      : { outcome: { outcome: "cancelled" } };
  });

  readonly #requestUserInput = Effect.fn("AcpAgentClient.requestUserInput")(function* (
    this: AcpAgentClient,
    method: string,
    params: DynamicRecord,
  ): Effect.fn.Return<DynamicRecord, ProviderClientOperationError> {
    const sessionId = getString(params, "sessionId") ?? [...this.#threads.ids()][0];
    const own = [this.#flavor.userQuestions, this.#flavor.planApproval].find(
      (request) => request?.method === method.replace(/^_/u, ""),
    );
    if (sessionId && this.#historyReplays.has(sessionId)) return own ? own.reply([], {}) : {};
    const thread = sessionId ? this.#threads.get(sessionId) : undefined;
    const asked = own
      ? (own.questions?.(params) ?? getArray(params, "questions").filter(isRecord)).map((question, index) => ({
          ...question,
          id: `question-${index}`,
          question: getString(question, "question") ?? "",
        }))
      : null;
    const toolCallId = own ? getString(params, "toolCallId") : null;
    const questionCall = sessionId && toolCallId ? toolCallKey(sessionId, toolCallId) : null;
    const stoppedWaiting = new AbortController();
    if (questionCall) this.#openQuestionToolCalls.set(questionCall, stoppedWaiting);
    const result = yield* this.#waitForUser(
      thread?.activeTurn,
      this.#serverRequests.call(
        "item/tool/requestUserInput",
        {
          ...params,
          ...(asked ? { questions: asked } : {}),
          threadId: sessionId,
          turnId: thread?.activeTurn?.id ?? randomUUID(),
          sourceMethod: method,
        },
        stoppedWaiting.signal,
      ),
    ).pipe(
      toProviderClientOperationError,
      Effect.catchIf(
        () => stoppedWaiting.signal.aborted,
        () => Effect.succeed({}),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          if (questionCall && this.#openQuestionToolCalls.get(questionCall) === stoppedWaiting)
            this.#openQuestionToolCalls.delete(questionCall);
        }),
      ),
    );
    return yield* providerSync(() => {
      if (!(own && asked)) return isRecord(result) ? result : {};
      const answers = getRecord(result, "answers") ?? {};
      return own.reply(
        asked,
        Object.fromEntries(asked.map(({ id }) => [id, getArray(answers[id], "answers").filter(isString)])),
      );
    });
  });

  readonly #requestMcpElicitation = Effect.fn("AcpAgentClient.requestMcpElicitation")(function* (
    this: AcpAgentClient,
    params: DynamicRecord,
  ): Effect.fn.Return<DynamicRecord, ProviderClientOperationError> {
    const sessionId = getString(params, "sessionId") ?? [...this.#threads.ids()][0];
    if (sessionId && this.#historyReplays.has(sessionId)) return { outcome: "cancel" };
    const turn = sessionId ? this.#threads.get(sessionId)?.activeTurn : undefined;
    const serverName = getString(params, "serverName");
    const openServerCalls =
      sessionId && turn && serverName
        ? [...turn.toolItems]
            .filter(([, item]) => isString(item.name) && item.name.startsWith(`${serverName}__`))
            .map(([toolCallId]) => toolCallKey(sessionId, toolCallId))
        : [];
    const serverToolCalls = openServerCalls.length === 1 ? openServerCalls : [];
    const stoppedWaiting = new AbortController();
    const toolCallEnded = new AbortController();
    toolCallEnded.signal.addEventListener("abort", () => stoppedWaiting.abort(), { once: true });
    for (const call of serverToolCalls) this.#openQuestionToolCalls.set(call, toolCallEnded);
    const result = yield* this.#waitForUser(
      turn,
      this.#serverRequests.call(
        "mcpServer/elicitation/request",
        { ...params, threadId: sessionId, turnId: turn?.id ?? randomUUID() },
        turn ? AbortSignal.any([turn.stop.signal, stoppedWaiting.signal]) : stoppedWaiting.signal,
      ),
    ).pipe(
      toProviderClientOperationError,
      Effect.catchIf(
        () => turn?.stopped === true || stoppedWaiting.signal.aborted,
        () => Effect.succeed(null),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          for (const call of serverToolCalls)
            if (this.#openQuestionToolCalls.get(call) === toolCallEnded) this.#openQuestionToolCalls.delete(call);
        }),
      ),
    );
    const action = getString(result, "action");
    const content = getRecord(result, "content");
    if (action === "accept") return content ? { outcome: action, content } : { outcome: action };
    return { outcome: action === "decline" ? action : "cancel" };
  });

  readonly #createElicitation = Effect.fn("AcpAgentClient.createElicitation")(function* (
    this: AcpAgentClient,
    params: CreateElicitationRequest,
  ): Effect.fn.Return<CreateElicitationResponse, ProviderClientOperationError> {
    const properties = getRecord(getRecord(params, "requestedSchema"), "properties") ?? {};
    const { questions, typedTextFields } = acpElicitationQuestions(
      params,
      this.#flavor.elicitationQuestionInTitle === true,
    );
    if (questions.length === 0) {
      questions.push({
        id: "response",
        header: "ACP",
        question: getString(params, "message") ?? "ACP needs confirmation.",
        isSecret: false,
        options: null,
      });
    }
    const result = yield* this.#requestUserInput("session/elicitation", { ...params, questions });
    const answers = isRecord(result.answers) ? result.answers : null;
    if (!answers) return { action: "decline" };
    const content: Record<string, ElicitationContentValue> = {};
    for (const [id, answerValue] of Object.entries(answers)) {
      const answer = isRecord(answerValue) ? getArray(answerValue, "answers").filter(isString) : [];
      if (answer.length === 0) continue;
      const property = isRecord(properties[id]) ? properties[id] : undefined;
      const typedTextField = property ? typedTextFields.get(id) : undefined;
      if (!property || !typedTextField) {
        content[id] = elicitationValue(property, answer);
        continue;
      }
      const picked = answer.filter((text) => isElicitationChoiceAnswer(property, text));
      const typed = answer.filter((text) => !isElicitationChoiceAnswer(property, text));
      if (picked.length > 0) content[id] = elicitationValue(property, picked);
      if (typed.length > 0) content[typedTextField] = typed.join("\n");
    }
    return Object.keys(content).length > 0 ? { action: "accept", content } : { action: "decline" };
  });

  readonly #withBackgroundTurn = Effect.fn("AcpAgentClient.withBackgroundTurn")(function* (
    this: AcpAgentClient,
    call: DynamicToolCallParams,
  ) {
    const thread = this.#threads.get(call.threadId);
    const until = Date.now() + ACP_BACKGROUND_TURN_OPEN_MS;
    while (thread?.backgroundTurnsLive && !thread.activeTurn && Date.now() < until)
      yield* Effect.sleep(ACP_BACKGROUND_TURN_OPEN_POLL_MS);
    return thread?.activeTurn?.unprompted ? { ...call, turnId: thread.activeTurn.id } : call;
  });

  readonly #callDynamicTool = Effect.fn("AcpAgentClient.callDynamicTool")(function* (
    this: AcpAgentClient,
    call: DynamicToolCallParams,
    signal: AbortSignal,
    detachAfterMs: number | undefined,
    subagent: boolean,
  ): Effect.fn.Return<DynamicToolResult, ProviderClientOperationError> {
    if (this.#historyReplays.has(call.threadId)) {
      return { success: false, contentItems: [{ type: "inputText", text: "History replay cannot execute tools." }] };
    }
    const params = call.tool === ROUTINE_NO_UPDATE_TOOL && !subagent ? yield* this.#withBackgroundTurn(call) : call;
    const turn = this.#threads.get(params.threadId)?.activeTurn;
    if (turn) markAnswered(turn);
    const deadlines =
      turn?.id === params.turnId
        ? [
            this.#flavor.mcpToolCallLimitMs === undefined
              ? undefined
              : this.#flavor.mcpToolCallLimitMs - MCP_TOOL_CALL_ANSWER_MARGIN_MS,
            detachAfterMs,
          ].filter((ms) => ms !== undefined)
        : [];
    const ownTurn = turn?.id === params.turnId ? turn : null;
    if (ownTurn) ownTurn.openbotToolCalls += 1;
    const cutOff = new AbortController();
    const cutOffTimer =
      this.#flavor.ignoresMcpProgress && this.#flavor.mcpToolCallLimitMs !== undefined
        ? setTimeout(
            () => cutOff.abort(PROVIDER_STOPPED_WAITING),
            this.#flavor.mcpToolCallLimitMs - MCP_TOOL_CALL_CUT_OFF_MARGIN_MS,
          )
        : undefined;
    const result = yield* this.#serverRequests
      .call(
        "item/tool/call",
        params,
        AbortSignal.any([signal, cutOff.signal]),
        detachAfterMs,
        deadlines.length > 0 ? Math.min(...deadlines) : undefined,
        subagent,
      )
      .pipe(
        toProviderClientOperationError,
        Effect.catch((failure) =>
          cutOff.signal.aborted && !signal.aborted ? Effect.succeed(cutOffResult(params.tool)) : Effect.fail(failure),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            clearTimeout(cutOffTimer);
            if (!ownTurn) return;
            ownTurn.openbotToolCalls -= 1;
            ownTurn.lastActivityAt = Date.now();
          }),
        ),
      );
    if (!isDynamicToolResult(result))
      return yield* providerFailure(new Error("OpenBot returned an invalid dynamic tool result."));
    if (turn?.id === params.turnId && params.tool === ROUTINE_NO_UPDATE_TOOL)
      turn.quietNoUpdate = resultStatus(result) === "quiet";
    if (turn?.id === params.turnId && postsChannelResult(params, result)) turn.channelResultPosted = true;
    if (turn?.id === params.turnId && params.tool === CLOSE_WAIT_TOOL && resultStatus(result) === "shown")
      turn.quietNoUpdate = false;
    if (turn?.id === params.turnId && params.tool === ROUTINE_REPORT_FAILURE_TOOL && result.success)
      turn.quietNoUpdate = false;
    if (!subagent && holdsImage(result) && (yield* this.readsOnlyText(params.threadId))) return withoutImages(result);
    return result;
  });

  #requireThread(id: string): AcpThread {
    const thread = this.#threads.get(id);
    if (!thread) throw new Error(`Unknown ACP session: ${id}`);
    return thread;
  }

  #requireConnection(): ClientSideConnection {
    return this.#transport.requireConnection();
  }
}

interface PromptMedia {
  acceptsAudio: boolean;
  acceptsImages: boolean;
  fitImage: ImageFitter | null | undefined;
  base64Bytes: number;
  refusesDamagedPictures: boolean;
}

const promptBlocksEffect = Effect.fn("AcpAgentClient.promptBlocks")(function* (params: unknown, media: PromptMedia) {
  const blocks: ContentBlock[] = [];
  let audioBase64Bytes = 0;
  let mediaBase64Bytes = 0;
  let imagesFull = false;
  for (const item of getArray(params, "input")) {
    if (!isRecord(item)) continue;
    if (item.type === "text" && isString(item.text)) blocks.push({ type: "text", text: item.text });
    if (item.type === "mention" && isString(item.path)) {
      const path = item.path;
      blocks.push({ type: "text", text: `Attached local file: ${path}` });
      const mimeType = attachmentMimeTypeForName(path);
      if (!media.acceptsAudio || !mimeType.startsWith("audio/")) continue;
      const { size } = yield* providerCall(() => stat(path));
      const base64Bytes = Math.ceil(size / 3) * 4;
      if (audioBase64Bytes + base64Bytes > ACP_PROMPT_AUDIO_BASE64_BYTES) continue;
      if (mediaBase64Bytes + base64Bytes > media.base64Bytes) continue;
      const data = (yield* providerCall(() => readFile(path))).toString("base64");
      audioBase64Bytes += data.length;
      mediaBase64Bytes += data.length;
      blocks.push({ type: "audio", data, mimeType });
    }
    if (item.type === "localImage" && isString(item.path)) {
      const path = item.path;
      const image =
        imagesFull || !media.acceptsImages ? null : promptImage(yield* providerCall(() => readFile(path)), path, media);
      if (image === "damaged") {
        blocks.push({ type: "text", text: damagedPictureNote(path) });
        continue;
      }
      if (!image || mediaBase64Bytes + image.data.length > media.base64Bytes) {
        imagesFull = true;
        blocks.push({ type: "text", text: `Attached local file: ${path}` });
        continue;
      }
      mediaBase64Bytes += image.data.length;
      blocks.push({ type: "image", data: image.data, mimeType: image.mimeType, uri: path });
    }
  }
  return blocks;
});

function promptImage(
  bytes: Buffer,
  path: string,
  { fitImage, refusesDamagedPictures }: PromptMedia,
): { data: string; mimeType: string } | "damaged" {
  const checked = refusesDamagedPictures || bytes.length > ACP_PROMPT_IMAGE_FIT_BYTES;
  const fitted = fitImage && checked ? fitImage(bytes, ACP_PROMPT_IMAGE_FIT_BYTES) : null;
  if (refusesDamagedPictures && fitted === "damaged") return "damaged";
  const dataUrl = fitted && typeof fitted === "object" ? /^data:([^;,]+);base64,(.*)$/su.exec(fitted.dataUrl) : null;
  if (dataUrl?.[1] && dataUrl[2]) return { mimeType: dataUrl[1], data: dataUrl[2] };
  return { data: bytes.toString("base64"), mimeType: imageMimeTypeOfBytes(bytes) ?? attachmentMimeTypeForName(path) };
}

function permissionFilePaths(toolCall: RequestPermissionRequest["toolCall"], cwd: string | undefined): string[] {
  const paths = [
    ...(toolCall.locations ?? []).map((location) => location.path),
    ...(toolCall.content ?? []).flatMap((item) => (item.type === "diff" ? [item.path] : [])),
  ];
  return [...new Set(paths.map((path) => (cwd ? resolve(cwd, path) : path)))];
}

function printableInput(value: unknown): string | null {
  if (isString(value)) return value;
  if (value === undefined || value === null) return null;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

type PermissionRequestCalls = Map<string | number, string>;

type AcpToolCallUpdate = Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>;

const holdsPicture = (content: AcpToolCallUpdate["content"]) =>
  content?.some((block) => block.type === "content" && block.content.type === "image") === true;

function cutOffResult(tool: string): DynamicToolResult {
  const text = `OpenBot stopped waiting for ${tool}, because a tool call can take 3 minutes at most here. The step can be complete or not. Check its result before you call ${tool} again.`;
  return { success: false, contentItems: [{ type: "inputText", text }] };
}

function waitsOrPolls(step: ThreadItem): boolean {
  const name = isString(step.name) ? step.name : "";
  const command = isRecord(step.arguments) && isString(step.arguments.command) ? step.arguments.command : "";
  return (ACP_TOOL_IDENTIFIER.test(name) && ACP_WAITING_TOOL.test(name)) || ACP_WAITING_COMMAND.test(command);
}

function calledBeforeSameStepEnded(turn: AcpTurn, id: string, key: string): boolean {
  const countedAtCall = turn.stepsCountedAtCall.get(id) ?? turn.countedSteps;
  return turn.recentSteps.some((recent) => recent.key === key && recent.order > countedAtCall);
}

function nextToolFailures(
  previous: AcpToolFailures | null,
  id: string,
  step: ThreadItem,
  failed: boolean,
): AcpToolFailures | null {
  const name = isString(step.name) ? step.name : null;
  if (!failed || name === null || step.toolKind === "execute" || name === ACP_CODE_MODE_TOOL || waitsOrPolls(step))
    return null;
  if (previous?.name !== name) return { name, callIds: [id], checkAt: ACP_REPEATED_STEPS };
  return { ...previous, callIds: [...previous.callIds, id] };
}

function repeatsCycle(steps: readonly AcpStep[], period: number): boolean {
  return steps.every((step, index) => index < period || step.key === steps[index - period]?.key);
}

function repeatsSteps(steps: readonly AcpStep[]): RepeatedStepStop | null {
  for (let period = 1; period <= ACP_REPEATED_STEP_CYCLE; period += 1) {
    const failures = steps.slice(-period * ACP_REPEATED_TOOL_FAILURES);
    if (
      failures.length === period * ACP_REPEATED_TOOL_FAILURES &&
      failures.every((step) => step.failed) &&
      repeatsCycle(failures, period)
    )
      return "error.agent.toolLoopStopped";
    const repeated = steps.slice(-period * ACP_REPEATED_STEPS);
    if (repeated.length === period * ACP_REPEATED_STEPS && repeatsCycle(repeated, period))
      return "error.agent.repeatedStepStopped";
  }
  return null;
}

function toolCallKey(sessionId: string, toolCallId: string): string {
  return JSON.stringify([sessionId, toolCallId]);
}

function toolCallPaths(
  call: { readonly locations?: readonly { readonly path: string }[] | null; readonly rawInput?: unknown },
  earlierInput?: unknown,
): string[] {
  const paths = (call.locations ?? []).map((location) => location.path);
  for (const input of [call.rawInput, earlierInput]) {
    if (!isRecord(input)) continue;
    for (const key of ["TargetFile", "file_path", "path"]) {
      const value = input[key];
      if (isString(value)) paths.push(value);
    }
  }
  return [...new Set(paths.map((path) => path.replace(/\\/g, "/").toLowerCase()))];
}

function claimApprovedEdit(
  approvedEdits: { id: string; paths: readonly string[] }[],
  paths: readonly string[],
): string | undefined {
  let index = approvedEdits.findIndex((edit) => edit.paths.some((path) => paths.includes(path)));
  if (index < 0 && approvedEdits.length === 1 && (paths.length === 0 || approvedEdits[0]?.paths.length === 0)) {
    index = 0;
  }
  return index < 0 ? undefined : approvedEdits.splice(index, 1)[0]?.id;
}

function toolOutputText(rawOutput: unknown): string {
  if (isString(rawOutput)) return rawOutput;
  return isRecord(rawOutput) && isString(rawOutput.output) ? rawOutput.output : "";
}

const ACP_MCP_PERMISSION_TITLE = /^Run mcp_(.+?)\??$/u;

function mcpToolCallTarget(
  toolCall: RequestPermissionRequest["toolCall"],
  serverNames: readonly string[],
  serverToolTitle: true | undefined,
): { server: string; tool: string; input: unknown } | null {
  const input = isRecord(toolCall.rawInput) ? toolCall.rawInput : null;
  if (input && isString(input.ServerName) && isString(input.ToolName)) {
    const given = input.ServerName.toLowerCase();
    const server = serverNames.find((candidate) => candidate.toLowerCase() === given) ?? input.ServerName;
    return { server, tool: input.ToolName, input: input.Arguments };
  }
  const titled = serverToolTitle ? serverToolInTitle(toolCall.title?.trim() ?? "") : null;
  const titledServer =
    titled && serverNames.find((candidate) => candidate.toLowerCase() === titled.server.toLowerCase());
  if (titled && titledServer) {
    const callInput = input && input.toolName === titled.tool && Object.hasOwn(input, "args") ? input.args : input;
    return { server: titledServer, tool: titled.tool, input: callInput };
  }
  const named = ACP_MCP_PERMISSION_TITLE.exec(toolCall.title?.trim() ?? "")?.[1];
  if (!named) return null;
  const lowered = named.toLowerCase();
  const server = serverNames
    .filter((candidate) => lowered.startsWith(`${candidate.toLowerCase()}_`) && named.length > candidate.length + 1)
    .sort((a, b) => b.length - a.length)[0];
  return server ? { server, tool: named.slice(server.length + 1), input: toolCall.rawInput } : null;
}

function serverToolInTitle(title: string): { server: string; tool: string } | null {
  const split = title.lastIndexOf(": ");
  if (split < 0) return null;
  const tool = title.slice(split + 2);
  const name = title.slice(0, split);
  const server = name.slice(0, -(tool.length + 1));
  return tool && server && name === `${server}-${tool}` ? { server, tool } : null;
}

function bestPermissionOption(options: PermissionOption[], accepted: boolean): PermissionOption | null {
  const kinds = accepted ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
  return kinds.flatMap((kind) => options.filter((option) => option.kind === kind))[0] ?? null;
}

function callsBridgeTool(
  thread: AcpThread,
  toolCall: RequestPermissionRequest["toolCall"],
  kind: "command" | "file-change" | "permissions",
  flavor: Pick<AcpFlavor, "mcpCallInputNamesServer" | "serverToolTitle">,
): boolean {
  const input = isRecord(toolCall.rawInput) ? toolCall.rawInput : null;
  if (kind === "file-change" || (input && Object.hasOwn(input, "CommandLine"))) return false;
  if (flavor.mcpCallInputNamesServer && input && Object.hasOwn(input, "ServerName"))
    return thread.dynamicTools.some(
      (namespace) =>
        namespace.name === input.ServerName && namespace.tools.some((tool) => tool.name === input.ToolName),
    );
  if (kind !== "permissions") return false;
  const title = toolCall.title?.trim().replace(/\?$/u, "");
  return thread.dynamicTools.some((namespace) =>
    namespace.tools.some(
      (tool) => title !== undefined && namesBridgeTool(title, namespace.name, tool.name, flavor.serverToolTitle),
    ),
  );
}

function namesBridgeTool(title: string, namespace: string, tool: string, serverToolTitle: true | undefined): boolean {
  return [
    `${namespace}__${tool}`,
    `Run mcp_${namespace}_${tool}`,
    `mcp__${namespace}__${tool}`,
    `mcp_${namespace}.${tool}`,
    ...(serverToolTitle ? [`${namespace}-${tool}: ${tool}`] : []),
  ].includes(title);
}

function runsConfinedCommand(
  toolCall: RequestPermissionRequest["toolCall"],
  kind: "command" | "file-change" | "permissions",
  inputNamesServer: true | undefined,
): boolean {
  if (kind !== "command") return false;
  const input = isRecord(toolCall.rawInput) ? toolCall.rawInput : null;
  return !(inputNamesServer && input && Object.hasOwn(input, "ServerName"));
}

function runsTitledTool(thread: AcpThread, title: string | null | undefined): boolean {
  const bridgeServers = new Set(thread.mcp.servers.map((server) => server.name));
  if (!title || thread.restore.mcpServers.some((server) => !bridgeServers.has(server.name))) return false;
  const [name] = title.split(": ", 1);
  return (
    name === "Shell" || thread.dynamicTools.some((namespace) => namespace.tools.some((tool) => tool.name === name))
  );
}

function callsNoUpdateTool(
  thread: AcpThread,
  title: string | null | undefined,
  serverToolTitle: true | undefined,
): boolean {
  return thread.dynamicTools.some(
    (namespace) =>
      namespace.tools.some((tool) => tool.name === ROUTINE_NO_UPDATE_TOOL) &&
      title != null &&
      namesBridgeTool(title, namespace.name, ROUTINE_NO_UPDATE_TOOL, serverToolTitle),
  );
}

function resultRecord(result: DynamicToolResult): DynamicRecord | null {
  const [first] = result.contentItems;
  if (first?.type !== "inputText") return null;
  try {
    const value = JSON.parse(first.text);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function resultStatus(result: DynamicToolResult): string | null {
  return getString(resultRecord(result), "status");
}

function postsChannelResult(call: { tool: string; arguments: unknown }, result: DynamicToolResult): boolean {
  const name = call.tool === "tool_call" ? calledToolName(call.arguments) : call.tool;
  if (name === null || !CHANNEL_RESULT_NAMES.has(qualifiedToolName(name))) return false;
  return result.success && resultRecord(result)?.accepted === true;
}

function holdsImage(result: DynamicToolResult): boolean {
  return result.contentItems.some((item) => item.type === "inputImage");
}

function withoutImages(result: DynamicToolResult): DynamicToolResult {
  return {
    ...result,
    contentItems: [
      ...result.contentItems.filter((item) => item.type !== "inputImage"),
      { type: "inputText", text: TEXT_ONLY_MODEL_IMAGE_NOTE },
    ],
  };
}

function isDynamicToolResult(value: unknown): value is DynamicToolResult {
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

class SessionModelsNotLoadedError extends Error {
  constructor(
    message: string,
    readonly accountRefused: boolean,
  ) {
    super(message);
    this.name = "SessionModelsNotLoadedError";
  }
}

function toolWaitKey(agentId: string | null, threadId: string | null): string {
  return JSON.stringify([agentId, threadId]);
}

function toolWaitThreadParam(params: unknown): string | null {
  return getString(params, "toolWaitThreadId") ?? chatThreadParam(params);
}

function readsHistory(params: unknown): boolean {
  return isRecord(params) && params.readsHistory === true;
}

class SessionToolsNotListedError extends Error {
  constructor() {
    super("The agent opened its session before it listed OpenBot's tools.");
    this.name = "SessionToolsNotListedError";
  }
}

class MissingAcpSessionError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "MissingAcpSessionError";
  }
}

function withLeadingThought(item: ThreadItem): ThreadItem[] {
  if (item.type !== "agentMessage" || item.phase !== "final_answer" || !item.text) return [item];
  const split = splitLeadingThought(item.text);
  if (!split) return [item];
  const thought: ThreadItem = {
    ...(item.id === undefined ? {} : { id: `${item.id}:thought` }),
    type: "agentMessage",
    phase: "commentary",
    text: split.thought,
  };
  return [...(split.thought ? [thought] : []), ...(split.answer ? [{ ...item, text: split.answer }] : [])];
}

function openReplyMessageId(turn: AcpTurn): string | null {
  if (turn.leadingThought.hidden) return turn.leadingThought.messageId;
  return turn.text ? turn.textMessageId : null;
}

function endsSteeredReply(turn: AcpTurn, update: SessionUpdate): boolean {
  if (update.sessionUpdate === "agent_thought_chunk" || update.sessionUpdate === "tool_call") return true;
  if (update.sessionUpdate !== "agent_message_chunk") return false;
  const messageId = contentMessageId(update);
  return messageId !== null && turn.textMessageId !== null && messageId !== turn.textMessageId;
}

function startsHarnessText(harness: AcpFlavor["sdkHarness"], chunk: string): boolean {
  if (!harness) return false;
  const text = chunk.trimStart();
  return harness.answerIsFailure.test(chunk) || !!harness.textToolCall?.starts.some((start) => text.startsWith(start));
}

function endsAnswerMarker(turn: AcpTurn, update: SessionUpdate): boolean {
  if (update.sessionUpdate === "agent_thought_chunk" || update.sessionUpdate === "tool_call") return true;
  return update.sessionUpdate === "agent_message_chunk" && contentMessageId(update) !== turn.answerMarkerMessageId;
}

function answersSteer(turn: AcpTurn): boolean {
  return turn.steeredReplyId === turn.textMessageId && turn.sdkFailureAt === null && turn.textToolCallAt === null;
}

function isEmptyToolInput(input: unknown): boolean {
  return input === undefined || input === null || (isRecord(input) && Object.keys(input).length === 0);
}

function repeatsWholeText(streamed: string, chunk: string): boolean {
  const first = streamed.trim();
  const again = chunk.trim();
  return first !== "" && chunk.startsWith("\n\n") && (again === first || again.startsWith(`${first}\n`));
}

function contentMessageId(update: SessionNotification["update"]): string | null {
  if (!("messageId" in update) || typeof update.messageId !== "string" || update.messageId.length === 0) return null;
  return update.messageId;
}

function shownEntryId(update: SessionUpdate, toolCallKey?: (toolCallId: string) => string): string | null {
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
    return toolCallKey ? toolCallKey(update.toolCallId) : update.toolCallId;
  if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk")
    return update.content.type === "text" && update.content.text ? contentMessageId(update) : null;
  return null;
}

function withShownText(tail: ShownTail, update: SessionUpdate): ShownTail {
  if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text")
    return { ...tail, text: tail.text + update.content.text };
  if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text")
    return { ...tail, thought: tail.thought + update.content.text };
  return tail;
}

function withLoadedMessageIds(
  updates: readonly SessionUpdate[],
  toolCallKey: (toolCallId: string) => string,
): SessionUpdate[] {
  let afterTool: string | null = null;
  let chunks = 0;
  return updates.map((update) => {
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      afterTool = toolCallKey(update.toolCallId);
      chunks = 0;
      return update;
    }
    if (
      afterTool === null ||
      (update.sessionUpdate !== "agent_message_chunk" && update.sessionUpdate !== "agent_thought_chunk") ||
      contentMessageId(update) !== null
    )
      return update;
    chunks += 1;
    return { ...update, messageId: `loaded:${afterTool}:${chunks}` };
  });
}

function afterShownTail(updates: readonly SessionUpdate[], start: number, tail: ShownTail): number {
  const shown = { text: compactText(tail.text), thought: compactText(tail.thought) };
  const matched = { text: "", thought: "" };
  for (const [offset, update] of updates.slice(start).entries()) {
    if (matched.text.length >= shown.text.length && matched.thought.length >= shown.thought.length)
      return start + offset;
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") return start + offset;
    const chunk =
      update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk" ? update : null;
    if (chunk?.content.type !== "text") continue;
    const kind = chunk.sessionUpdate === "agent_message_chunk" ? "text" : "thought";
    const next = matched[kind] + compactText(chunk.content.text);
    if (!shown[kind].startsWith(next)) return start + offset;
    matched[kind] = next;
  }
  return updates.length;
}

function thoughtPartText(before: string, opensPart: boolean, text: string): string {
  if (!opensPart || !text || !before.trim()) return text;
  const lineBreaks = (/\n*$/u.exec(before)?.[0].length ?? 0) + (/^\n*/u.exec(text)?.[0].length ?? 0);
  return `${"\n".repeat(Math.max(0, 2 - lineBreaks))}${text}`;
}

function awaitsCompaction(turn: AcpTurn): boolean {
  return turn.compactionRequested === true && !turn.contextCompacted;
}

function compactedWithoutMarker(turn: AcpTurn, response: PromptResponse, tokensBefore: number | null): boolean {
  const summaryFailed = turn.compactionTokens === 0 && tokensBefore !== null && tokensBefore > 0;
  return response.stopReason === "end_turn" && turn.text.trim() !== "" && !summaryFailed;
}

function compactText(text: string): string {
  return text.replace(/\s+/gu, "");
}

function replayedText(updates: readonly SessionUpdate[], messageId: string): string {
  return updates
    .map((update) =>
      update.sessionUpdate === "agent_message_chunk" &&
      update.content.type === "text" &&
      contentMessageId(update) === messageId
        ? update.content.text
        : "",
    )
    .join("");
}

function startsBackgroundJob(rawOutput: unknown): boolean {
  const metadata = getRecord(rawOutput, "metadata");
  const nested = getArray(metadata, "toolCalls").map((call) => getRecord(call, "metadata"));
  return [metadata, ...nested].some((started) => Boolean(getString(started, "jobID")));
}

function startsBackgroundTask(rawOutput: unknown, jobsWakeSession: boolean): boolean {
  if (jobsWakeSession && startsBackgroundJob(rawOutput)) return true;
  const metadata = getRecord(rawOutput, "metadata");
  return metadata?.status === "running" && (isString(metadata.sessionID) || isString(metadata.shellID));
}

function acpStdioRelay(
  policy: AcpFlavor["relayStdioMcpServers"],
  confined: boolean,
  supportsHttpMcp: boolean,
): AcpStdioRelay {
  if (policy === true) return "all";
  if (confined) return policy === "unconfined-working-directory" ? "confined" : "none";
  if (policy === "unconfined") return "all";
  if (!supportsHttpMcp) return policy === "unconfined-working-directory" ? "working-directory" : "none";
  return "non-computer-use";
}

function isSessionNotFound(error: unknown, sessionId: string, flavor: AcpFlavor): boolean {
  if (!(error instanceof RequestError)) return false;
  const flavored = flavor.sessionNotFound?.(error, sessionId) ?? null;
  if (flavored !== null) return flavored;
  if (error.code !== -32002) return false;
  const data = isRecord(error.data) ? error.data : undefined;
  return data?.sessionId === sessionId || data?.uri === sessionId || error.message.includes(sessionId);
}

const DAMAGED_SESSION_STORE =
  /\bdatabase disk image is malformed\b|\bfile is not a database\b|\bdatabase (?:is )?corrupt/iu;

const UNREADABLE_SESSION_STORE = /^(?:Invalid Unified session store|stored JSON document is at capacity):/u;

const SESSION_TOO_LONG_TO_OPEN = /\bMaximum call stack size exceeded\b/u;

const MODEL_RESTORE_REFUSAL =
  /^(?:could not|couldn't|cannot|can't|unable to|failed to)\s+(?:restore\s+(?:the\s+|saved\s+)?model\s+\S+?|(?:load|find|use)\s+(?:the\s+|saved\s+)?model\s+(?=\S*[\d_/:-])\S+?)\.?$/iu;

const INTERNAL_ERROR_PREFIX = /^Internal error:\s*/iu;

function isUnloadableSession(error: unknown, flavor: AcpFlavor): boolean {
  if (!(error instanceof RequestError)) return false;
  if (error.code === -32603)
    return (
      DAMAGED_SESSION_STORE.test(failureText(error)) ||
      SESSION_TOO_LONG_TO_OPEN.test(failureText(error)) ||
      (flavor.unloadableOnBareRestoreError === true && isBareInternalError(error))
    );
  return error.code === -31002 && UNREADABLE_SESSION_STORE.test(error.message);
}

function isBareInternalError(error: RequestError): boolean {
  return error.message === "Internal error" && (error.data === undefined || error.data === null);
}

function failureDetail(error: RequestError): string | null {
  const data = error.data;
  const detail =
    typeof data === "string"
      ? data
      : isRecord(data)
        ? (data.details ?? data.detail ?? data.message ?? data.error)
        : undefined;
  return typeof detail === "string" && detail ? detail : null;
}

function openSteeredPrompt(thread: AcpThread, turn: AcpTurn): Deferred.Deferred<void> | null {
  return turn.lastPrompt ?? (turn.awaitedOwnReply ? thread.outlivingPrompt : null);
}

function unansweredPromptSteerIds(turn: AcpTurn): string[] {
  return [...turn.unansweredPromptSteers].flatMap(([messageId, { accepted }]) => (accepted ? [messageId] : []));
}

function waitsOnModel(turn: AcpTurn): boolean {
  return turn.toolItems.size === 0 && turn.waitingOnUser === 0;
}

function acpFailureCause(
  error: unknown,
  flavor: AcpFlavor,
  sentence: string,
  answer: string,
  endpoint: AcpCustomEndpoint | null,
): CauseCode {
  if (error instanceof RequestError) return acpRequestCause(error, flavor, sentence, answer, endpoint);
  const flavored = flavor.failureCause?.(error, answer, endpoint) ?? null;
  if (flavored) return flavored;
  if (error === "max_tokens" || error === "max_turn_requests") return "turn_limit";
  if (error === "refusal") return "content_blocked";
  const cause = textCause(classifyFailure(error), sentence);
  return cause === "unknown" && error instanceof AgentProcessExitError ? "provider_exited" : cause;
}

function acpRequestCause(
  error: RequestError,
  flavor: AcpFlavor,
  sentence: string,
  answer: string,
  endpoint: AcpCustomEndpoint | null,
): CauseCode {
  if (error.code === -32000) return "authentication";
  const status = dataHttpStatus(error.data);
  const structured =
    flavor.failureCause?.(error, answer, endpoint) ?? (status === null ? null : httpStatusCause(status));
  const text = textCause(classifyFailure(failureText(error)), sentence);
  const cause =
    structured !== null && flavor.keepsFailureCause?.(error, text) ? structured : structuredCause(structured, text);
  if (cause !== "unknown") return cause;
  if (error.code === -32600 || error.code === -32601 || error.code === -32602) return "invalid_request";
  if (error.code === -32002) return "not_found";
  return error.code === -32603 ? "provider_internal_error" : "unknown";
}

function textCause(raw: CauseCode, sentence: string): CauseCode {
  return raw === "unknown" ? classifyFailure(sentence) : raw;
}

function dataHttpStatus(data: unknown): number | null {
  if (!isRecord(data)) return null;
  for (const key of ["http_status", "httpStatus", "statusCode", "status"]) {
    const value = data[key];
    if (typeof value === "number" && Number.isInteger(value)) return value;
    if (typeof value === "string" && /^\d{1,3}$/u.test(value)) return Number(value);
  }
  return null;
}

function refusesMcpTransport({ cause }: ProviderClientOperationError): boolean {
  return SESSION_MCP_TRANSPORT_REFUSAL.test(failureText(cause).replace(URL_TEXT, ""));
}

function refusalReason(error: unknown): string {
  return (error instanceof RequestError && failureDetail(error)) || failureText(error);
}

function failureText(error: unknown): string {
  if (!(error instanceof RequestError)) return String(error);
  const detail = failureDetail(error);
  return detail && !error.message.includes(detail) ? `${String(error)}: ${detail}` : String(error);
}

const FAILURE_TEXT_PREFIX = /^(?:(?:Request)?Error:\s*)?(?:Internal error:\s*)?/u;

const MISSING_MODEL = /\b(?:not found|does not exist|unknown model|no such model|not a valid model)\b/iu;

const HARNESS_ERROR_CHUNK = /^\s*API Error: [^\n]*The response above may be incomplete\.\s*$/u;

function recordAnswerText(turn: AcpTurn, source: "stream" | "buffer"): void {
  turn.receivedOutput = true;
  if (source === "stream" && turn.stallCancel) turn.stallCancel = "answered";
  turn.interruptedAnswer = null;
}

function isAuthenticationError(error: unknown): boolean {
  if (error instanceof RequestError && error.code === -32000) return true;
  const text = failureText(error);
  return classifyUserError(text) === "auth" || /\bAPI key not valid\b|\bAPI_KEY_INVALID\b/u.test(text);
}

function answerMarkerTailStart(text: string, markers: readonly string[]): number {
  const open = text.lastIndexOf("<");
  const last = open < 0 ? "" : text.slice(open);
  const partial = last !== "" && markers.some((marker) => marker !== last && marker.startsWith(last));
  let end = partial ? open : text.length;
  for (;;) {
    const before = text.slice(0, end).trimEnd();
    const marker = markers.find((candidate) => before.endsWith(candidate));
    if (!marker) return end === text.length ? end : before.length;
    end = before.length - marker.length;
  }
}

function afterDroppedMarker(turn: AcpTurn, text: string): string {
  const joins = turn.answerMarkerDropped && !/^\s/u.test(text);
  turn.answerMarkerDropped = false;
  if (joins && /[^\n]\n$/u.test(turn.text)) return `\n${text}`;
  return joins && !/\s$/u.test(turn.text) ? `\n\n${text}` : text;
}

function afterAnswerPause(turn: AcpTurn, text: string): string {
  const joins = turn.answerPaused && !/\s$/u.test(turn.text) && !/^\s/u.test(text);
  turn.answerPaused = false;
  return joins ? `\n${text}` : text;
}

function isAnswerMarker(tail: string, markers: readonly string[]): boolean {
  const rest = markers.reduce((text, marker) => text.replaceAll(marker, ""), tail).trim();
  if (!rest) return tail.trim() !== "";
  return rest.length > HTML_COMMENT_START.length && markers.some((marker) => marker.startsWith(rest));
}
