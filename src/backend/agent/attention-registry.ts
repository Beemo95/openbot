import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CreditMediaGenerationKind } from "@openbot/contracts/credit-media";
import type { FeedbackPhone } from "@openbot/contracts/feedback";
import type { HealthReadRequest, UiBlockHealthRequest } from "@openbot/contracts/health";
import type {
  AgentApproval,
  AgentApprovalKind,
  AgentEvent,
  AgentPromptQuestion,
  AgentPromptResolution,
  AgentRuntimeSnapshot,
  BrowserTab,
  BrowserTakeoverRequest,
  BrowserVaultSkipReason,
  ConversationMessageSender,
  ConversationNearPayment,
  CreditsHold,
  CreditsHoldFree,
  LocalBrowserSecretResponse,
  MediaApprovalChoice,
  MediaApprovalOffer,
  OpenRequestKind,
  OpenRequestTime,
  RespondToApprovalInput,
  RespondToBrowserTakeoverInput,
  RespondToCreditsHoldInput,
  RespondToMediaApprovalInput,
  RespondToPromptInput,
} from "@openbot/contracts/ipc";
import {
  AGENT_RUNTIME_ATTENTION_LIMIT,
  AGENT_WELCOME_ITEM_TYPE,
  answeredPromptResolution,
  BROWSER_TAKEOVER_REASONS,
  cardBrand,
  NEAR_PAYMENT_ITEM_TYPE,
  NEAR_WALLET_LIMITS,
  openRequestId,
} from "@openbot/contracts/ipc";
import { type DynamicRecord, isOneOf, isString } from "@openbot/contracts/runtime-values";
import { normalizeTwoStepKey, twoStepKeySecret } from "@openbot/contracts/two-step-code";
import {
  type ConversationUiBlock,
  normalizeConversationUiBlock,
  UI_API_KEY_SCOPE_FIELD_ID,
  UI_BLOCK_LIMITS,
  UI_BLOCK_TEXT_ACTION_ID,
  UI_BLOCK_VERSION,
  type UiArchiveThread,
  type UiBlockAutoAnswer,
  type UiBlockResponse,
  type UiBlockSpec,
  type UiBlockState,
  type UiBlockValue,
  type UiVaultRequestKind,
  type UiVaultSavedItem,
  uiBlockActionIsPrivileged,
  uiBlockAnswersFromResponse,
  uiBlockFallbackQuestions,
  uiBlockHasPrivilegedAction,
  uiBlockOutcomeText,
  uiBlockResponseFromAnswers,
  uiConfirmPreviewEdit,
  validateUiBlockResponse,
} from "@openbot/contracts/ui-blocks";
import { sourceText } from "@openbot/i18n/source";
import { createOpenBotLogger, redactText, registerSecretValue, toLogValue } from "@openbot/logging";
import { classifyUserError } from "@openbot/user-errors";
import { Deferred, Effect, Option, Result, Schema } from "effect";
import { getDomain } from "tldts";
import type { AgentApiKeys, SavedApiKey } from "../agent-api-keys";
import type { AgentClient, AgentProvider } from "../agent-client";
import {
  type BrowserOperationError,
  browserFailure,
  isKeptValueFailure,
  SECURE_INPUT_ADDRESS_BLOCKED,
  SECURE_INPUT_CAUSE_UNKNOWN,
  secureInputFailure,
} from "../browser-effects";
import type { AgentScriptTab, PreparedBrowserSecret } from "../browser-host";
import { type BrowserCardVault, cardFillKey } from "../browser-tool-actions";
import { repairBrowserToolInput } from "../browser-tool-input";
import { type BrowserToolArguments, parseBrowserToolCall } from "../browser-tools";
import { causeHelpers } from "../effect-boundary";
import { LINK_CARD_ID_PREFIX, type LinkWallet } from "../link-wallet";
import { heldCallLimitMs } from "../mcp-approval-filter";
import type { McpFormAnswer } from "../mcp-approval-relay";
import type { NearPaymentResult, NearWallet } from "../near-wallet";
import {
  isWebProtocol,
  OPENBOT_VAULT_LOGIN_PREFIX,
  type PasswordVault,
  type PasswordVaultError,
  type SkippedVaultLogin,
  type VaultLogin,
  vaultLoginReport,
  websiteMatchesOrigin,
  websiteUrl,
} from "../password-vault";
import {
  type AppServerNotification,
  type AppServerRequest,
  type DynamicToolCallParams,
  type DynamicToolResult,
  decodeRecordResponse,
  getArray,
  getRecord,
  getString,
  isRecord,
  type RequestId,
} from "../protocol";
import {
  type VaultAgent,
  type VaultAgentChange,
  type VaultEnteredItem,
  type VaultItems,
  type VaultTypedLogin,
  vaultClosedText,
} from "../vault-items";
import { type ApprovalAutomationPolicy, NO_APPROVAL_AUTOMATION } from "./approval-automation";
import type { ConversationRuntime } from "./conversation-runtime";
import { FileChangeTargets, legacyFileChangeTarget } from "./file-change-targets";
import type { HostedSiteOperationFailed } from "./hosted-site-coordinator";
import {
  HOSTED_SITE_APPROVAL_METHOD,
  type HostedSiteApprovalTarget,
  type HostedSiteMutationContext,
} from "./hosted-site-coordinator";
import type { HostedSiteMutationTool } from "./hosted-site-events";
import { ForbiddenAttentionAnswer, InactiveAttentionRequest, UnlistedPromptAnswer } from "./inactive-attention-request";
import { isDoomLoopApproval } from "./loop-guard";
import type { McpAsker } from "./mcp-asker";
import { nearPaymentText } from "./near-payment-message";
import { openBotToolResult } from "./openbot-tool-result";
import { isPlanApprovalRequest } from "./plan-approval";
import {
  API_KEY_FIELD_ID,
  API_KEY_SCOPE_AGENT,
  answersOutsideChoices,
  apiKeyLateAnswerText,
  apiKeyPromptResult,
  apiKeyWaitingResult,
  approvalPermissions,
  browserTakeoverBlocksTools,
  browserTakeoverError,
  browserTakeoverExpiredResult,
  browserTakeoverLateNotes,
  browserTakeoverReleasedResult,
  browserTakeoverResult,
  browserTakeoverWaitingResult,
  type ClearedSecretCode,
  CONFIRM_CARD_OPEN_NOTE,
  CONFIRMED_ACTION_OPEN_NOTE,
  type ConfirmedActionOutput,
  closedQuestionTitle,
  codexAppReconnectText,
  codexAppSignInKey,
  codexAsksItself,
  commandText,
  confirmedActionPromptResult,
  DENIAL_NOTE_ID_PREFIX,
  declinedMcpElicitationText,
  denialNote,
  detachedPromptResult,
  dynamicPromptResult,
  editedPreviewQuestions,
  exceededChoiceLimit,
  expiredPromptResult,
  healthAnswered,
  healthCardOpenNote,
  healthExpiredResult,
  healthLateAnswerText,
  healthPromptResult,
  lateAnswerText,
  locationPromptResult,
  MCP_TOOL_CONSENT_ALLOW_ONCE,
  mcpAnswersWithinChoices,
  mcpElicitationQuestions,
  mcpElicitationResult,
  mcpToolCallConsent,
  OWNER_DECISION_PROMPT_NOTE,
  otherSiteLoginNote,
  otherSiteLoginWaitNote,
  ownerCardWaitingResult,
  permissionApproval,
  promptOptionsProblem,
  promptQuestions,
  promptQuestionsProblem,
  questionPromptText,
  ROUTINE_CONFIRMED_ACTION_OPEN_NOTE,
  ROUTINE_DECISION_OPEN_NOTE,
  ROUTINE_QUESTION_OPEN_NOTE,
  ROUTINE_TAKEOVER_BLOCKS_ITS_CHAT,
  ROUTINE_TAKEOVER_BLOCKS_OTHER_CHAT,
  reachedCodexApp,
  type SavedLoginSkip,
  savedLoginStoppedNote,
  savedLoginWaitNote,
  secureSubmitAlertNote,
  skippedLateAnswerText,
  skippedQuestionsText,
  spokenTurnPromptNote,
  TAKEOVER_RELEASED_BY_MESSAGE,
  type TakeoverPageChange,
  type TakeoverWaitNotes,
  teammateAnswerNote,
  UNANSWERED_QUESTION_NOTE,
  type UserEndedStep,
  uiBlockPromptResult,
  unknownLoginNote,
  userMessagePromptResult,
  VAULT_FORM_OPEN_NOTE,
  VAULT_WEBSITE_INVALID,
  validPromptQuestions,
  vaultLateAnswerText,
  vaultPromptResult,
  vaultRequestFormSpec,
  WORKFLOW_STEP_CARD_OPEN_NOTE,
  WORKFLOW_STEP_CONFIRMED_ACTION_OPEN_NOTE,
  wrongFieldNext,
} from "./prompts";
import { compactRuntimeApproval, compactRuntimeQuestion } from "./runtime-snapshot";
import { isDynamicToolCall } from "./thread-items";
import { welcomeAnswerMessageId } from "./welcome-answer";

const logger = createOpenBotLogger("attention-registry");

type PromptClient = Pick<AgentClient, "provider" | "running" | "respond" | "userInputNote">;

export interface McpApprovalCard {
  provider: AgentProvider;
  threadId: string;
  turnId: string;
  serverName: string;
  message: string;
  requestedSchema: DynamicRecord;
}

export interface DelegatedMcpElicitation {
  provider: AgentProvider;
  threadId: string;
  turnId: string;
  params: DynamicRecord;
  asker: McpAsker;
}

interface AutoAnswer {
  state: UiBlockAutoAnswer;
  timer: ReturnType<typeof setTimeout>;
  request: AppServerRequest;
  shownAt: number;
  firstTryAt?: number;
  retries: number;
}

interface PendingPrompt {
  client: PromptClient;
  id: RequestId;
  responseKind: "dynamic-tool" | "mcp-elicitation" | "user-input" | "ui-block";
  params: unknown;
  agentId: string;
  publicThreadId: string;
  turnId: string;
  messageId: string;
  questions: AgentPromptQuestion[];
  uiBlock?: SurfacedUiBlock;
  saving?: boolean;
  sendTried?: boolean;
  autoAnswer?: AutoAnswer;
  detach?: { target: LateAnswerTarget; timer?: ReturnType<typeof setTimeout> };
  expiry?: ReturnType<typeof setTimeout>;
  waitingCalls?: Set<RequestId>;
  detached?: LateAnswerTarget;
  detachedAt?: number;
  heldForOwner?: true;
  keptAfterMessage?: true;
  subagent?: true;
  teammateAsked?: true;
  workflowStepId?: string;
}

function closesForUserMessage(
  pending: PendingPrompt,
  agentId: string,
  publicThreadId: string,
  turnId: string,
): boolean {
  return (
    pending.agentId === agentId &&
    pending.publicThreadId === publicThreadId &&
    pending.turnId === turnId &&
    !pending.saving &&
    !pending.detached &&
    pending.responseKind !== "mcp-elicitation"
  );
}

function closesForOwnerMessage(
  pending: PendingApproval,
  agentId: string,
  publicThreadId: string,
  turnId: string,
): boolean {
  return (
    pending.closesOnOwnerMessage === true &&
    pending.approval.agentId === agentId &&
    pending.executionThreadId === publicThreadId &&
    pending.approval.turnId === turnId
  );
}

function staysOpenForSpeech(pending: PendingPrompt): boolean {
  return pending.uiBlock !== undefined && pending.autoAnswer === undefined;
}

function staysOpenForMessage(pending: PendingPrompt): boolean {
  return pending.uiBlock?.vault !== undefined;
}

function staysOpenForNextCard(pending: PendingPrompt): boolean {
  const block = pending.uiBlock;
  return (
    block?.spec.type === "confirm" &&
    !block.confirmed &&
    !block.vault &&
    !block.apiKey &&
    !block.location &&
    !block.health
  );
}

function leavesEmailUnsent(pending: PendingPrompt): boolean {
  return pending.uiBlock?.confirmed?.sendsEmail === true && !pending.sendTried;
}

function asksForDecision(pending: PendingPrompt): boolean {
  const block = pending.uiBlock;
  return block?.spec.type === "confirm" || block?.vault !== undefined || isPlanApprovalRequest(pending.params);
}

function closesWithWorkflowStep(pending: PendingPrompt): boolean {
  const block = pending.uiBlock;
  return (
    pending.responseKind !== "mcp-elicitation" &&
    !asksForDecision(pending) &&
    !block?.confirmed &&
    !block?.apiKey &&
    !block?.location &&
    !block?.health
  );
}

function belongsToWorkflowStep(pending: PendingPrompt): boolean {
  return pending.workflowStepId !== undefined && !pending.subagent;
}

function waitsAfterRoutineRun(pending: PendingPrompt | undefined): boolean {
  return pending?.detached?.untilNextRun === true;
}

function mayWaitAfterRoutineRun(pending: PendingPrompt): boolean {
  const block = pending.uiBlock;
  return (
    pending.responseKind !== "mcp-elicitation" &&
    !pending.autoAnswer &&
    !block?.apiKey &&
    !block?.vault &&
    !block?.location &&
    !block?.health
  );
}

function openCardNote(pending: PendingPrompt): string | undefined {
  if (belongsToWorkflowStep(pending) && !staysOpenForMessage(pending)) {
    if (pending.uiBlock?.health) return `${WORKFLOW_STEP_CARD_OPEN_NOTE} ${healthCardOpenNote(pending.uiBlock.health)}`;
    return pending.uiBlock?.confirmed ? WORKFLOW_STEP_CONFIRMED_ACTION_OPEN_NOTE : WORKFLOW_STEP_CARD_OPEN_NOTE;
  }
  if (waitsAfterRoutineRun(pending)) {
    if (pending.uiBlock?.confirmed) return ROUTINE_CONFIRMED_ACTION_OPEN_NOTE;
    return asksForDecision(pending) ? ROUTINE_DECISION_OPEN_NOTE : ROUTINE_QUESTION_OPEN_NOTE;
  }
  if (staysOpenForMessage(pending)) return VAULT_FORM_OPEN_NOTE;
  if (pending.uiBlock?.health) return healthCardOpenNote(pending.uiBlock.health);
  if (pending.uiBlock?.confirmed) return CONFIRMED_ACTION_OPEN_NOTE;
  return staysOpenForNextCard(pending) ? CONFIRM_CARD_OPEN_NOTE : undefined;
}

function unansweredNote(pending: PendingPrompt): string | undefined {
  return asksForDecision(pending) || belongsToWorkflowStep(pending) || pending.uiBlock?.health
    ? undefined
    : UNANSWERED_QUESTION_NOTE;
}

function waitsForPrivilegedAnswer(pending: PendingPrompt): boolean {
  return pending.uiBlock !== undefined && uiBlockHasPrivilegedAction(pending.uiBlock.spec);
}

function outlivesTurn(pending: PendingPrompt): boolean {
  return pending.detached !== undefined || pending.subagent === true;
}

function plainBlock(
  block: SurfacedUiBlock,
  auto: UiBlockAutoAnswer | undefined,
  questions: AgentPromptQuestion[],
): boolean {
  return (
    !block.vault &&
    !block.apiKey &&
    !block.location &&
    !block.health &&
    auto === undefined &&
    !questions.some((question) => question.isSecret)
  );
}

function answeredByTeammate(resolution: AgentPromptResolution, teammate: string | undefined): AgentPromptResolution {
  return resolution.status === "answered" && teammate ? { ...resolution, answeredBy: teammate } : resolution;
}

function teammateMayAnswer(pending: PendingPrompt): boolean {
  const asksForText =
    pending.responseKind === "dynamic-tool" ||
    (pending.responseKind === "user-input" &&
      pending.client.userInputNote === true &&
      !isPlanApprovalRequest(pending.params) &&
      getArray(pending.params, "onlyChoices").length === 0);
  return (
    asksForText &&
    !pending.uiBlock &&
    !pending.saving &&
    !pending.detached &&
    !pending.subagent &&
    !pending.questions.some(localQuestionNeedsOpenBot)
  );
}

function providerStopsCall(request: AppServerRequest): boolean {
  return request.detachAfterMs !== undefined || request.answerBeforeMs !== undefined;
}

export function providerLimitMs({ detachAfterMs, answerBeforeMs }: AppServerRequest): number {
  return Math.min(detachAfterMs ?? Number.POSITIVE_INFINITY, answerBeforeMs ?? Number.POSITIVE_INFINITY);
}

function requestAfter(request: AppServerRequest, elapsedMs: number): AppServerRequest {
  return providerStopsCall(request)
    ? { ...request, detachAfterMs: Math.max(0, providerLimitMs(request) - elapsedMs) }
    : request;
}

function withHealthCardLimit(request: AppServerRequest, provider: AgentProvider): AppServerRequest {
  const holdsLongCalls = provider === "opencode" || heldCallLimitMs(provider, null) > SHORT_CALL_LIMIT_MS;
  return providerStopsCall(request) || holdsLongCalls ? request : { ...request, detachAfterMs: HEALTH_CARD_LIMIT_MS };
}

interface HeldHealthRead {
  agentId: string;
  publicThreadId: string;
  request: HealthReadRequest;
  askedAt: number;
  result: DynamicToolResult;
  timer: ReturnType<typeof setTimeout>;
}

function sameHealthMoment(left: string, leftAskedAt: number, right: string): boolean {
  const isNow = (value: string, askedAt: number) => Math.abs(Date.parse(value) - askedAt) <= HEALTH_NOW_TOLERANCE_MS;
  return left === right || (isNow(left, leftAskedAt) && isNow(right, Date.now()));
}

function sameHealthRequest(asked: UiBlockHealthRequest, askedAt: number, request: UiBlockHealthRequest): boolean {
  if (asked.action === "read")
    return (
      request.action === "read" &&
      asked.interval === request.interval &&
      asked.start === request.start &&
      sameHealthMoment(asked.end, askedAt, request.end) &&
      isDeepStrictEqual([...asked.types].sort(), [...request.types].sort())
    );
  return (
    request.action === "write" &&
    asked.entries.length === request.entries.length &&
    asked.entries.every((entry, index) => {
      const other = request.entries[index];
      return (
        other !== undefined &&
        sameHealthMoment(entry.start, askedAt, other.start) &&
        isDeepStrictEqual({ ...entry, start: "" }, { ...other, start: "" })
      );
    })
  );
}

export type AgentPersonWait = "approval" | "answer" | "browser";

export type LateAnswerKind = "answer" | "takeover";

export interface LateAnswerTarget {
  taskId?: string;
  untilNextRun?: true;
  requestTurnId?: string;
  workflowStepId?: string;
}

export type WorkflowStepCard = "open" | "closed";

export interface ConfirmedActionFailure {
  temporary: boolean;
  outcome: string;
  answer: DynamicToolResult;
}

export interface SurfacedUiBlock {
  blockId: string;
  spec: UiBlockSpec;
  note?: string;
  apiKey?: { name: string; vault?: boolean };
  vault?: { kind: UiVaultRequestKind };
  archiveThreads?: UiArchiveThread[];
  confirmed?: {
    sendsEmail?: true;
    actionId: string;
    members?: true;
    run: (responder: PromptResponder | undefined) => Effect.Effect<ConfirmedActionOutput, { readonly cause: unknown }>;
    failure?: (cause: unknown) => ConfirmedActionFailure | null;
    lateNote?: () => string;
    alternative?: {
      actionId: string;
      run: () => Effect.Effect<ConfirmedActionOutput, { readonly cause: unknown }>;
    };
  };
  location?: true;
  health?: UiBlockHealthRequest;
}

export interface TeammateQuestion {
  agentId: string;
  publicThreadId: string;
  turnId: string;
  questions: readonly AgentPromptQuestion[];
}

export interface PromptResponder {
  sender?: ConversationMessageSender;
  privileged: boolean;
  automatic?: boolean;
  teammate?: string;
}

const AUTOMATIC_RESPONDER: PromptResponder = { privileged: true, automatic: true };

export interface ApprovalResponder {
  owner: boolean;
  phone?: FeedbackPhone;
  person?: { id: string; canAdminister: boolean };
}

interface CreditsHoldCall {
  kind: CreditMediaGenerationKind;
  cost: number;
  paidOnlyModel: string | null;
}

export interface CreditsHoldFunds {
  balance: number | null;
  freeCredits: number;
}

export interface CreditsHoldOffer extends CreditsHoldFunds {
  call: CreditsHoldCall;
  own: number | null;
  wallet: CreditsHoldWallet;
}

export interface CreditsHoldWallet {
  agentsAllowed: () => boolean;
  enableAgents: () => Effect.Effect<void, unknown>;
  funds: () => Effect.Effect<CreditsHoldFunds>;
  own: () => Effect.Effect<number | null>;
}

export type CreditAnswerVia = "local" | "remote" | "automatic";

function answerVia(responder: ApprovalResponder | undefined): CreditAnswerVia {
  return responder ? "remote" : "local";
}

function toolAnswer(
  decision: ToolApprovalDecision,
  responder?: ApprovalResponder,
  choice?: MediaApprovalChoice,
): ToolAnswer {
  return {
    decision,
    via: answerVia(responder),
    ...(responder?.phone ? { phone: responder.phone } : {}),
    ...(choice && decision === "accept" ? { choice } : {}),
  };
}

function ownerCardCall(
  approval: AgentApproval,
  request: AppServerRequest,
  subject: string | null,
): Omit<OwnerCardCall, "providerRequestId"> | null {
  if (request.answerBeforeMs === undefined || !isDynamicToolCall(request.params)) return null;
  const { threadId, turnId, tool } = request.params;
  const card = [approval.command, approval.reason];
  const scope = [approval.agentId, threadId, turnId, tool];
  return {
    key: JSON.stringify([...scope, request.params.arguments ?? null, card, subject]),
    scope: JSON.stringify(scope),
    threadId,
    turnId,
  };
}

export interface CreditsHoldAnswer {
  action: "continue" | "skip" | "mute";
  responder?: ApprovalResponder;
  via?: CreditAnswerVia;
  enabled?: boolean;
  own?: boolean;
  stopped?: boolean;
}

interface PendingCreditsHold extends CreditsHoldOffer {
  answer: (answer: CreditsHoldAnswer) => void;
}

function respondsAsAdmin(responder: ApprovalResponder | undefined): boolean {
  if (!responder) return true;
  return responder.person?.canAdminister ?? responder.owner;
}

function respondsAsOwner(responder: ApprovalResponder | undefined): boolean {
  return responder?.owner ?? true;
}

function requestAllowanceKey(approval: AgentApproval, appTool: string | undefined): string | null {
  return appTool && approval.kind === "permissions"
    ? [approval.turnId, approval.agentId, appTool].join("\u0000")
    : null;
}

function unusableFreeCredits(credits: number, calls: readonly CreditsHoldCall[]): CreditsHoldFree | null {
  const models = new Set(calls.map((call) => call.paidOnlyModel));
  if (credits <= 0 || models.has(null)) return null;
  const [model = null] = models;
  return { credits, model: models.size === 1 ? model : null };
}

function creditsSum(values: readonly number[]): number {
  return Math.round(values.reduce((total, value) => total + value, 0) * 1000) / 1000;
}

interface PendingApproval {
  client: AgentClient;
  id: RequestId;
  method: string;
  params: unknown;
  approval: AgentApproval;
  executionThreadId: string;
  hostedSiteMutation?: HostedSiteMutationContext;
  decide?: (decision: ToolApprovalDecision, responder?: ApprovalResponder, choice?: MediaApprovalChoice) => void;
  media?: MediaApprovalOffer;
  creditsHold?: PendingCreditsHold;
  alwaysAsk?: boolean;
  ownerOnly?: boolean;
  needsPhone?: boolean;
  closesOnOwnerMessage?: boolean;
  ownerCall?: OwnerCardCall;
  appTool?: string;
}

interface OwnerCardCall {
  key: string;
  scope: string;
  threadId: string;
  turnId: string;
  providerRequestId: RequestId;
  waiting?: true;
}

export type ToolApprovalDecision = "accept" | "decline" | "cancel" | "message";

interface ToolAnswer {
  decision: ToolApprovalDecision;
  phone?: FeedbackPhone;
  choice?: MediaApprovalChoice;
  via?: CreditAnswerVia;
}

interface HeldOwnerAnswer {
  threadId: string;
  turnId: string;
  answer: ToolAnswer;
}

interface MediaApprovalAnswer {
  readonly decision: ToolApprovalDecision;
  readonly choice?: MediaApprovalChoice;
  readonly via: CreditAnswerVia;
}

const RELOAD_AND_RETRY =
  "with navigate direction=reload, not with evaluate or by opening its address again, and call submit_secret again.";
const KEEP_ONE_TIME_PAGE =
  "If this page came from a one-time link, such as a password reset, an invitation or a verification, do not reload it, because its form can be lost.";
const TYPE_ON_ONE_TIME_PAGE =
  "There, call submit_secret without loginId, with the username and with the password field and its confirmation field as targets, so that the user types the password in a card. Tell the user that they can type a new password, or copy the saved one from the place where it is saved, such as Server settings > Vault.";
const STOP_ON_ONE_TIME_PAGE = "There, stop and report that the user must set the password on that page.";

function agentScriptTabOwner(
  tab: AgentScriptTab,
  agentId: string,
  agentName: (agentId: string) => string | undefined,
): string {
  if (tab.ownerAgentId === null) return "a tab that the user opened";
  if (tab.ownerAgentId === agentId) return "a tab of another chat of this agent";
  const name = agentName(tab.ownerAgentId);
  return name ? `a tab of the agent ${JSON.stringify(name)}` : "a tab of another agent";
}

function agentScriptNote(
  tabs: readonly AgentScriptTab[],
  agentId: string,
  agentName: (agentId: string) => string | undefined,
  oneTimePageStep: string,
): string {
  const oneTimePage = `${KEEP_ONE_TIME_PAGE}${oneTimePageStep && ` ${oneTimePageStep}`}`;
  if (tabs.length === 0)
    return `a script that ran with evaluate can still run in this page or in data that this site keeps in the browser. ${oneTimePage} Else reload this page ${RELOAD_AND_RETRY}`;
  const usable = tabs.flatMap((tab) => (tab.tabId === null ? [] : [tab.tabId]));
  const hidden = [
    ...new Set(tabs.filter((tab) => tab.tabId === null).map((tab) => agentScriptTabOwner(tab, agentId, agentName))),
  ];
  const steps = [
    ...(usable.length === 0
      ? []
      : [
          `Close ${usable.length === 1 ? "tab" : "tabs"} ${usable.join(", ")} with close_tab, or navigate ${usable.length === 1 ? "it" : "them"} to another site.`,
        ]),
    ...(hidden.length === 0
      ? []
      : [
          `Ask the user to close ${hidden.join(", ")} on this site in the Browser panel. list_tabs does not show tabs of other agents or of the user.`,
        ]),
  ];
  return `a script that ran with evaluate can still run in another open tab of this site. ${oneTimePage} Else do these steps. ${steps.join(" ")} Then reload this page ${RELOAD_AND_RETRY}`;
}

const TOOL_APPROVAL_METHOD = "openbot/tool-approval";
const MESSAGING_QUESTION_REFUSED =
  "This conversation is in an external chat, where nobody can answer a question card. Ask the question in your answer: the person replies in the conversation.";
const MESSAGING_REQUEST_CARD_REFUSED =
  'This request came from an external chat (Slack, Discord, Telegram or WhatsApp) through another agent, and nobody can answer a card here. Decide on your own and continue. When only the OpenBot user can unblock you, such as a sign-in, a key or a password, stop and say in your answer exactly what the OpenBot user must do in OpenBot. When you need approval to post, send, pay or do another action that is hard to undo, do not do that action and do not try it another way: keep the prepared work, stop, and in Unblock give your agent name and the exact message that the OpenBot user must send you in your OpenBot chat, for example: Open <your agent name> in OpenBot and send "Post the video draft".';
const MCP_TOOL_CONSENT_UNANSWERABLE = {
  action: "cancel",
  content: null,
  _meta: { codex_approval_cancellation_reason: "non_interactive" },
} as const;

const TAKEOVER_TAB_ID_MISSING = "Give tabId: the id of the tab, from open or list_tabs.";
const TAKEOVER_TAB_OF_OTHER_CHAT =
  "This chat cannot use this tab. Open the page in this chat with open, then call this tool with the new tabId.";
const TAKEOVER_LOGIN_CHECK_LIMIT_MS = 15_000;
const USER_ANSWER_LIMIT_MS = 10 * 60_000;
const AUTO_ANSWER_RETRY_DELAYS_MS: readonly number[] = [15_000, 30_000, 60_000];
const AUTO_ANSWER_RETRY_WINDOW_MS = 2 * 60_000;
const AUTO_ANSWER_TRY_MS = 10_000;
const SAVING_RECHECK_MS = 1_000;
const SHORT_CALL_LIMIT_MS = 60_000;
const HEALTH_CARD_LIMIT_MS = 45_000;
const HELD_HEALTH_READ_MS = 30 * 60_000;
const HEALTH_NOW_TOLERANCE_MS = 60_000;
const RELEASED_TAKEOVER_LIMIT_MS = 60 * 60_000;
const TAKEOVER_RECOVERY_LIMIT_MS = 30_000;
const DETACHED_QUESTION_RESTART_HOLD_MS = 24 * 60 * 60_000;
const CLOSED_QUESTION_CHAT_LIMIT = 200;
const CLOSED_QUESTIONS_PER_CHAT = 5;

function closedQuestionKey(agentId: string, publicThreadId: string): string {
  return `${agentId}\u0000${publicThreadId}`;
}
const TAKEOVER_ALREADY_WAITING = "A takeover of this tab already waits for the user. Wait for it to return.";
const VAULT_UNAVAILABLE = "No Vault is available on this computer. Ask the user.";
const ROUTINE_SAVED_LOGIN_NOT_FILLED =
  "This is a routine run, so nobody can answer a password card. When this text says how to correct the call, correct it and call submit_secret again with the loginId. Else stop the sign-in and say in your report that the user must sign in, and why OpenBot did not fill the saved login. Do not call submit_secret without loginId or request_takeover.";
const SAVED_LOGIN_NOT_KEPT_NEXT =
  "If this text gives the field limit and you made this password yourself for a new account or a password change on this page, make a new password within that limit, save it with save_vault_item kind=login with the same website and username, and call submit_secret with its loginId one more time. Do not change a password that the user already uses. Else, or if the fill fails again, call request_takeover or ask the user.";
function savedLoginNotKeptPage(page: TakeoverPageChange) {
  if (page === "loading")
    return "The page did not go to the user. OpenBot is still loading the page again, and the values on it are gone. Wait a few seconds, then take a fresh snapshot. While the page loads, a snapshot can say that the page is protected; then wait and try again, and do not call request_takeover for that.";
  if (page === "cleared")
    return "The page did not go to the user. OpenBot could not load the page again, so it opened a blank page in this tab, and the values are gone. Open the site again in this tab.";
  return "The page did not go to the user. OpenBot loaded the page again, so the values on it are gone. Take a fresh snapshot.";
}
const NO_LOGIN_FOR_SITE =
  "No saved login is for the site of this page. A login fits only the site of a website saved in it, with its subdomains, and a sign-in page can be on a different site than the service. When the user says that a login for this account is saved in a source in checked, tell them what to check. In a password manager: add the address of this sign-in page as a website of the login, and keep the login where they share logins with OpenBot; the page of each password manager in Marketplace shows where. In the OpenBot Vault, a login has one website: save a second login for the address of this sign-in page in Server settings > Vault, and let this agent use the login under Agents. When the user did not say that a login is saved, continue as for a site with no saved login.";
const CONNECT_PASSWORD_MANAGER =
  "When the user keeps this login in 1Password, Bitwarden or Proton Pass, call openbot.suggest_marketplace_app with app onepassword, bitwarden or protonpass, so that the user gets a button to connect it or to fix its connection. Do not read the password with a password manager command or put it in a script.";
const ONLY_CHECKED_SOURCES =
  "OpenBot read only the sources in checked. When 1Password, Bitwarden or Proton Pass is not in checked, it is not connected now, and OpenBot did not see the logins in it.";
const LOGIN_IN_UNCHECKED_MANAGER =
  "When the user says that a login is saved in one that is not in checked, tell them that it is not connected, and call openbot.suggest_marketplace_app with app onepassword, bitwarden or protonpass, so that the user gets a button to connect it. When the user says that a login is saved or shared, but not where, do not ask them to add or type it: do not call request_vault_item or submit_secret. Tell them which sources OpenBot read. When a password manager is in checked, tell them what to check in it; when none is, ask which password manager has the login. Never offer to take a password in the chat. Then end your turn and wait for the answer. When they then want to add the login to OpenBot, call request_vault_item kind=login, not a menu path; to type the password now, call submit_secret without loginId. When the user did not mention a saved login, do not mention password managers. Do not say that the user connected one before. Do not read the password with a password manager command or put it in a script.";
const ROUTINE_NO_LOGIN_FOR_SITE =
  "This is a routine run, so nobody can answer a question or type a password. Stop the sign-in and say in your report that no saved login is for the site of this page, which sources OpenBot read, and that the user must sign in. Say also what lets OpenBot sign in the next time: a login in a source in checked needs the address of this sign-in page as its website, and a password manager that is not in checked must be connected in Marketplace. Do not call submit_secret without loginId or request_takeover. Do not read the password with a password manager command or put it in a script.";
const SKIPPED_LOGIN_REASONS: Record<SkippedVaultLogin["reason"], string> = {
  reprompt: "Master password re-prompt is on for this login in Bitwarden.",
  matchRule: "The Match detection of its website in Bitwarden is Starts with, Exact or Regular expression.",
  httpWebsite: "Its website in Bitwarden starts with http://.",
  onePasswordHttp: "Its website in 1Password starts with http://, and this page is on another address of that site.",
  onePasswordExactHost:
    "Its website in 1Password is set to Only fill on this exact host, and this page is on another host.",
  onePasswordNeverFill: "Its website in 1Password is set to Never fill on this website.",
  onePasswordAddress: "Its website field in 1Password is not one full web address.",
  onePasswordItemType: "The 1Password item is not of the type Login.",
};
const BITWARDEN_SKIPPED_LOGINS_FIX =
  "If they want OpenBot to fill it later, they can change that setting of the login in Bitwarden: Match detection Default or Base domain, or https:// in place of http://. Re-prompt is their choice: do not ask them to turn it off.";
function onePasswordSkippedLoginsFix(reasons: ReadonlyArray<SkippedVaultLogin["reason"]>) {
  const has = (...wanted: SkippedVaultLogin["reason"][]) => reasons.some((reason) => wanted.includes(reason));
  const corrections = [
    has("onePasswordHttp", "onePasswordAddress", "onePasswordExactHost")
      ? "add the https:// address of this sign-in page as its website"
      : "",
    has("onePasswordItemType") ? "save it as an item of the type Login" : "",
  ].filter(Boolean);
  return [
    corrections.length > 0
      ? `If they want OpenBot to fill it later, they can correct the login in 1Password: ${corrections.join(", or ")}.`
      : "",
    has("onePasswordNeverFill", "onePasswordExactHost")
      ? "The autofill setting of a website is their choice: say what it is, and do not ask them to change it."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}
function skippedLoginsNext(reasons: ReadonlyArray<SkippedVaultLogin["reason"]>, routineRun: boolean) {
  const fromOnePassword = reasons.some((reason) => reason.startsWith("onePassword"));
  const fromBitwarden = reasons.some((reason) => !reason.startsWith("onePassword"));
  const managers = [fromBitwarden ? "Bitwarden" : "", fromOnePassword ? "1Password" : ""].filter(Boolean).join(" and ");
  const what = `OpenBot did not use the ${managers} logins in skipped, for the reason given with each.`;
  if (routineRun)
    return `This is a routine run, so nobody can type a password. ${what} Stop the sign-in and say in your report which login OpenBot did not use and why, and that the user must sign in. Do not call submit_secret without loginId or request_takeover.`;
  const fixes = [
    fromBitwarden ? BITWARDEN_SKIPPED_LOGINS_FIX : "",
    fromOnePassword ? onePasswordSkippedLoginsFix(reasons) : "",
  ].filter(Boolean);
  return `${what} Tell the user the login and its reason, and that they can type the password now: use submit_secret without loginId. ${fixes.join(" ")}`;
}
function notRefreshedNext(sources: readonly string[], routineRun: boolean) {
  const names = sources.join(", ");
  const what = `OpenBot could not read ${names} again now and used an older list, so a login that the user shared or changed a short time ago can be missing.`;
  if (routineRun)
    return `This is a routine run, so nobody can type a password. ${what} Stop the sign-in and say this in your report, and that the user must sign in or run the routine again later. The page of ${names} in Marketplace can show the reason. Do not call submit_secret without loginId or request_takeover. Do not read the password with a password manager command or put it in a script.`;
  return `${what} Tell the user this first, and that the page of ${names} in Marketplace can show the reason. Do not say that the login does not exist, and do not ask them to check its website or vault: it can be correct. They can ask you to try again later, or type the password now: use submit_secret without loginId. A password manager that is not in checked or unreadable is not connected. Never offer to take a password in the chat. Do not read the password with a password manager command or put it in a script.`;
}
const VAULT_LOGIN_ADD_FIELDS =
  "A new login needs website and password. When you do not have the password, call request_vault_item kind=login.";
const VAULT_PASSWORD_EXTERNAL_REFUSED =
  "You cannot save a password in an external chat. Ask the user to add it in Server settings > Vault.";
const VAULT_PASSWORD_PERSON_ONLY =
  "Only a person's message, in your OpenBot chat or a thread they opened, can save a password or a two-step key. Ask the user to add it in Server settings > Vault.";
const decodePasswordArgument = Schema.decodeUnknownOption(Schema.Struct({ password: Schema.String }));

function vaultListAnswer(items: ReturnType<VaultItems["listForAgent"]>, hidden: number) {
  const empty = items.logins.length + items.cards.length + items.contacts.length === 0;
  if (!empty || hidden === 0) return { available: true, ...items };
  const count = hidden === 1 ? "1 item that is" : `${hidden} items that are`;
  return {
    available: true,
    ...items,
    next: `The Vault is connected and has ${count} not shared with this agent. Do not say that the Vault is empty or disconnected. Tell the user that an owner or admin can let this agent use an item: open Server settings > Vault, open the item, and select this agent under Agents.`,
  };
}

const VAULT_TWO_STEP_KEY_INVALID =
  "twoStepKey is not an authenticator setup key. Give the base32 key (at least 16 characters) or the otpauth://totp/ link that the site shows with its QR code.";
const decodeTwoStepKeyArgument = Schema.decodeUnknownOption(Schema.Struct({ twoStepKey: Schema.String }));
const VAULT_CARD_ADD_REFUSED =
  "You cannot add a card: its number comes only from the user. Call request_vault_item kind=card. In a Slack, Discord or Telegram chat, ask the user to add it in Server settings > Vault.";
const VAULT_FIELDS: Record<BrowserToolArguments<"save_vault_item">["kind"], readonly string[]> = {
  contact: ["label", "fullName", "address", "address2", "city", "region", "postalCode", "country", "phone", "email"],
  login: ["website", "username", "password", "twoStepKey"],
  card: ["label", "nameOnCard", "expMonth", "expYear", "billingContactId"],
};

const LINK_UNAVAILABLE =
  "Link is not connected. Ask the user to connect Link in Server settings > Vault > Cards, or use a saved card.";

const NEAR_UNAVAILABLE =
  "The NEAR Intents wallet is not ready. Ask the user to set it up or unfreeze it in Server settings > Vault > Crypto.";

function cardName({ label, last4 }: { label: string; last4: string }): string {
  return label || `•••• ${last4}`;
}

function usdText(cents: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);
}

function httpsHost(address: string): string | null {
  try {
    const url = new URL(address);
    return url.protocol === "https:" ? url.hostname.toLowerCase() : null;
  } catch {
    return null;
  }
}

function sameSite(address: string, merchant: string): boolean {
  const host = httpsHost(address);
  if (!host) return false;
  const domain = getDomain(host, { allowPrivateDomains: true });
  return domain !== null && domain === getDomain(merchant, { allowPrivateDomains: true });
}

type VaultAgentSave = VaultAgentChange | { kind: "newLogin"; login: VaultTypedLogin; twoStepKey?: string | undefined };

function vaultChange(args: BrowserToolArguments<"save_vault_item">): VaultAgentSave | string {
  const allowed = VAULT_FIELDS[args.kind];
  const misplaced = Object.entries(args).find(
    ([key, value]) => value !== undefined && key !== "kind" && key !== "id" && !allowed.includes(key),
  );
  if (misplaced) return `${misplaced[0]} is not a field of a ${args.kind}. Its fields are: ${allowed.join(", ")}.`;
  if (args.kind === "login") {
    if (args.twoStepKey && normalizeTwoStepKey(args.twoStepKey) === null) return VAULT_TWO_STEP_KEY_INVALID;
    if (args.id) {
      if (args.website !== undefined)
        return "A saved login keeps its website. Omit website, or omit id to add a login.";
      return {
        kind: "login",
        id: args.id,
        username: args.username,
        password: args.password,
        twoStepKey: args.twoStepKey,
      };
    }
    if (!args.website?.trim() || !args.password?.trim()) return VAULT_LOGIN_ADD_FIELDS;
    const url = websiteUrl(args.website);
    if (!url || !isWebProtocol(url) || !url.hostname) return VAULT_WEBSITE_INVALID;
    return {
      kind: "newLogin",
      login: { origin: url.origin, username: args.username ?? "", password: args.password },
      twoStepKey: args.twoStepKey || undefined,
    };
  }
  if (args.kind === "card")
    return args.id
      ? {
          kind: "card",
          id: args.id,
          label: args.label,
          nameOnCard: args.nameOnCard,
          expMonth: args.expMonth,
          expYear: args.expYear,
          billingContactId: args.billingContactId,
        }
      : VAULT_CARD_ADD_REFUSED;
  const fields = {
    label: args.label,
    fullName: args.fullName,
    address: args.address,
    address2: args.address2,
    city: args.city,
    region: args.region,
    postalCode: args.postalCode,
    country: args.country,
    phone: args.phone,
    email: args.email,
  };
  if (!args.id && !Object.values(fields).some((value) => value?.trim())) return "Give at least one contact field.";
  return { kind: "contact", id: args.id, fields };
}

function vaultFailure(action: "save" | "delete", failure: PasswordVaultError): DynamicToolResult {
  logger.warn(`Unable to ${action} a Vault item for an agent`, { error: toLogValue(failure.cause) });
  const { cause } = failure;
  return browserTakeoverError(
    cause instanceof Error && !("code" in cause) ? cause.message : `The Vault item could not be ${action}d.`,
  );
}

function forkReported<A, E>(operation: Effect.Effect<A, E>, report: (error: unknown) => Effect.Effect<void>): void {
  Effect.runFork(operation.pipe(Effect.catch(report), Effect.catchDefect(report)));
}

function vaultArgumentsError(failure: AttentionOperationFailed): DynamicToolResult {
  return browserTakeoverError(redactText(String(failure.cause)));
}

function enteredExpiry(text: string): { expMonth: number; expYear: number } {
  const match = /^(\d{1,2})\s*\/\s*(\d{2}|\d{4})$/u.exec(text.trim());
  if (!match?.[1] || !match[2]) return { expMonth: Number.NaN, expYear: Number.NaN };
  const year = Number(match[2]);
  return { expMonth: Number(match[1]), expYear: year < 100 ? 2000 + year : year };
}

function enteredVaultItem(
  kind: UiVaultRequestKind,
  values: Readonly<Record<string, UiBlockValue>>,
): VaultEnteredItem | null {
  const text = (id: string) => {
    const value = values[id];
    return typeof value === "string" ? value.trim() : "";
  };
  switch (kind) {
    case "login":
      if (!text("website") && !values.password) return null;
      return {
        kind,
        id: null,
        website: text("website"),
        username: text("username"),
        notes: "",
        password: typeof values.password === "string" ? values.password : "",
      };
    case "card":
      if (!text("number")) return null;
      return {
        kind,
        id: null,
        label: text("label"),
        nameOnCard: text("nameOnCard"),
        ...enteredExpiry(text("expiry")),
        billingContactId: null,
        number: text("number"),
        securityCode: text("securityCode") || null,
      };
    case "contact": {
      const fields = {
        label: text("label"),
        fullName: text("fullName"),
        address: text("address"),
        address2: text("address2"),
        city: text("city"),
        region: text("region"),
        postalCode: text("postalCode"),
        country: text("country"),
        phone: text("phone"),
        email: text("email"),
      };
      if (!Object.values(fields).some(Boolean)) return null;
      return { kind, id: null, ...fields };
    }
  }
}

const TYPED_PASSWORD_NOT_SAVED =
  "The password was not saved in the Vault: the page field did not keep it. Tell the user in one short sentence that the password was not saved.";
const TYPED_PASSWORD_UNCONFIRMED =
  "OpenBot could not confirm that the site took this password. If the user used a different password on the page, tell the user to correct this login in Server settings > Vault.";

interface PendingBrowserTakeover {
  client: AgentClient;
  providerRequestId: RequestId;
  secret?: PreparedBrowserSecret | undefined;
  submitting?: boolean;
  vaultLoginId?: string;
  vaultSkipped?: string;
  loginUnknown?: true;
  vaultWaitNote?: string;
  savedLoginFits?: true;
  personCompleted?: true;
  memberCompleted?: true;
  personCancelled?: true;
  typedPasswordNote?: string;
  secureInputFailed?: string;
  savedLoginStopped?: true;
  secureInputWaitNote?: string;
  answerLate?: () => void;
  userEnded?: UserEndedStep;
  savedLoginNotKept?: string;
  pageReloaded?: true;
  clearedCode?: ClearedSecretCode;
  recovering?: true;
  stopped?: true;
  pageAlert?: string;
  params: DynamicToolCallParams;
  request: BrowserTakeoverRequest;
  resolve: (result: DynamicToolResult) => void;
  releaseAt: number;
  detached?: true;
  released?: LateAnswerTarget;
  shown?: true;
  keptAfterMessage?: true;
  releasedExpiry?: ReturnType<typeof setTimeout>;
  subagent?: true;
}

function waitsForNextRun(pending: PendingBrowserTakeover): boolean {
  return pending.released?.untilNextRun === true;
}

function replaceableRoutineTakeover(pending: PendingBrowserTakeover, askingThreadId: string): boolean {
  return waitsForNextRun(pending) && !pending.submitting && pending.request.threadId !== askingThreadId;
}

function takeWaitNotes(pending: PendingBrowserTakeover): TakeoverWaitNotes {
  const { vaultWaitNote: vaultSkipped, secureInputWaitNote: secureInput } = pending;
  delete pending.vaultWaitNote;
  delete pending.secureInputWaitNote;
  return { ...(vaultSkipped ? { vaultSkipped } : {}), ...(secureInput ? { secureInput } : {}) };
}

function heldTakeoverKey(tabId: string, threadId: string): string {
  return JSON.stringify([tabId, threadId]);
}

const DENIAL_NOTE_TIMEOUT = "3 seconds";

function declinedThreadKey(agentId: string, threadId: string): string {
  return JSON.stringify([agentId, threadId]);
}

interface HeldTakeoverResult {
  pending: PendingBrowserTakeover;
  tabId: string;
  threadId: string;
  turnId: string;
  result: DynamicToolResult;
}

function takeoverCall() {
  const completion = Deferred.makeUnsafe<DynamicToolResult>();
  const resolve = (result: DynamicToolResult) => {
    Deferred.doneUnsafe(completion, Effect.succeed(result));
  };
  return { completion, resolve };
}

export interface HostedSiteApprovals {
  prepareApproval(
    client: AgentClient,
    request: AppServerRequest,
    params: DynamicToolCallParams,
    tool: HostedSiteMutationTool,
  ): Effect.Effect<{ approval: AgentApproval; mutation: HostedSiteMutationContext } | null, HostedSiteOperationFailed>;
  resolveApproval(
    mutation: HostedSiteMutationContext,
    target: HostedSiteApprovalTarget,
    decision: "accept" | "decline",
  ): Effect.Effect<void, HostedSiteOperationFailed>;
}

export interface RoutineAttention {
  markNeedsAttention(turnId: string | null): void;
  markRunningForTurn(turnId: string | null): void;
  runsTurn(turnId: string): boolean;
  workflowStepOfTurn?(turnId: string): string | null;
  workflowStepRuns?(stepId: string): boolean;
}

export interface AttentionBrowserHost {
  prepareSecret?(params: DynamicToolCallParams): Effect.Effect<PreparedBrowserSecret, BrowserOperationError>;
  listTabs(): BrowserTab[];
  toolCanUseTab(params: DynamicToolCallParams, tabId: string, access?: "use"): boolean;
  beginTakeover(tabId: string): Effect.Effect<boolean, BrowserOperationError>;
  endTakeover(tabId: string, completed?: boolean): void;
  untriedCheckHost?(tabId: string): string | undefined;
  takeoverSignInArrived?(tabId: string): boolean;
  takeoverMoved?(tabId: string): boolean;
  takeoverInputAt?(tabId: string): number | undefined;
  takeoverRecovery?(tabId: string): Effect.Effect<boolean> | undefined;
}

export interface SecurityCheckApprovals {
  needed(agentId: string, hostname: string): boolean;
  approve(agentId: string, hostname: string): void;
}

export interface AttentionRegistryOptions {
  conversation: Pick<ConversationRuntime, "agentForThread" | "emitConversation" | "ensureSnapshot" | "publicThreadId">;
  browser: AttentionBrowserHost;
  hostedSites: HostedSiteApprovals;
  routines: RoutineAttention;
  approvalAutomation?: ApprovalAutomationPolicy | undefined;
  workspaceSandboxed?(agentId: string): boolean;
  confinedWritesAllowed?(agentId: string, threadId: string | null, paths: readonly string[]): boolean;
  confinedReadsAllowed?(agentId: string, threadId: string | null, paths: readonly string[]): boolean;
  beforeFileChangeAccepted?(
    client: AgentClient,
    threadId: string | null,
    agentId: string,
    paths: readonly string[],
  ): Effect.Effect<void>;
  messagingThread?(threadId: string): boolean;
  messagingRequestTurn?(agentId: string, turnId: string): boolean;
  channelRoutineTurn?(turnId: string): boolean;
  approvalChatThread?(agentId: string, threadId: string): string;
  emit(event: AgentEvent): void;
  emitError(code: string, error: unknown, agentId?: string): void;
  emitRuntimeSnapshot(): void;
  passwordVault?: PasswordVault | null | undefined;
  vaultItems?: VaultItems | null | undefined;
  linkWallet?: LinkWallet | null | undefined;
  nearWallet?: NearWallet | null | undefined;
  securityChecks?: SecurityCheckApprovals | undefined;
  agentName?(agentId: string): string | undefined;
  mcpAsker?(agentId: string): McpAsker | undefined;
  taskTitle?(agentId: string, publicThreadId: string): string | undefined;
  noteVaultChange?(agentId: string, threadId: string, turnId: string, text: string): void;
  personAnsweredPrompt?(requestId: RequestId, answers: Readonly<Record<string, readonly string[]>>): void;
  promptDetached?(requestId: RequestId): void;
  asksTeammate?(requestId: RequestId): boolean;
  apiKeys?: AgentApiKeys | null | undefined;
  codexSubagentParent?: CodexSubagentLookup;
  lateAnswerTarget?(agentId: string, publicThreadId: string): LateAnswerTarget | null;
  routineAnswerTarget?(agentId: string, publicThreadId: string, turnId: string): LateAnswerTarget | null;
  userStoppedTurn?(agentId: string, publicThreadId: string, turnId: string): boolean;
  sendLateAnswer?(
    agentId: string,
    target: LateAnswerTarget,
    text: string,
    sender: ConversationMessageSender | undefined,
    kind?: LateAnswerKind,
  ): void;
  takeoverAnswerDelivery?(deliveryId: string): boolean;
  userAnswerLimitMs?: number;
  autoAnswerRetryDelaysMs?: readonly number[];
  releasedTakeoverLimitMs?: number;
  takeoverRecoveryLimitMs?: number;
}

export type CodexSubagentLookup = (
  childThreadId: string,
  childTurnId: string,
  client: PromptClient,
) => CodexSubagentParent | undefined;

export interface CodexSubagentParent {
  agentId: string;
  threadId: string;
  turnId: string;
}

export type RuntimeAttention = Pick<
  AgentRuntimeSnapshot,
  "attentionComplete" | "pendingPrompts" | "pendingApprovals" | "pendingBrowserTakeovers"
>;

export type LocalAttentionResponse =
  | { kind: "prompt"; requestId: string; answers: Record<string, string[]> }
  | { kind: "approval"; requestId: string; decision: "accept" | "decline" };

export class AttentionRegistry {
  readonly #localHandles = new WeakMap<PendingPrompt | PendingApproval | PendingBrowserTakeover, string>();
  readonly #conversation: AttentionRegistryOptions["conversation"];
  readonly #browser: AttentionBrowserHost;
  readonly #hostedSites: HostedSiteApprovals;
  readonly #routines: RoutineAttention;
  readonly #approvalAutomation: ApprovalAutomationPolicy;
  readonly #workspaceSandboxed: (agentId: string) => boolean;
  readonly #confinedWritesAllowed: (agentId: string, threadId: string | null, paths: readonly string[]) => boolean;
  readonly #confinedReadsAllowed: (agentId: string, threadId: string | null, paths: readonly string[]) => boolean;
  readonly #beforeFileChangeAccepted: NonNullable<AttentionRegistryOptions["beforeFileChangeAccepted"]>;
  readonly #messagingThread: (threadId: string) => boolean;
  readonly #messagingRequestTurn: (agentId: string, turnId: string) => boolean;
  readonly #channelRoutineTurn: (turnId: string) => boolean;
  readonly #approvalChatThread: (agentId: string, threadId: string) => string;
  readonly #emit: (event: AgentEvent) => void;
  readonly #emitError: (code: string, error: unknown, agentId?: string) => void;
  readonly #emitRuntimeSnapshot: () => void;
  readonly #passwordVault: PasswordVault | null;
  readonly #vaultItems: VaultItems | null;
  readonly #linkWallet: LinkWallet | null;
  readonly #nearWallet: NearWallet | null;
  readonly #securityChecks: SecurityCheckApprovals | null;
  readonly #agentName: (agentId: string) => string | undefined;
  readonly #mcpAsker: (agentId: string) => McpAsker | undefined;
  readonly #taskTitle: (agentId: string, publicThreadId: string) => string | undefined;
  readonly #noteVaultChange: (agentId: string, threadId: string, turnId: string, text: string) => void;
  readonly #personAnsweredPrompt: AttentionRegistryOptions["personAnsweredPrompt"];
  readonly #promptDetached: AttentionRegistryOptions["promptDetached"];
  readonly #asksTeammate: AttentionRegistryOptions["asksTeammate"];
  readonly #apiKeys: AgentApiKeys | null;
  readonly #codexSubagentParent: CodexSubagentLookup;
  readonly #lateAnswerTarget: (agentId: string, publicThreadId: string) => LateAnswerTarget | null;
  readonly #routineAnswerTarget: NonNullable<AttentionRegistryOptions["routineAnswerTarget"]>;
  readonly #userStoppedTurn: NonNullable<AttentionRegistryOptions["userStoppedTurn"]>;
  readonly #sendLateAnswer: NonNullable<AttentionRegistryOptions["sendLateAnswer"]>;
  readonly #takeoverAnswerDelivery: (deliveryId: string) => boolean;
  readonly #userAnswerLimitMs: number;
  readonly #autoAnswerRetryDelaysMs: readonly number[];
  readonly #releasedTakeoverLimitMs: number;
  readonly #takeoverRecoveryLimitMs: number;
  readonly #prompts = new Map<RequestId, PendingPrompt>();
  readonly #closedQuestions = new Map<string, string[]>();
  readonly #stepAnswersOnTheWay = new Set<string>();
  readonly #stepsWithUnansweredCard = new Set<string>();
  readonly #routineQuestionsSince = new Map<string, number>();
  readonly #approvals = new Map<RequestId, PendingApproval>();
  readonly #requestAllowances = new Set<string>();
  readonly #continuedAppSignIns = new Set<string>();
  readonly #expiredAppSignIns = new Set<string>();
  readonly #fileChangeTargets = new WeakMap<AgentClient, FileChangeTargets>();
  readonly #userDeclinedThreads = new Set<string>();
  readonly #takeovers = new Map<RequestId, PendingBrowserTakeover>();
  readonly #askedAt = new WeakMap<object, number>();
  readonly #heldTakeoverResults = new Map<string, HeldTakeoverResult>();
  readonly #recoveringTakeovers = new Map<
    string,
    { turnId: string; pending: PendingBrowserTakeover; done: Deferred.Deferred<void> }
  >();
  readonly #heldOwnerAnswers = new Map<string, HeldOwnerAnswer>();
  readonly #heldHealthReads = new Map<string, HeldHealthRead>();
  readonly #handedOverCalls = new Set<RequestId>();
  readonly #loginChecks = new Map<string, { threadId: string; turnId: string; origin: string; pending?: boolean }>();
  readonly #filledLogins = new Map<string, { agentId: string; origin: string }>();
  readonly #scriptSkippedLogins = new Map<string, string>();
  readonly #declinedChecks = new Map<string, { turnId: string; hostname: string }>();

  constructor(options: AttentionRegistryOptions) {
    this.#conversation = options.conversation;
    this.#browser = options.browser;
    this.#hostedSites = options.hostedSites;
    this.#routines = options.routines;
    this.#approvalAutomation = options.approvalAutomation ?? NO_APPROVAL_AUTOMATION;
    this.#workspaceSandboxed = options.workspaceSandboxed ?? (() => false);
    this.#confinedWritesAllowed = options.confinedWritesAllowed ?? (() => false);
    this.#confinedReadsAllowed = options.confinedReadsAllowed ?? (() => false);
    this.#beforeFileChangeAccepted = options.beforeFileChangeAccepted ?? (() => Effect.void);
    this.#messagingThread = options.messagingThread ?? (() => false);
    this.#messagingRequestTurn = options.messagingRequestTurn ?? (() => false);
    this.#channelRoutineTurn = options.channelRoutineTurn ?? (() => false);
    this.#approvalChatThread = options.approvalChatThread ?? ((_agentId, threadId) => threadId);
    this.#emit = options.emit;
    this.#emitError = options.emitError;
    this.#emitRuntimeSnapshot = options.emitRuntimeSnapshot;
    this.#passwordVault = options.passwordVault ?? null;
    this.#vaultItems = options.vaultItems ?? null;
    this.#linkWallet = options.linkWallet ?? null;
    this.#nearWallet = options.nearWallet ?? null;
    this.#securityChecks = options.securityChecks ?? null;
    this.#agentName = options.agentName ?? (() => undefined);
    this.#mcpAsker = options.mcpAsker ?? (() => undefined);
    this.#taskTitle = options.taskTitle ?? (() => undefined);
    this.#noteVaultChange = options.noteVaultChange ?? (() => undefined);
    this.#personAnsweredPrompt = options.personAnsweredPrompt;
    this.#promptDetached = options.promptDetached;
    this.#asksTeammate = options.asksTeammate;
    this.#apiKeys = options.apiKeys ?? null;
    this.#lateAnswerTarget = options.lateAnswerTarget ?? (() => null);
    this.#routineAnswerTarget = options.routineAnswerTarget ?? (() => null);
    this.#userStoppedTurn = options.userStoppedTurn ?? (() => false);
    this.#sendLateAnswer = options.sendLateAnswer ?? (() => undefined);
    this.#takeoverAnswerDelivery = options.takeoverAnswerDelivery ?? (() => false);
    this.#userAnswerLimitMs = options.userAnswerLimitMs ?? USER_ANSWER_LIMIT_MS;
    this.#autoAnswerRetryDelaysMs = options.autoAnswerRetryDelaysMs ?? AUTO_ANSWER_RETRY_DELAYS_MS;
    this.#releasedTakeoverLimitMs = options.releasedTakeoverLimitMs ?? RELEASED_TAKEOVER_LIMIT_MS;
    this.#takeoverRecoveryLimitMs = options.takeoverRecoveryLimitMs ?? TAKEOVER_RECOVERY_LIMIT_MS;
    this.#codexSubagentParent = options.codexSubagentParent ?? (() => undefined);
  }

  #vaultAgent(agentId: string): VaultAgent {
    return { id: agentId, name: this.#agentName(agentId) };
  }

  agentIdForRequest(requestId: RequestId): string | undefined {
    return (
      this.#prompts.get(requestId)?.agentId ??
      this.#approvals.get(requestId)?.approval.agentId ??
      this.#takeovers.get(requestId)?.request.agentId
    );
  }

  pendingApproval(requestId: RequestId): AgentApproval | undefined {
    const pending = this.#approvals.get(requestId);
    return pending ? structuredClone(pending.approval) : undefined;
  }

  pendingMediaApproval(agentId: string, requestId: RequestId): MediaApprovalOffer | undefined {
    const pending = this.#approvals.get(requestId);
    if (!pending?.media || pending.approval.agentId !== agentId) return undefined;
    return structuredClone(pending.media);
  }

  pendingCreditsHold(
    agentId: string,
    requestId: RequestId,
    canEnable: boolean,
    owner: boolean,
  ): CreditsHold | undefined {
    const pending = this.#approvals.get(requestId);
    if (!pending?.creditsHold || pending.approval.agentId !== agentId) return undefined;
    return this.#creditsHoldSummary(pending, pending.creditsHold, canEnable, owner);
  }

  #creditsHoldGroup(pending: PendingApproval): PendingApproval[] {
    const { agentId, threadId, turnId } = pending.approval;
    return [...this.#approvals.values()].filter(
      (other) =>
        other.creditsHold !== undefined &&
        other.approval.agentId === agentId &&
        other.approval.threadId === threadId &&
        other.approval.turnId === turnId,
    );
  }

  #creditsHoldSummary(
    pending: PendingApproval,
    hold: PendingCreditsHold,
    canEnable: boolean,
    owner: boolean,
  ): CreditsHold {
    const calls = this.#creditsHoldGroup(pending).flatMap((other) =>
      other.creditsHold ? [other.creditsHold.call] : [],
    );
    const reason = hold.wallet.agentsAllowed() ? "balance" : "agentsOff";
    const cost = creditsSum(calls.map((call) => call.cost));
    const own = owner && reason === "balance" && hold.own !== null && hold.own >= cost ? hold.own : null;
    const free = reason === "balance" ? unusableFreeCredits(hold.freeCredits, calls) : null;
    return {
      reason,
      images: calls.filter((call) => call.kind === "image").length,
      videos: calls.filter((call) => call.kind === "video").length,
      cost,
      balance: hold.balance,
      canEnable,
      ...(own === null ? {} : { own }),
      ...(free === null ? {} : { free }),
    };
  }

  #resolveCreditsHolds(group: readonly PendingApproval[], answer: CreditsHoldAnswer): void {
    for (const pending of group) {
      if (this.#approvals.get(pending.id) !== pending) continue;
      this.#approvals.delete(pending.id);
      this.#routines.markRunningForTurn(pending.approval.turnId);
      this.#emitInputResolved("approval", pending.id, pending.approval.agentId);
      pending.creditsHold?.answer(answer);
    }
    this.#emitRuntimeSnapshot();
  }

  readonly respondToCreditsHold = Effect.fn("AttentionRegistry.respondToCreditsHold")(function* (
    this: AttentionRegistry,
    input: RespondToCreditsHoldInput,
    responder?: ApprovalResponder,
    automatic = false,
  ) {
    const { pending, hold } = yield* attentionStep(() => {
      const value = this.#approvals.get(input.requestId);
      if (!value?.creditsHold || value.approval.agentId !== input.agentId)
        throw new InactiveAttentionRequest(sourceText("error.backend.approvalInactive"));
      if (input.action === "enable" && !respondsAsAdmin(responder))
        throw new ForbiddenAttentionAnswer(sourceText("error.backend.creditsHoldAdminOnly"));
      if (input.action === "own" && !respondsAsOwner(responder))
        throw new ForbiddenAttentionAnswer(sourceText("error.backend.approvalOwnerOnly"));
      return { pending: value, hold: value.creditsHold };
    });
    const canEnable = respondsAsAdmin(responder);
    const owner = respondsAsOwner(responder);
    const via = automatic ? "automatic" : answerVia(responder);
    if (input.action === "skip" || input.action === "mute") {
      this.#resolveCreditsHolds(this.#creditsHoldGroup(pending), {
        action: input.action,
        via,
        ...(responder ? { responder } : {}),
      });
      return null;
    }
    if (input.action === "enable" && !hold.wallet.agentsAllowed())
      yield* hold.wallet.enableAgents().pipe(Effect.mapError((cause) => new AttentionOperationFailed({ cause })));
    if (!hold.wallet.agentsAllowed()) return this.#creditsHoldSummary(pending, hold, canEnable, owner);
    const group = this.#creditsHoldGroup(pending);
    const cost = creditsSum(group.flatMap((other) => (other.creditsHold ? [other.creditsHold.call.cost] : [])));
    const paying = input.action === "own" ? "own" : "balance";
    const funds = paying === "balance" ? yield* hold.wallet.funds() : null;
    const balance = funds ? funds.balance : yield* hold.wallet.own();
    if ((paying === "own" && balance === null) || (balance !== null && balance < cost)) {
      for (const { creditsHold } of group) {
        if (!creditsHold) continue;
        creditsHold[paying] = balance;
        if (funds) creditsHold.freeCredits = funds.freeCredits;
      }
      return this.#creditsHoldSummary(pending, hold, canEnable, owner);
    }
    this.#resolveCreditsHolds(group, {
      action: "continue",
      via,
      ...(input.action === "enable" ? { enabled: true } : {}),
      ...(paying === "own" ? { own: true } : {}),
      ...(responder ? { responder } : {}),
    });
    return null;
  }, Effect.uninterruptible).bind(this);

  recheckCreditsHolds(): void {
    const seen = new Set<string>();
    for (const pending of [...this.#approvals.values()]) {
      if (!pending.creditsHold) continue;
      const key = `${pending.approval.agentId}\u0000${pending.approval.threadId}\u0000${pending.approval.turnId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const report = (error: unknown) =>
        Effect.sync(() => {
          if (this.#approvals.get(pending.id) === pending)
            this.#emitError("credits_hold_recheck_failed", error, pending.approval.agentId);
        });
      forkReported(
        this.respondToCreditsHold(
          {
            agentId: pending.approval.agentId,
            requestId: pending.id,
            action: "continue",
          },
          undefined,
          true,
        ),
        report,
      );
    }
  }

  hasAttentionFor(agentId: string, laneTaskId: string | null = null): boolean {
    return (
      [...this.#prompts.values()].some(
        (pending) =>
          pending.agentId === agentId &&
          !pending.keptAfterMessage &&
          (!waitsAfterRoutineRun(pending) || pending.detached?.taskId === laneTaskId),
      ) ||
      [...this.#approvals.values()].some((pending) => pending.approval.agentId === agentId) ||
      [...this.#takeovers.values()].some(
        (pending) =>
          pending.request.agentId === agentId && (!waitsForNextRun(pending) || pending.released?.taskId === laneTaskId),
      )
    );
  }

  waitsFor(agentId: string): AgentPersonWait[] {
    const kinds: AgentPersonWait[] = [];
    if ([...this.#approvals.values()].some((pending) => pending.approval.agentId === agentId)) kinds.push("approval");
    if ([...this.#prompts.values()].some((pending) => pending.agentId === agentId && pending.detached === undefined))
      kinds.push("answer");
    if (
      [...this.#takeovers.values()].some((pending) => pending.request.agentId === agentId && !waitsForNextRun(pending))
    )
      kinds.push("browser");
    return kinds;
  }

  waitingApprovalsInThread(agentId: string, publicThreadId: string): RequestId[] {
    return [...this.#approvals.values()]
      .filter(({ approval }) => approval.agentId === agentId && approval.threadId === publicThreadId)
      .map(({ id }) => id);
  }

  waitsForPersonInTurn(agentId: string, turnId: string): boolean {
    return this.waitsInTurn(agentId, turnId).length > 0;
  }

  waitsInTurn(agentId: string, turnId: string): AgentPersonWait[] {
    const kinds: AgentPersonWait[] = [];
    if (
      [...this.#approvals.values()].some(
        (pending) => pending.approval.agentId === agentId && pending.approval.turnId === turnId,
      )
    )
      kinds.push("approval");
    if (
      [...this.#prompts.values()].some(
        (pending) =>
          pending.agentId === agentId &&
          pending.turnId === turnId &&
          pending.detached === undefined &&
          pending.autoAnswer === undefined &&
          pending.subagent !== true,
      )
    )
      kinds.push("answer");
    if (
      [...this.#takeovers.values()].some(
        (pending) =>
          pending.request.agentId === agentId &&
          pending.request.turnId === turnId &&
          !pending.detached &&
          !pending.released &&
          pending.subagent !== true,
      )
    )
      kinds.push("browser");
    return kinds;
  }

  takeUserDecline(agentId: string, threadId: string): boolean {
    return this.#userDeclinedThreads.delete(declinedThreadKey(agentId, threadId));
  }

  hasAttentionForTurn(threadId: string, turnId: string): boolean {
    return (
      [...this.#prompts.values()].some(
        (pending) =>
          !pending.detached &&
          getString(pending.params, "threadId") === threadId &&
          getString(pending.params, "turnId") === turnId,
      ) ||
      [...this.#approvals.values()].some(
        (pending) =>
          (getString(pending.params, "threadId") ?? getString(pending.params, "conversationId")) === threadId &&
          (getString(pending.params, "turnId") ?? turnId) === turnId,
      ) ||
      [...this.#takeovers.values()].some(
        (pending) => !pending.released && pending.params.threadId === threadId && pending.params.turnId === turnId,
      )
    );
  }

  #holdsTurn(pending: PendingPrompt): boolean {
    if (pending.detached) return false;
    if (!pending.subagent) return true;
    const { activeTurnId } = this.#conversation.ensureSnapshot(pending.agentId, pending.publicThreadId);
    return activeTurnId === pending.turnId;
  }

  localAttention(agentId: string) {
    return {
      prompts: [...this.#prompts.values()]
        .filter((pending) => pending.agentId === agentId)
        .map((pending) => ({
          requestId: this.#localHandle(pending),
          questions: structuredClone(pending.questions),
          requiresOpenBot: pending.questions.some(localQuestionNeedsOpenBot),
          ...(this.#holdsTurn(pending) ? {} : { detached: true as const }),
        })),
      approvals: [...this.#approvals.values()]
        .filter((pending) => pending.approval.agentId === agentId)
        .map((pending) => ({ ...structuredClone(pending.approval), requestId: this.#localHandle(pending) })),
      browserTakeovers: [...this.#takeovers.values()]
        .filter((pending) => pending.request.agentId === agentId)
        .map((pending) => ({ requestId: this.#localHandle(pending), requiresOpenBot: true })),
    };
  }

  readonly respondToLocalAttention = Effect.fn("AttentionRegistry.respondToLocalAttention")(function* (
    this: AttentionRegistry,
    agentId: string,
    input: LocalAttentionResponse,
  ) {
    if (input.kind === "prompt") {
      const pending = [...this.#prompts.values()].find(
        (entry) => entry.agentId === agentId && this.#localHandles.get(entry) === input.requestId,
      );
      if (!pending || pending.questions.some(localQuestionNeedsOpenBot)) {
        return yield* attentionStep(() => {
          throw new InactiveAttentionRequest(sourceText("error.backend.promptInactive"));
        });
      }
      return yield* this.respondToPrompt({ requestId: pending.id, answers: input.answers }, { privileged: false });
    }
    const pending = [...this.#approvals.values()].find(
      (entry) => entry.approval.agentId === agentId && this.#localHandles.get(entry) === input.requestId,
    );
    if (!pending) {
      return yield* attentionStep(() => {
        throw new InactiveAttentionRequest(sourceText("error.backend.approvalInactive"));
      });
    }
    return yield* this.respondToApproval({ requestId: pending.id, decision: input.decision }, { owner: false });
  }).bind(this);

  #localHandle(pending: PendingPrompt | PendingApproval | PendingBrowserTakeover): string {
    const existing = this.#localHandles.get(pending);
    if (existing) return existing;
    const handle = randomUUID();
    this.#localHandles.set(pending, handle);
    return handle;
  }

  hasDetachedQuestionHoldingRestart(now = Date.now()): boolean {
    for (const pending of this.#prompts.values()) {
      if (!pending.detached || pending.saving || pending.detachedAt === undefined) continue;
      if (now - pending.detachedAt < DETACHED_QUESTION_RESTART_HOLD_MS) return true;
    }
    return false;
  }

  pendingPrompts(): RuntimeAttention["pendingPrompts"] {
    return [...this.#prompts.values()].map((pending) => ({
      requestId: pending.id,
      agentId: pending.agentId,
      threadId: pending.publicThreadId,
      turnId: pending.turnId,
      questions: pending.questions.map(compactRuntimeQuestion),
      ...(outlivesTurn(pending) ? { detached: true as const } : {}),
      ...(pending.teammateAsked ? { teammateAsked: true as const } : {}),
    }));
  }

  pendingAttention(): {
    prompts: RuntimeAttention["pendingPrompts"];
    approvals: AgentApproval[];
    takeovers: BrowserTakeoverRequest[];
  } {
    return {
      prompts: this.pendingPrompts(),
      approvals: [...this.#approvals.values()].map((pending) => structuredClone(pending.approval)),
      takeovers: [...this.#takeovers.values()].map((pending) => structuredClone(pending.request)),
    };
  }

  openRequestTimes(): OpenRequestTime[] {
    const { prompts, approvals, takeovers } = this.pendingAttention();
    const time = (kind: OpenRequestKind) => (request: { agentId: string; requestId: RequestId }) => {
      const askedAt = this.requestAskedAt(request.requestId);
      return askedAt === null
        ? []
        : [
            {
              id: openRequestId(kind, request.agentId, request.requestId),
              askedAt: new Date(askedAt).toISOString(),
              ...(this.requestNeedsChat(request.requestId) ? { chatOnly: true } : {}),
            },
          ];
    };
    return [
      ...prompts.flatMap(time("question")),
      ...approvals.flatMap(time("approval")),
      ...takeovers.flatMap(time("takeover")),
    ];
  }

  requestWaits(requestId: RequestId): boolean {
    const prompt = this.#prompts.get(requestId);
    if (prompt) return !prompt.keptAfterMessage && prompt.autoAnswer === undefined;
    return this.#approvals.has(requestId) || this.#takeovers.has(requestId);
  }

  teammateNotAsked(requestId: RequestId): void {
    const pending = this.#prompts.get(requestId);
    if (!pending?.teammateAsked) return;
    delete pending.teammateAsked;
    this.#emitRuntimeSnapshot();
  }

  requestNeedsChat(requestId: RequestId): boolean {
    return this.#prompts.get(requestId)?.uiBlock !== undefined;
  }

  requestAskedAt(requestId: RequestId): number | null {
    const pending = this.#prompts.get(requestId) ?? this.#approvals.get(requestId) ?? this.#takeovers.get(requestId);
    return (pending && this.#askedAt.get(pending)) ?? null;
  }

  waitsForUser(agentId: string, threadId: string): boolean {
    for (const pending of this.#prompts.values())
      if (pending.agentId === agentId && pending.publicThreadId === threadId) return true;
    for (const { approval } of this.#approvals.values())
      if (approval.agentId === agentId && approval.threadId === threadId) return true;
    for (const { request } of this.#takeovers.values())
      if (request.agentId === agentId && request.threadId === threadId) return true;
    return false;
  }

  runtimeAttention(): RuntimeAttention {
    const attentionComplete =
      this.#prompts.size + this.#approvals.size + this.#takeovers.size <= AGENT_RUNTIME_ATTENTION_LIMIT;
    let remainingAttention = AGENT_RUNTIME_ATTENTION_LIMIT;
    const prompts = this.pendingPrompts();
    const leftTurn = (prompt: RuntimeAttention["pendingPrompts"][number]) =>
      this.#prompts.get(prompt.requestId)?.detached !== undefined;
    const ofRoutineRun = (prompt: RuntimeAttention["pendingPrompts"][number]) =>
      waitsAfterRoutineRun(this.#prompts.get(prompt.requestId));
    const inTurn = prompts.filter((prompt) => !leftTurn(prompt)).slice(0, remainingAttention);
    remainingAttention -= inTurn.length;
    const pendingApprovals = [...this.#approvals.values()]
      .slice(0, remainingAttention)
      .map((pending) => compactRuntimeApproval(pending.approval));
    remainingAttention -= pendingApprovals.length;
    const takeovers = [...this.#takeovers.values()];
    const chatTakeovers = takeovers.filter((pending) => !waitsForNextRun(pending)).slice(0, remainingAttention);
    remainingAttention -= chatTakeovers.length;
    const newestDetached = prompts
      .filter(leftTurn)
      .reverse()
      .sort((left, right) => Number(ofRoutineRun(left)) - Number(ofRoutineRun(right)))
      .slice(0, remainingAttention);
    remainingAttention -= newestDetached.length;
    const routineTakeovers = takeovers.filter(waitsForNextRun);
    const newestRoutineTakeovers = routineTakeovers.slice(Math.max(0, routineTakeovers.length - remainingAttention));
    const pendingBrowserTakeovers = [...newestRoutineTakeovers, ...chatTakeovers].map((pending) => ({
      ...structuredClone(pending.request),
      turnEnded: pending.released !== undefined,
    }));
    const reported = new Set([...inTurn, ...newestDetached]);
    const pendingPrompts = prompts.filter((prompt) => reported.has(prompt));
    return { attentionComplete, pendingPrompts, pendingApprovals, pendingBrowserTakeovers };
  }

  teammateQuestion(requestId: RequestId): TeammateQuestion | null {
    const pending = this.#prompts.get(requestId);
    if (!pending || !teammateMayAnswer(pending)) return null;
    const { agentId, publicThreadId, turnId, questions } = pending;
    return { agentId, publicThreadId, turnId, questions };
  }

  readonly respondToPrompt = Effect.fn("AttentionRegistry.respondToPrompt")(function* (
    this: AttentionRegistry,
    input: RespondToPromptInput,
    person?: PromptResponder,
  ) {
    const responder = this.#memberConfirmResponder(input.requestId, person);
    const saved = yield* this.#saveApiKeyAnswer(input, responder);
    const savedItem = yield* this.#saveVaultAnswer(input, responder);
    const done = yield* this.#runConfirmedAction(input, responder, person);
    yield* attentionStep(() => {
      const pending = this.#prompts.get(input.requestId);
      if (saved && pending !== saved.pending) return;
      if (savedItem && pending !== savedItem.pending) return;
      if (done && pending !== done.pending) return;
      if (!pending) throw new InactiveAttentionRequest(sourceText("error.backend.promptInactive"));
      const edit = pending.uiBlock
        ? uiConfirmPreviewEdit(pending.uiBlock.spec, input.answers)
        : { answers: input.answers };
      if (!edit) throw new Error(sourceText("error.backend.uiBlockAnswerInvalid"));
      const { answers } = edit;
      const questionIds = new Set(pending.questions.map((question) => question.id));
      if (Object.keys(answers).some((id) => !questionIds.has(id))) {
        throw new Error(sourceText("error.backend.promptAnswerMismatch"));
      }
      const mcpAnswers =
        pending.responseKind === "mcp-elicitation"
          ? mcpAnswersWithinChoices(pending.params, pending.questions, answers)
          : answers;
      const typedOutsideChoices =
        mcpAnswers === null ||
        (!pending.detached && !pending.uiBlock && answersOutsideChoices(pending.params, answers));
      const typedText = typedOutsideChoices
        ? lateAnswerText(
            pending.questions.filter((question) => !question.isSecret),
            answers,
          )
        : "";
      const typedTarget = typedText ? this.#lateAnswerTarget(pending.agentId, pending.publicThreadId) : null;
      if (typedOutsideChoices && !typedTarget)
        throw new UnlistedPromptAnswer(sourceText("error.backend.promptChoiceOnly"));
      const choiceLimit =
        mcpAnswers === null || pending.detached
          ? null
          : exceededChoiceLimit(pending.params, pending.questions, mcpAnswers);
      if (choiceLimit !== null)
        throw new UnlistedPromptAnswer(sourceText("error.backend.promptTooManyChoices", { count: choiceLimit }));
      const uiBlockResponse = pending.uiBlock ? uiBlockAnswer(pending.uiBlock.spec, answers, responder) : null;
      const preview = uiBlockResponse ? edit.preview : undefined;
      this.#routines.markRunningForTurn(getString(pending.params, "turnId"));

      const result = done
        ? confirmedActionPromptResult(done.pending.uiBlock?.blockId ?? "", done.output)
        : pending.uiBlock?.apiKey
          ? apiKeyPromptResult(pending.uiBlock.blockId, saved?.key ?? null)
          : pending.uiBlock?.vault
            ? vaultPromptResult(pending.uiBlock.blockId, savedItem?.item ?? null)
            : pending.uiBlock?.location
              ? locationPromptResult(pending.uiBlock.blockId, uiBlockResponse)
              : pending.uiBlock?.health
                ? healthPromptResult(pending.uiBlock.blockId, pending.uiBlock.health, uiBlockResponse)
                : pending.uiBlock
                  ? uiBlockPromptResult(
                      uiBlockResponse
                        ? {
                            status: "answered",
                            blockId: pending.uiBlock.blockId,
                            response: uiBlockResponse,
                            preview,
                            note: pending.uiBlock.note,
                          }
                        : { status: "skipped", blockId: pending.uiBlock.blockId, note: pending.uiBlock.note },
                    )
                  : pending.responseKind === "dynamic-tool"
                    ? dynamicPromptResult(pending.questions, answers, responder?.teammate)
                    : pending.responseKind === "mcp-elicitation"
                      ? mcpAnswers
                        ? mcpElicitationResult(pending.params, mcpAnswers)
                        : expiredPromptResult("mcp-elicitation")
                      : {
                          answers: Object.fromEntries(
                            Object.entries(answers).map(([id, values]) => [
                              id,
                              {
                                answers: responder?.teammate
                                  ? [...values, teammateAnswerNote(responder.teammate)]
                                  : values,
                              },
                            ]),
                          ),
                        };
      const appSignIn = getString(result, "action") === "accept" ? this.#appSignIn(pending) : null;
      if (appSignIn) this.#continuedAppSignIns.add(appSignIn);
      if (!pending.detached) this.#answerCalls(pending, result);
      const heldStepId = pending.detached ? this.#heldWorkflowStep(pending) : null;
      if (heldStepId) this.#stepAnswersOnTheWay.add(heldStepId);
      this.#prompts.delete(input.requestId);
      clearTimeout(pending.autoAnswer?.timer);
      clearTimeout(pending.detach?.timer);
      clearTimeout(pending.expiry);
      if (!responder?.teammate && !responder?.automatic) {
        this.#routineQuestionsSince.delete(closedQuestionKey(pending.agentId, pending.publicThreadId));
        this.#personAnsweredPrompt?.(input.requestId, answers);
      }
      this.#emitInputResolved("prompt", input.requestId, pending.agentId);
      try {
        if (pending.uiBlock) {
          const frozenResponse = pending.uiBlock.vault && !savedItem ? null : uiBlockResponse;
          const state = answeredUiBlockState(
            pending.uiBlock.spec,
            frozenResponse,
            responder,
            pending.autoAnswer?.state,
          );
          if (savedItem)
            state.outcome = sourceText("status.agent.vaultAdded", {
              name: savedItem.item.name || (pending.uiBlock.spec.title ?? ""),
            }).slice(0, UI_BLOCK_LIMITS.outcome);
          else if (pending.uiBlock.location && uiBlockResponse)
            state.outcome = sourceText("status.agent.location.shared").slice(0, UI_BLOCK_LIMITS.outcome);
          else if (pending.uiBlock.health && healthAnswered(pending.uiBlock.health, uiBlockResponse))
            state.outcome = sourceText(
              pending.uiBlock.health.action === "read" ? "status.agent.health.shared" : "status.agent.health.saved",
            ).slice(0, UI_BLOCK_LIMITS.outcome);
          else if (saved && saved.created !== null)
            state.outcome = sourceText(saved.created ? "status.agent.vaultAdded" : "status.agent.vaultUpdated", {
              name: saved.key.name,
            }).slice(0, UI_BLOCK_LIMITS.outcome);
          this.#resolvePersistedPrompt(
            pending,
            frozenResponse ? answeredPromptResolution(pending.questions, answers) : { status: "cancelled" },
            state,
            savedItem?.saved,
            preview,
          );
        } else {
          const resolution: AgentPromptResolution = mcpAnswers
            ? answeredByTeammate(answeredPromptResolution(pending.questions, mcpAnswers), responder?.teammate)
            : { status: "cancelled", closedBy: "message" };
          this.#resolvePersistedPrompt(pending, resolution);
          this.#showWelcomeAnswer(pending, resolution, responder);
        }
      } catch (error) {
        this.#emitError("prompt_persistence_failed", error, pending.agentId);
      }
      const lateAnswer = !pending.detached
        ? ""
        : pending.uiBlock?.apiKey
          ? apiKeyLateAnswerText(pending.uiBlock.spec.title ?? "", saved?.key ?? null)
          : pending.uiBlock?.vault
            ? vaultLateAnswerText(pending.uiBlock.spec.title ?? "", savedItem ? savedItem.item.name : null)
            : pending.uiBlock?.health
              ? this.#lateHealthAnswer(pending, pending.uiBlock.health, uiBlockResponse)
              : pending.uiBlock
                ? [
                    lateAnswerText(editedPreviewQuestions(pending.questions, pending.uiBlock.spec, preview), answers),
                    done ? pending.uiBlock.confirmed?.lateNote?.() : "",
                  ]
                    .filter(Boolean)
                    .join("\n\n")
                : lateAnswerText(pending.questions, answers) || skippedLateAnswerText(pending.questions, answers);
      const answerForAgent = lateAnswer || (heldStepId ? skippedQuestionsText(pending.questions.slice(0, 1)) : "");
      if (pending.detached && answerForAgent)
        this.#sendLateAnswer(
          pending.agentId,
          { ...pending.detached, ...(heldStepId ? { workflowStepId: heldStepId } : {}) },
          answerForAgent,
          responder?.sender,
        );
      if (typedTarget) this.#sendLateAnswer(pending.agentId, typedTarget, typedText, responder?.sender);
      this.#emitRuntimeSnapshot();
    });
  }).bind(this);

  readonly #saveApiKeyAnswer = Effect.fn("AttentionRegistry.saveApiKeyAnswer")(function* (
    this: AttentionRegistry,
    input: RespondToPromptInput,
    responder: PromptResponder | undefined,
  ) {
    const answer = yield* attentionStep(() => {
      const pending = this.#prompts.get(input.requestId);
      const apiKey = pending?.uiBlock?.apiKey;
      if (!pending?.uiBlock || !apiKey) return null;
      if (pending.saving) throw new Error(sourceText("error.backend.apiKeySaving"));
      const values = uiBlockAnswer(pending.uiBlock.spec, input.answers, responder)?.values;
      const answered = values?.[API_KEY_FIELD_ID];
      const value = typeof answered === "string" ? answered.trim() : "";
      const typed = value !== "" || input.answers[API_KEY_FIELD_ID]?.some((answer) => answer.trim() !== "");
      if (!typed) return null;
      if (value === "") throw new Error(sourceText("error.backend.apiKeyAnswerUnreadable"));
      if (!this.#apiKeys) throw new Error(sourceText("error.backend.apiKeySaveFailed"));
      const toVault = apiKey.vault === true && values?.[UI_API_KEY_SCOPE_FIELD_ID] !== API_KEY_SCOPE_AGENT;
      if (toVault && !this.#vaultItems) throw new Error(sourceText("error.vault.unavailable"));
      pending.saving = true;
      return {
        pending,
        apiKeys: this.#apiKeys,
        vaultItems: toVault ? this.#vaultItems : null,
        name: apiKey.name,
        value,
      };
    });
    if (!answer) return null;
    const { pending, apiKeys, vaultItems, name, value } = answer;
    const save: Effect.Effect<{ key: SavedApiKey; created: boolean | null }, AttentionOperationFailed> = vaultItems
      ? Effect.gen({ self: this }, function* () {
          const saved = yield* vaultItems
            .saveApiKey({ name, key: value }, this.#vaultAgent(pending.agentId), false)
            .pipe(toAttentionOperationFailed);
          yield* apiKeys.remove(pending.agentId, name).pipe(toAttentionOperationFailed);
          const keys = yield* apiKeys.list(pending.agentId).pipe(toAttentionOperationFailed);
          const key = keys.find((entry) => entry.name === name && entry.source === "vault");
          if (!key)
            return yield* new AttentionOperationFailed({
              cause: new Error(sourceText("error.backend.apiKeySaveFailed")),
            });
          return { key, created: saved.created };
        })
      : apiKeys.save(this.#vaultAgent(pending.agentId), name, value).pipe(
          toAttentionOperationFailed,
          Effect.map((key) => ({ key, created: null })),
        );
    const saved = yield* save.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          pending.saving = false;
        }),
      ),
    );
    return { pending, ...saved };
  });

  readonly #saveVaultAnswer = Effect.fn("AttentionRegistry.saveVaultAnswer")(function* (
    this: AttentionRegistry,
    input: RespondToPromptInput,
    responder: PromptResponder | undefined,
  ) {
    const answer = yield* attentionStep(() => {
      const pending = this.#prompts.get(input.requestId);
      const vault = pending?.uiBlock?.vault;
      if (!pending?.uiBlock || !vault) return null;
      if (pending.saving) throw new Error(sourceText("error.backend.vaultItemSaving"));
      const response = uiBlockAnswer(pending.uiBlock.spec, input.answers, responder);
      const item = response?.values ? enteredVaultItem(vault.kind, response.values) : null;
      if (!item) return null;
      if (!this.#vaultItems) throw new Error(sourceText("error.vault.unavailable"));
      pending.saving = true;
      return { pending, vaultItems: this.#vaultItems, item };
    });
    if (!answer) return null;
    const item = yield* answer.vaultItems.addEntered(answer.item, this.#vaultAgent(answer.pending.agentId)).pipe(
      toAttentionOperationFailed,
      Effect.ensuring(
        Effect.sync(() => {
          answer.pending.saving = false;
        }),
      ),
    );
    const digits = answer.item.kind === "card" ? (answer.item.number ?? "").replace(/\D/gu, "") : "";
    const brand = digits ? cardBrand(digits) : null;
    const saved: UiVaultSavedItem = {
      id: item.id,
      name: item.name,
      ...(brand ? { brand } : {}),
      ...(digits ? { last4: digits.slice(-4) } : {}),
    };
    return { pending: answer.pending, item, saved };
  });

  #memberConfirmResponder(requestId: RequestId, responder: PromptResponder | undefined): PromptResponder | undefined {
    if (!responder || responder.privileged || responder.sender === undefined) return responder;
    return this.#prompts.get(requestId)?.uiBlock?.confirmed?.members ? { ...responder, privileged: true } : responder;
  }

  readonly #runConfirmedAction = Effect.fn("AttentionRegistry.runConfirmedAction")(function* (
    this: AttentionRegistry,
    input: RespondToPromptInput,
    responder: PromptResponder | undefined,
    person: PromptResponder | undefined,
  ) {
    const answer = yield* attentionStep(() => {
      const pending = this.#prompts.get(input.requestId);
      const confirmed = pending?.uiBlock?.confirmed;
      if (!pending?.uiBlock || !confirmed) return null;
      if (pending.saving) throw new Error(sourceText("error.backend.uiBlockActionRunning"));
      const edit = uiConfirmPreviewEdit(pending.uiBlock.spec, input.answers);
      if (!edit) return null;
      const response = uiBlockAnswer(pending.uiBlock.spec, edit.answers, responder);
      const alternative = confirmed.alternative;
      const chosenAlternative = alternative !== undefined && response?.actionId === alternative.actionId;
      const run =
        response?.actionId === confirmed.actionId
          ? () => confirmed.run(responder)
          : chosenAlternative
            ? alternative.run
            : null;
      if (!run) return null;
      if ((responder && !responder.privileged) || (chosenAlternative && person && !person.privileged))
        throw new ForbiddenAttentionAnswer(sourceText("error.backend.uiBlockActionNotAllowed"));
      pending.saving = true;
      pending.sendTried = true;
      return { pending, run };
    });
    if (!answer) return null;
    const output = yield* answer.run().pipe(
      toAttentionOperationFailed,
      Effect.ensuring(
        Effect.sync(() => {
          answer.pending.saving = false;
        }),
      ),
      Effect.tapError(({ cause }) =>
        Effect.sync(() => {
          const lastingFailure = answer.pending.uiBlock?.confirmed?.failure?.(cause)?.temporary === false;
          if (lastingFailure && !responder?.automatic) this.#endAutoAnswer(input.requestId);
        }),
      ),
    );
    return { pending: answer.pending, output };
  });

  readonly respondToMediaApproval = Effect.fn("AttentionRegistry.respondToMediaApproval")(function* (
    this: AttentionRegistry,
    input: RespondToMediaApprovalInput,
    responder?: ApprovalResponder,
  ) {
    yield* attentionStep(() => {
      if (!this.pendingMediaApproval(input.agentId, input.requestId))
        throw new InactiveAttentionRequest(sourceText("error.backend.approvalInactive"));
    });
    yield* this.respondToApproval({ requestId: input.requestId, decision: "accept" }, responder, input.choice);
  }).bind(this);

  readonly respondToApproval = Effect.fn("AttentionRegistry.respondToApproval")(function* (
    this: AttentionRegistry,
    input: RespondToApprovalInput,
    responder?: ApprovalResponder,
    choice?: MediaApprovalChoice,
  ) {
    const held = this.#approvals.get(input.requestId);
    if (held?.creditsHold) {
      const turnsAgentsOn =
        input.decision === "accept" && !held.creditsHold.wallet.agentsAllowed() && respondsAsAdmin(responder);
      const still = yield* this.respondToCreditsHold(
        {
          agentId: held.approval.agentId,
          requestId: input.requestId,
          action: input.decision === "accept" ? (turnsAgentsOn ? "enable" : "continue") : "skip",
        },
        responder,
      );
      if (still)
        yield* attentionStep(() => {
          throw new ForbiddenAttentionAnswer(
            sourceText(
              still.reason === "agentsOff" ? "error.backend.creditsHoldAgentsOff" : "error.backend.creditsHoldShort",
            ),
          );
        });
      return;
    }
    const pending = yield* attentionStep(() => {
      const value = this.#approvals.get(input.requestId);
      if (!value) throw new InactiveAttentionRequest(sourceText("error.backend.approvalInactive"));
      if (choice && !value.media?.models.some((model) => model.id === choice.model))
        throw new InactiveAttentionRequest(sourceText("error.backend.approvalInactive"));
      if (value.ownerOnly && responder && !responder.owner)
        throw new ForbiddenAttentionAnswer(sourceText("error.backend.approvalOwnerOnly"));
      if (value.needsPhone && input.decision === "accept" && !responder?.phone)
        throw new ForbiddenAttentionAnswer(sourceText("error.backend.feedbackNeedsPhone"));
      if (responder?.phone && !value.needsPhone)
        throw new InactiveAttentionRequest(sourceText("error.backend.approvalInactive"));
      return value;
    });
    this.#routines.markRunningForTurn(getString(pending.params, "turnId"));
    const allowance = input.scope === "request" && input.decision === "accept" ? this.#requestAllowance(pending) : null;

    const mutation = pending.hostedSiteMutation;
    if (pending.decide) {
      pending.decide(input.decision, responder, choice);
    } else if (mutation) {
      this.#approvals.delete(input.requestId);
      yield* this.#hostedSites
        .resolveApproval(
          mutation,
          { client: pending.client, id: pending.id, agentId: pending.approval.agentId },
          input.decision,
        )
        .pipe(toAttentionOperationFailed);
    } else {
      this.#approvals.delete(input.requestId);
      if (input.decision === "accept") yield* this.#beforeAccept(pending.client, pending.approval, pending.params);
      else yield* this.#noteDenial(pending);
      if (input.decision === "accept" || pending.client.running)
        pending.client.respond(
          pending.id,
          approvalReply(
            pending.method,
            pending.params,
            input.decision,
            "The user declined this action. Do not try it again or in another way.",
          ),
        );
    }
    const declinedThreadId = getString(pending.params, "threadId") ?? getString(pending.params, "conversationId");
    if (input.decision === "decline" && declinedThreadId)
      this.#userDeclinedThreads.add(declinedThreadKey(pending.approval.agentId, declinedThreadId));
    this.#approvals.delete(input.requestId);
    this.#emitInputResolved("approval", input.requestId, pending.approval.agentId);
    this.#emitRuntimeSnapshot();
    if (allowance) this.#answerAllowedForRequest(allowance, responder);
  }, Effect.uninterruptible).bind(this);

  #noteDenial({ approval, client, params }: PendingApproval): Effect.Effect<void> {
    const threadId = getString(params, "threadId");
    const turnId = getString(params, "turnId");
    if (client.provider !== "codex" || !threadId || !turnId) return Effect.void;
    const note = {
      threadId,
      expectedTurnId: turnId,
      clientUserMessageId: `${DENIAL_NOTE_ID_PREFIX}${randomUUID()}`,
      hostNote: true,
      input: [{ type: "text", text: denialNote(approval) }],
    };
    return client
      .request("turn/steer", note, decodeRecordResponse)
      .pipe(Effect.timeoutOption(DENIAL_NOTE_TIMEOUT), Effect.ignore);
  }

  #requestAllowance(pending: PendingApproval): string | null {
    if (pending.alwaysAsk || pending.ownerOnly || pending.needsPhone || pending.media || pending.creditsHold)
      return null;
    return requestAllowanceKey(pending.approval, pending.appTool);
  }

  #allowedForRequest(approval: AgentApproval, appTool: string | undefined): boolean {
    const key = requestAllowanceKey(approval, appTool);
    return key !== null && this.#requestAllowances.has(key);
  }

  #answerAllowedForRequest(allowance: string, responder: ApprovalResponder | undefined): void {
    this.#requestAllowances.add(allowance);
    for (const pending of [...this.#approvals.values()]) {
      if (this.#requestAllowance(pending) !== allowance) continue;
      const agentId = pending.approval.agentId;
      const report = (error: unknown) => Effect.sync(() => this.#emitError("auto_approval_failed", error, agentId));
      forkReported(this.respondToApproval({ requestId: pending.id, decision: "accept" }, responder), report);
    }
  }

  browserTakeoverBlock(agentId: string, threadId: string, tabId: string | undefined): string | undefined {
    const blocking = [...this.#takeovers.values()].filter(
      ({ request }) => request.agentId === agentId && (request.tabId === tabId || request.threadId === threadId),
    );
    const own = blocking.find(({ request }) => request.threadId === threadId);
    if (own)
      return browserTakeoverBlocksTools(
        own.request.reason,
        undefined,
        waitsForNextRun(own) ? ROUTINE_TAKEOVER_BLOCKS_ITS_CHAT : undefined,
      );
    const [other] = blocking;
    return (
      other &&
      browserTakeoverBlocksTools(
        other.request.reason,
        this.#taskTitle(agentId, other.request.threadId),
        waitsForNextRun(other) ? ROUTINE_TAKEOVER_BLOCKS_OTHER_CHAT : undefined,
      )
    );
  }

  closeTakeoversOfEarlierRuns(agentId: string, publicThreadId: string): void {
    for (const [requestId, pending] of this.#takeovers) {
      if (!waitsForNextRun(pending) || pending.submitting) continue;
      if (pending.request.agentId !== agentId || pending.request.threadId !== publicThreadId) continue;
      this.#resolveBrowserTakeover(requestId, pending, "cancel");
    }
  }

  readonly respondToBrowserTakeover = Effect.fn("AttentionRegistry.respondToBrowserTakeover")(
    (input: RespondToBrowserTakeoverInput, fromMember = false) =>
      attentionStep(() => {
        const pending = this.#takeovers.get(input.requestId);
        if (!pending) throw new Error(sourceText("error.backend.takeoverInactive"));
        if (pending.submitting) throw new Error(sourceText("error.backend.authSubmitting"));
        pending.secret?.cancel();
        this.#routines.markRunningForTurn(pending.request.turnId);
        if (input.decision === "complete") {
          pending.personCompleted = true;
          if (fromMember) pending.memberCompleted = true;
        } else pending.personCancelled = true;
        this.#resolveBrowserTakeover(input.requestId, pending, input.decision);
      }),
  ).bind(this);

  readonly #beginTakeover = Effect.fnUntraced(function* (
    this: AttentionRegistry,
    requestId: RequestId,
    pending: PendingBrowserTakeover,
  ) {
    const tabId = pending.request.tabId;
    const reloaded = yield* this.#browser.beginTakeover(tabId).pipe(toAttentionOperationFailed);
    if (this.#takeovers.get(requestId) !== pending) {
      if (![...this.#takeovers.values()].some((candidate) => candidate.request.tabId === tabId))
        this.#browser.endTakeover(tabId);
      return false;
    }
    if (reloaded) pending.pageReloaded = true;
    return true;
  });

  readonly respondToBrowserSecret = Effect.fnUntraced(function* (
    this: AttentionRegistry,
    input: LocalBrowserSecretResponse,
    vaultCode?: string,
  ) {
    const { pending, secret } = yield* attentionStep(() => {
      const value = this.#takeovers.get(input.requestId);
      if (!value?.secret || value.request.agentId !== input.agentId)
        throw new InactiveAttentionRequest(sourceText("error.backend.authRequestInactive"));
      if (value.submitting) throw new Error(sourceText("error.backend.authSubmitting"));
      return { pending: value, secret: value.secret };
    });
    if (input.decision === "cancel") {
      secret.cancel();
      pending.personCancelled = true;
      this.#resolveBrowserTakeover(input.requestId, pending, "cancel");
      return;
    }
    if (input.decision === "takeover") {
      secret.cancel();
    } else {
      pending.submitting = true;
      let retryStep: string | undefined;
      const outcome = yield* secret.submit(input.secret, pending.vaultLoginId !== undefined, vaultCode).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            const failure = secureInputFailure(error);
            logger.warn("Unable to complete the secure browser input", { reason: failure?.reason ?? "unknown" });
            pending.secureInputFailed = failure?.reason ?? "";
            retryStep = failure?.retryStep;
            return "takeover" as const;
          }),
        ),
        Effect.tap((result) =>
          input.saveToVault && secret.request.method === "password" && pending.vaultLoginId === undefined
            ? this.#saveTypedPassword(
                pending,
                secret.request.origin,
                input.secret,
                result !== "takeover" && result !== "address-blocked",
              ).pipe(
                Effect.tap((note) =>
                  Effect.sync(() => {
                    pending.typedPasswordNote = note;
                  }),
                ),
              )
            : Effect.void,
        ),
        Effect.ensuring(
          Effect.sync(() => {
            pending.submitting = false;
          }),
        ),
      );
      if (this.#takeovers.get(input.requestId) !== pending) return;
      const pageAlert = secret.pageAlert();
      if (pageAlert !== undefined) pending.pageAlert = pageAlert;
      if (outcome === "address-blocked") pending.secureInputFailed = SECURE_INPUT_ADDRESS_BLOCKED;
      else if (outcome !== "takeover") {
        if (outcome !== "submitted") {
          const method = getString(pending.params.arguments, "method");
          pending.clearedCode = {
            submission: getString(pending.params.arguments, "submission"),
            password: method !== "password" ? null : outcome === "page-stayed-password-kept" ? "kept" : "removed",
            saved: pending.vaultLoginId !== undefined,
          };
        }
        if (pending.vaultLoginId)
          this.#filledLogins.set(pending.request.tabId, { agentId: input.agentId, origin: secret.request.origin });
        const vault = pending.vaultLoginId
          ? `OpenBot filled saved login ${pending.vaultLoginId}; the user did not type it.`
          : undefined;
        this.#resolveBrowserTakeover(input.requestId, pending, "complete", vault);
        return;
      }
      const alert = pageAlert === undefined ? "" : ` ${secureSubmitAlertNote(pageAlert)}`;
      if (pending.vaultLoginId !== undefined && this.#routines.runsTurn(pending.request.turnId)) {
        const cause = pending.secureInputFailed || SECURE_INPUT_CAUSE_UNKNOWN;
        const reason = retryStep ? `${cause} ${retryStep}` : cause;
        pending.resolve(
          browserTakeoverError(
            `OpenBot could not finish filling saved login ${pending.vaultLoginId}. ${reason}${alert} ${ROUTINE_SAVED_LOGIN_NOT_FILLED}`,
          ),
        );
        this.#resolveBrowserTakeover(input.requestId, pending, "cancel");
        return;
      }
      if (pending.vaultLoginId !== undefined && isKeptValueFailure(pending.secureInputFailed)) {
        pending.savedLoginNotKept = `OpenBot could not finish filling saved login ${pending.vaultLoginId}. ${pending.secureInputFailed}${alert}`;
        this.#resolveBrowserTakeover(input.requestId, pending, "cancel");
        return;
      }
    }
    const stoppedLoginId = input.decision === "submit" ? pending.vaultLoginId : undefined;
    secret.cancel();
    delete pending.secret;
    delete pending.vaultLoginId;
    delete pending.request.vaultSkip;
    delete pending.vaultWaitNote;
    if (input.decision === "submit" && pending.request.secret)
      pending.request.secret = { ...pending.request.secret, requiresReload: true };
    else delete pending.request.secret;
    if (!(yield* this.#beginTakeover(input.requestId, pending))) return;
    if (stoppedLoginId !== undefined) {
      pending.savedLoginStopped = true;
      pending.secureInputWaitNote = savedLoginStoppedNote(
        stoppedLoginId,
        pending.secureInputFailed || SECURE_INPUT_CAUSE_UNKNOWN,
      );
    }
    this.#showTakeoverCard(input.requestId, pending);
    this.#emitRuntimeSnapshot();
    if (stoppedLoginId === undefined) return;
    if (!pending.subagent && this.#takeoverAnswerTarget(pending.request))
      this.#detachBrowserTakeover(input.requestId, pending);
  }, Effect.uninterruptible);

  #answerWithoutAsking(
    client: AgentClient,
    request: AppServerRequest,
    approval: AgentApproval,
    appTool: string | undefined,
  ): boolean {
    if (isDoomLoopApproval(request.params, approval)) return false;
    if (
      !this.#answersForAgent(approval.agentId) &&
      !this.#confinedWrite(request, approval) &&
      !this.#confinedRead(request, approval) &&
      !this.#allowedForRequest(approval, appTool)
    )
      return false;
    const answer = () => client.respond(request.id, approvalReply(request.method, request.params, "accept", ""));
    if (approval.kind !== "file-change") answer();
    else
      Effect.runFork(this.#beforeAccept(client, approval, request.params).pipe(Effect.ensuring(Effect.sync(answer))));
    return true;
  }

  #beforeAccept(client: AgentClient, approval: AgentApproval, params: unknown): Effect.Effect<void> {
    if (approval.kind !== "file-change") return Effect.void;
    const paths = [
      getString(params, "grantRoot"),
      ...getArray(params, "confinedWritePaths"),
      ...getArray(params, "filePaths"),
    ].filter(isString);
    if (paths.length === 0) return Effect.void;
    const threadId = getString(params, "threadId") ?? getString(params, "conversationId");
    return this.#beforeFileChangeAccepted(client, threadId, approval.agentId, paths).pipe(
      Effect.catchCause(() => Effect.void),
    );
  }

  #confinedWrite(request: AppServerRequest, approval: AgentApproval): boolean {
    if (approval.kind !== "file-change") return false;
    const paths = getArray(request.params, "confinedWritePaths").filter(isString);
    return this.#confinedWritesAllowed(approval.agentId, getString(request.params, "threadId"), paths);
  }

  #confinedRead(request: AppServerRequest, approval: AgentApproval): boolean {
    if (approval.kind !== "permissions") return false;
    const paths = getArray(request.params, "confinedReadPaths").filter(isString);
    return this.#confinedReadsAllowed(approval.agentId, getString(request.params, "threadId"), paths);
  }

  #answersForAgent(agentId: string): boolean {
    return !this.#workspaceSandboxed(agentId) && this.#approvalAutomation.autoApproves(agentId);
  }

  answerGrantedRequests(): void {
    const report = (agentId: string) => (error: unknown) =>
      Effect.sync(() => this.#emitError("auto_approval_failed", error, agentId));
    for (const pending of [...this.#approvals.values()]) {
      const agentId = pending.approval.agentId;
      if (pending.alwaysAsk || !this.#answersForAgent(agentId)) continue;
      forkReported(this.respondToApproval({ requestId: pending.id, decision: "accept" }), report(agentId));
    }
    for (const pending of [...this.#prompts.values()]) {
      if (pending.responseKind !== "mcp-elicitation") continue;
      if (!this.#answersMcpToolConsent(pending.params, pending.agentId)) continue;
      forkReported(
        this.respondToPrompt({ requestId: pending.id, answers: MCP_TOOL_CONSENT_ALLOW_ONCE }),
        report(pending.agentId),
      );
    }
  }

  #holdApproval(pending: Omit<PendingApproval, "executionThreadId">): PendingApproval {
    const executionThreadId = pending.approval.threadId;
    const approval = {
      ...pending.approval,
      threadId: this.#approvalChatThread(pending.approval.agentId, executionThreadId),
    };
    const held = { ...pending, approval, executionThreadId };
    this.#approvals.set(pending.id, held);
    this.#askedAt.set(held, Date.now());
    this.#routines.markNeedsAttention(approval.turnId);
    this.#emit({ type: "approval", approval });
    return held;
  }

  approvalExecutionThreadId(requestId: RequestId): string | undefined {
    return this.#approvals.get(requestId)?.executionThreadId;
  }

  noteProviderNotification(client: AgentClient, notification: AppServerNotification): void {
    const targets = this.#fileChangeTargets.get(client) ?? new FileChangeTargets();
    this.#fileChangeTargets.set(client, targets);
    targets.note(notification);
    const app =
      notification.method === "item/completed" ? reachedCodexApp(getRecord(notification.params, "item")) : null;
    const owner = app && this.#requestOwner(notification.params, client);
    if (owner) this.#forgetAppSignIns(`${owner.turnId}\u0000${owner.agentId}\u0000${app}\u0000`);
  }

  #forgetAppSignIns(prefix: string): void {
    for (const signIn of this.#continuedAppSignIns) {
      if (signIn.startsWith(prefix)) this.#continuedAppSignIns.delete(signIn);
    }
  }

  surfaceApproval(client: AgentClient, request: AppServerRequest, kind: AgentApprovalKind): void {
    const threadId = getString(request.params, "threadId");
    const turnId = getString(request.params, "turnId") ?? (kind === "file-change" ? String(request.id) : null);
    const agentId = threadId ? this.#conversation.agentForThread(threadId) : undefined;
    if (!threadId || !turnId || !agentId) {
      this.#respondToMalformedApproval(client, request);
      return;
    }

    const approval: AgentApproval = {
      requestId: request.id,
      agentId,
      threadId: this.#conversation.publicThreadId(agentId, threadId),
      turnId,
      kind,
      command: commandText(request.params),
      cwd: getString(request.params, "cwd"),
      reason: getString(request.params, "reason"),
      grantRoot:
        getString(request.params, "grantRoot") ??
        (kind === "file-change"
          ? (this.#fileChangeTargets.get(client)?.target(threadId, getString(request.params, "itemId")) ?? null)
          : null),
      permissions: kind === "permissions" ? approvalPermissions(request.params) : null,
    };
    const appTool = getString(request.params, "appTool") ?? undefined;
    if (this.#answerWithoutAsking(client, request, approval, appTool)) return;
    this.#holdApproval({
      client,
      id: request.id,
      method: request.method,
      params: request.params,
      approval,
      ...(appTool ? { appTool } : {}),
    });
  }

  readonly awaitToolApproval = Effect.fn("AttentionRegistry.awaitToolApproval")(function* (
    this: AttentionRegistry,
    client: AgentClient,
    request: AppServerRequest,
    approval: AgentApproval,
    options: {
      readonly alwaysAsk?: boolean;
      readonly ownerOnly?: boolean;
      readonly callAgain?: boolean;
      readonly subject?: string;
      readonly appTool?: string;
    } = {},
  ) {
    return (yield* this.#awaitToolAnswer(client, request, approval, options)).decision;
  }).bind(this);

  lateNoteSender(agentId: string, publicThreadId: string): ((text: string) => void) | null {
    const target = this.#lateAnswerTarget(agentId, publicThreadId);
    return target ? (text) => this.#sendLateAnswer(agentId, target, text, undefined) : null;
  }

  readonly awaitMediaApproval = Effect.fn("AttentionRegistry.awaitMediaApproval")(function* (
    this: AttentionRegistry,
    client: AgentClient,
    request: AppServerRequest,
    approval: AgentApproval,
    media: MediaApprovalOffer,
  ) {
    const answer = yield* this.#awaitToolAnswer(client, request, approval, { alwaysAsk: true, media });
    const choice = "choice" in answer ? answer.choice : undefined;
    const via = "via" in answer && answer.via ? answer.via : "local";
    return { decision: answer.decision, via, ...(choice ? { choice } : {}) } satisfies MediaApprovalAnswer;
  }).bind(this);

  readonly awaitCreditsHold = Effect.fn("AttentionRegistry.awaitCreditsHold")(function* (
    this: AttentionRegistry,
    client: AgentClient,
    request: AppServerRequest,
    approval: AgentApproval,
    hold: CreditsHoldOffer,
  ) {
    if (request.signal?.aborted) return { action: "skip" } satisfies CreditsHoldAnswer;
    const answer = Deferred.makeUnsafe<CreditsHoldAnswer>();
    const settle = (value: CreditsHoldAnswer) => Deferred.doneUnsafe(answer, Effect.succeed(value));
    this.#holdApproval({
      client,
      id: request.id,
      method: TOOL_APPROVAL_METHOD,
      params: request.params,
      approval,
      decide: (decision, responder) =>
        settle(
          decision === "cancel"
            ? { action: "skip", stopped: true }
            : { action: decision === "accept" ? "continue" : "skip", via: answerVia(responder) },
        ),
      creditsHold: { ...hold, answer: settle },
      alwaysAsk: true,
    });
    return yield* Deferred.await(answer);
  }).bind(this);

  readonly awaitFeedbackApproval = Effect.fn("AttentionRegistry.awaitFeedbackApproval")(function* (
    this: AttentionRegistry,
    client: AgentClient,
    request: AppServerRequest,
    approval: AgentApproval,
    needsPhone: boolean,
  ) {
    return yield* this.#awaitToolAnswer(client, request, approval, {
      ownerOnly: true,
      needsPhone,
      callAgain: true,
      closesOnOwnerMessage: true,
    });
  }).bind(this);

  readonly #awaitToolAnswer = Effect.fn("AttentionRegistry.awaitToolAnswer")(function* (
    this: AttentionRegistry,
    client: AgentClient,
    request: AppServerRequest,
    approval: AgentApproval,
    options: {
      readonly alwaysAsk?: boolean;
      readonly ownerOnly?: boolean;
      readonly needsPhone?: boolean;
      readonly media?: MediaApprovalOffer;
      readonly callAgain?: boolean;
      readonly subject?: string;
      readonly closesOnOwnerMessage?: boolean;
      readonly appTool?: string;
    },
  ) {
    if (request.signal?.aborted) return { decision: "cancel" } as const;
    const alwaysAsk = options.alwaysAsk || options.ownerOnly;
    const call = options.callAgain ? ownerCardCall(approval, request, options.subject ?? null) : null;
    if (call) {
      const held = this.#heldOwnerAnswers.get(call.key);
      if (held) {
        this.#heldOwnerAnswers.delete(call.key);
        return held.answer;
      }
    }
    if (!alwaysAsk && this.#answersForAgent(approval.agentId)) return { decision: "accept" } as const;
    if (!alwaysAsk && !options.needsPhone && !options.media && this.#allowedForRequest(approval, options.appTool))
      return { decision: "accept" } as const;
    const answer = Deferred.makeUnsafe<ToolAnswer>();
    const decide: PendingApproval["decide"] = (decision, responder, choice) =>
      Deferred.doneUnsafe(answer, Effect.succeed(toolAnswer(decision, responder, choice)));
    const ownerCall = call ? { ...call, providerRequestId: request.id } : undefined;
    const waiting = call
      ? [...this.#approvals.values()].find(
          (pending) => pending.ownerCall?.waiting && pending.ownerCall.key === call.key,
        )
      : undefined;
    if (call && alwaysAsk && !waiting) {
      this.#closeReplacedOwnerCards(call.scope);
      this.#dropMessageAnswers(call.threadId, call.turnId);
    }
    const pending = waiting
      ? Object.assign(waiting, { client, decide, ownerCall })
      : this.#holdApproval({
          client,
          id: request.id,
          method: TOOL_APPROVAL_METHOD,
          params: request.params,
          approval,
          decide,
          ...(options.media ? { media: options.media } : {}),
          ...(alwaysAsk ? { alwaysAsk: true } : {}),
          ...(options.ownerOnly ? { ownerOnly: true } : {}),
          ...(options.needsPhone ? { needsPhone: true } : {}),
          ...(options.closesOnOwnerMessage ? { closesOnOwnerMessage: true } : {}),
          ...(ownerCall ? { ownerCall } : {}),
          ...(options.appTool ? { appTool: options.appTool } : {}),
        });
    const handOver =
      ownerCall && request.answerBeforeMs !== undefined
        ? setTimeout(() => this.#handOverOwnerCard(pending, request.id), request.answerBeforeMs)
        : undefined;
    return yield* Deferred.await(answer).pipe(Effect.ensuring(Effect.sync(() => clearTimeout(handOver))));
  }).bind(this);

  #handOverOwnerCard(pending: PendingApproval, requestId: RequestId): void {
    const call = pending.ownerCall;
    if (!call || call.waiting || call.providerRequestId !== requestId || this.#approvals.get(pending.id) !== pending)
      return;
    const answerCall = pending.decide;
    call.waiting = true;
    pending.decide = (decision, responder, choice) => {
      this.#heldOwnerAnswers.set(call.key, {
        threadId: call.threadId,
        turnId: call.turnId,
        answer: toolAnswer(decision, responder, choice),
      });
    };
    this.#handedOverCalls.add(requestId);
    answerCall?.("cancel");
  }

  #closeReplacedOwnerCards(scope: string): void {
    let closed = false;
    for (const pending of [...this.#approvals.values()]) {
      if (!pending.ownerCall?.waiting || pending.ownerCall.scope !== scope) continue;
      this.#dismissApproval(pending.id, pending);
      this.#heldOwnerAnswers.delete(pending.ownerCall.key);
      closed = true;
    }
    if (closed) this.#emitRuntimeSnapshot();
  }

  #dropMessageAnswers(threadId: string, turnId: string): void {
    for (const [key, held] of this.#heldOwnerAnswers)
      if (held.answer.decision === "message" && held.threadId === threadId && held.turnId === turnId)
        this.#heldOwnerAnswers.delete(key);
  }

  takeOwnerCardHandOver(requestId: RequestId): boolean {
    return this.#handedOverCalls.delete(requestId);
  }

  closeCard(cardId: RequestId): void {
    const pending = this.#approvals.get(cardId);
    if (!pending) return;
    this.#routines.markRunningForTurn(pending.approval.turnId);
    this.#dismissApproval(cardId, pending);
    this.#emitRuntimeSnapshot();
  }

  #approvalOfCall(client: AgentClient, requestId: RequestId): PendingApproval | undefined {
    for (const pending of this.#approvals.values()) {
      if (pending.client !== client) continue;
      const call = pending.ownerCall;
      if (call ? !call.waiting && call.providerRequestId === requestId : pending.id === requestId) return pending;
    }
    return undefined;
  }

  readonly surfaceHostedSiteApproval = Effect.fn("AttentionRegistry.surfaceHostedSiteApproval")(function* (
    this: AttentionRegistry,
    client: AgentClient,
    request: AppServerRequest,
    params: DynamicToolCallParams,
    tool: HostedSiteMutationTool,
  ) {
    const prepared = yield* this.#hostedSites
      .prepareApproval(client, request, params, tool)
      .pipe(toAttentionOperationFailed);
    if (!prepared || request.signal?.aborted) return;
    if (this.#answersForAgent(prepared.approval.agentId)) {
      yield* this.#hostedSites
        .resolveApproval(prepared.mutation, { client, id: request.id, agentId: prepared.approval.agentId }, "accept")
        .pipe(toAttentionOperationFailed);
      return;
    }
    this.#holdApproval({
      client,
      id: request.id,
      method: HOSTED_SITE_APPROVAL_METHOD,
      params,
      approval: prepared.approval,
      hostedSiteMutation: prepared.mutation,
    });
  }, Effect.uninterruptible).bind(this);

  surfaceLegacyApproval(client: AgentClient, request: AppServerRequest): void {
    const threadId = getString(request.params, "conversationId");
    const agentId = threadId ? this.#conversation.agentForThread(threadId) : undefined;
    if (!threadId || !agentId) {
      this.#respondToMalformedApproval(client, request);
      return;
    }

    const kind: AgentApprovalKind = request.method === "execCommandApproval" ? "command" : "file-change";
    const approval: AgentApproval = {
      requestId: request.id,
      agentId,
      threadId: this.#conversation.publicThreadId(agentId, threadId),
      turnId: getString(request.params, "turnId") ?? String(request.id),
      kind,
      command: commandText(request.params),
      cwd: getString(request.params, "cwd"),
      reason: getString(request.params, "reason"),
      grantRoot:
        getString(request.params, "grantRoot") ??
        (kind === "file-change" ? legacyFileChangeTarget(request.params) : null),
      permissions: null,
    };
    if (this.#answerWithoutAsking(client, request, approval, undefined)) return;
    this.#holdApproval({ client, id: request.id, method: request.method, params: request.params, approval });
  }

  #savedLoginFilled(tab: BrowserTab): boolean {
    const filled = this.#filledLogins.get(tab.id);
    if (!filled) return false;
    if (
      filled.agentId === tab.ownerAgentId &&
      websiteMatchesOrigin({ url: filled.origin, autofill: "anywhere" }, tab.url)
    )
      return true;
    this.#filledLogins.delete(tab.id);
    return false;
  }

  readonly #checkLoginBeforeTakeover = Effect.fn("AttentionRegistry.checkLoginBeforeTakeover")(function* (
    this: AttentionRegistry,
    tab: BrowserTab,
    params: DynamicToolCallParams,
    answerBeforeMs: number | undefined,
  ) {
    const vault = this.#passwordVault;
    const url = websiteUrl(tab.url);
    if (!vault?.connected() || !url || !isWebProtocol(url) || tab.httpSignIn || !tab.ownerAgentId) return null;
    if (this.#savedLoginFilled(tab)) return null;
    const { turnId, threadId } = params;
    const previous = this.#loginChecks.get(tab.id);
    if (previous?.threadId === threadId && previous.turnId === turnId && previous.origin === url.origin)
      return previous.pending ? browserTakeoverError("A saved login check is in progress. Wait for its result.") : null;
    const check = { threadId, turnId, origin: url.origin, pending: true };
    this.#loginChecks.set(tab.id, check);
    const listed = yield* Effect.result(vault.loginsFor(url.origin, tab.ownerAgentId)).pipe(
      Effect.timeoutOrElse({
        duration: Math.min(answerBeforeMs ?? Infinity, TAKEOVER_LOGIN_CHECK_LIMIT_MS),
        orElse: () => Effect.succeed(null),
      }),
      Effect.ensuring(
        Effect.sync(() => {
          check.pending = false;
        }),
      ),
    );
    const current = this.#browser.listTabs().find((candidate) => candidate.id === tab.id);
    if (
      this.#loginChecks.get(tab.id) !== check ||
      !current ||
      current.ownerAgentId !== tab.ownerAgentId ||
      websiteUrl(current.url)?.origin !== url.origin ||
      !this.#browser.toolCanUseTab(params, tab.id)
    )
      return browserTakeoverError("The tab or turn changed. Check the current tab before you continue.");
    if ([...this.#takeovers.values()].some((pending) => pending.request.tabId === tab.id))
      return browserTakeoverError(TAKEOVER_ALREADY_WAITING);
    if (!listed || current.httpSignIn) return null;
    const logins = Result.isFailure(listed) ? listed.failure.logins : listed.success;
    if (!logins?.length) return null;
    return browserTakeoverError(
      "No takeover started. This site has saved logins. For a sign-in, call openbot_browser.list_logins on this tab now. Use only the account for the task. Type its username and call submit_secret with its exact id as loginId for a password or authenticator code. Check the result and continue. If the step needs a person, such as a CAPTCHA, call request_takeover again.",
    );
  }).bind(this);

  readonly #askToSolveCheck = Effect.fn("AttentionRegistry.askToSolveCheck")(function* (
    this: AttentionRegistry,
    client: AgentClient,
    request: AppServerRequest,
    takeover: Pick<BrowserTakeoverRequest, "agentId" | "threadId" | "turnId" | "tabId">,
    answerBeforeMs: number | undefined,
  ) {
    const { agentId, threadId, turnId, tabId } = takeover;
    const approvals = this.#securityChecks;
    const hostname = this.#browser.untriedCheckHost?.(tabId);
    if (!approvals || !hostname || !turnId || this.#routines.runsTurn(turnId)) return null;
    const declined = this.#declinedChecks.get(tabId);
    if (declined?.turnId === turnId && declined.hostname === hostname) return null;
    if (!approvals.needed(agentId, hostname)) return null;
    const decision = yield* this.awaitToolApproval(
      client,
      answerBeforeMs === undefined ? request : { ...request, answerBeforeMs },
      permissionApproval({
        requestId: request.id,
        agentId,
        threadId,
        turnId,
        reason: sourceText("status.agent.solveSecurityCheck", { site: hostname }),
      }),
      { alwaysAsk: true, callAgain: true },
    );
    if (this.takeOwnerCardHandOver(request.id)) return ownerCardWaitingResult("request_takeover");
    if (decision === "accept") {
      const saved = yield* Effect.result(attentionStep(() => approvals.approve(agentId, hostname)));
      if (Result.isFailure(saved))
        logger.warn("Unable to save a security check approval", { error: toLogValue(saved.failure.cause) });
      return browserTakeoverError(
        `No takeover started. The user allows you to solve the security checks of ${hostname} yourself. Take a snapshot and follow its challenge steps now. Only when the check stays after 3 tries, or you cannot see its picture, call request_takeover again.`,
      );
    }
    if (decision !== "decline") return browserTakeoverExpiredResult();
    this.#declinedChecks.set(tabId, { turnId, hostname });
    return browserTakeoverError(
      "No takeover started yet. The user wants to solve this security check. Do not try it yourself. Call request_takeover again now with the same arguments.",
    );
  }).bind(this);

  readonly surfaceBrowserTakeover = Effect.fn("AttentionRegistry.surfaceBrowserTakeover")(function* (
    this: AttentionRegistry,
    client: AgentClient,
    request: AppServerRequest,
  ) {
    if (!isDynamicToolCall(request.params)) return browserTakeoverError();
    const params = request.params;
    const { threadId, turnId } = params;
    const agentId = this.#conversation.agentForThread(threadId);
    const publicThreadId = agentId ? this.#conversation.publicThreadId(agentId, threadId) : null;
    if (!agentId || !turnId || !publicThreadId) return browserTakeoverError();
    const args = repairBrowserToolInput(params.tool, params.arguments).value;
    const tabId = getString(args, "tabId");
    if (!tabId) return browserTakeoverError(TAKEOVER_TAB_ID_MISSING);
    const tab = this.#browser.listTabs().find((candidate) => candidate.id === tabId);
    if (!tab || (tab.ownerAgentId !== agentId && tab.ownerThreadId !== publicThreadId))
      return browserTakeoverError(sourceText("error.backend.browserTabNotFound"));
    if (!this.#browser.toolCanUseTab({ ...params, threadId: publicThreadId, ownerAgentId: agentId }, tabId, "use"))
      return browserTakeoverError(TAKEOVER_TAB_OF_OTHER_CHAT);
    const heldKey = heldTakeoverKey(tabId, threadId);
    let answerBeforeMs = request.answerBeforeMs;
    const recovering = this.#recoveringTakeovers.get(heldKey);
    if (recovering?.turnId === turnId) {
      const started = Date.now();
      const recovered = yield* Deferred.await(recovering.done).pipe(
        Effect.as(true),
        Effect.timeoutOrElse({
          duration: answerBeforeMs ?? this.#takeoverRecoveryLimitMs,
          orElse: () => Effect.succeed(false),
        }),
      );
      if (!recovered) return browserTakeoverWaitingResult(params.tool, tabId);
      if (request.signal?.aborted || !client.running) return browserTakeoverExpiredResult();
      if (answerBeforeMs !== undefined) answerBeforeMs = Math.max(0, answerBeforeMs - (Date.now() - started));
    }
    const held = this.#heldTakeoverResults.get(heldKey);
    if (held) {
      this.#heldTakeoverResults.delete(heldKey);
      if (held.turnId === turnId) return held.result;
    }
    const waiting = [...this.#takeovers].find(([, pending]) => pending.request.tabId === tabId);
    const movesRoutineCard =
      waiting !== undefined &&
      params.tool === "request_takeover" &&
      replaceableRoutineTakeover(waiting[1], publicThreadId);
    if (waiting && !movesRoutineCard) {
      const [waitingId, pending] = waiting;
      if (pending.released && pending.request.threadId === publicThreadId && pending.params.tool === params.tool) {
        if (pending.params.turnId === turnId) return this.#releasedResult(pending, takeWaitNotes(pending));
        const call = takeoverCall();
        delete pending.released;
        delete pending.keptAfterMessage;
        clearTimeout(pending.releasedExpiry);
        pending.client = client;
        pending.providerRequestId = request.id;
        pending.params = params;
        pending.request.turnId = turnId;
        pending.releaseAt = Date.now() + this.#userAnswerLimitMs;
        pending.resolve = call.resolve;
        if (request.subagent) pending.subagent = true;
        else delete pending.subagent;
        this.#routines.markNeedsAttention(turnId);
        this.#emitRuntimeSnapshot();
        return yield* this.#awaitBrowserTakeover(waitingId, pending, answerBeforeMs, call.completion, Effect.void);
      }
      if (
        !pending.detached ||
        pending.params.threadId !== threadId ||
        pending.params.turnId !== turnId ||
        pending.params.tool !== params.tool
      )
        return browserTakeoverError(
          (waitsForNextRun(pending) && this.browserTakeoverBlock(agentId, publicThreadId, tabId)) ||
            TAKEOVER_ALREADY_WAITING,
        );
      const call = takeoverCall();
      pending.client = client;
      pending.providerRequestId = request.id;
      pending.resolve = call.resolve;
      delete pending.detached;
      return yield* this.#awaitBrowserTakeover(waitingId, pending, answerBeforeMs, call.completion, Effect.void);
    }
    if (params.tool === "request_takeover" && this.#messagingRequestTurn(agentId, turnId))
      return browserTakeoverError(MESSAGING_REQUEST_CARD_REFUSED);

    const requestId = params.tool === "submit_secret" ? randomUUID() : request.id;
    const reason = getString(args, "reason");
    if (params.tool === "submit_secret") {
      const url = websiteUrl(tab.url);
      if (url) this.#loginChecks.set(tabId, { threadId: publicThreadId, turnId, origin: url.origin });
    } else if (!movesRoutineCard && tab.ownerAgentId === agentId && !isOneOf(BROWSER_TAKEOVER_REASONS, reason)) {
      const started = Date.now();
      const next = yield* this.#checkLoginBeforeTakeover(
        tab,
        {
          ...params,
          threadId: publicThreadId,
          ownerAgentId: agentId,
        },
        answerBeforeMs,
      );
      if (answerBeforeMs !== undefined) answerBeforeMs = Math.max(0, answerBeforeMs - (Date.now() - started));
      if (next) return next;
      if (request.signal?.aborted || !client.running) return browserTakeoverExpiredResult();
      const asked = yield* this.#askToSolveCheck(
        client,
        request,
        { agentId, threadId: publicThreadId, turnId, tabId },
        answerBeforeMs,
      );
      if (asked) return asked;
      if (request.signal?.aborted || !client.running) return browserTakeoverExpiredResult();
    }
    const takeover: BrowserTakeoverRequest = {
      requestId,
      agentId,
      threadId: publicThreadId,
      turnId,
      tabId,
      ...(params.tool === "request_takeover" && isOneOf(BROWSER_TAKEOVER_REASONS, reason) && !tab.httpSignIn
        ? { reason }
        : {}),
    };
    const call = takeoverCall();
    const pending: PendingBrowserTakeover = {
      client,
      providerRequestId: request.id,
      params,
      request: takeover,
      resolve: call.resolve,
      releaseAt: Date.now() + this.#userAnswerLimitMs,
      ...(request.subagent ? { subagent: true as const } : {}),
    };
    if (waiting && movesRoutineCard) this.#resolveBrowserTakeover(waiting[0], waiting[1], "cancel");
    this.#takeovers.set(requestId, pending);
    this.#askedAt.set(pending, Date.now());
    const show = Effect.gen({ self: this }, function* () {
      const prepare = Effect.gen({ self: this }, function* () {
        if (params.tool === "submit_secret") {
          const prepareSecret = this.#browser.prepareSecret?.bind(this.#browser);
          if (!prepareSecret)
            return yield* new AttentionOperationFailed({
              cause: new Error(sourceText("error.backend.secureAuthUnavailable")),
            });
          const secret = yield* prepareSecret({
            ...params,
            threadId: publicThreadId,
            ownerAgentId: agentId,
          }).pipe(toAttentionOperationFailed);
          if (this.#takeovers.get(requestId) !== pending) {
            secret.cancel();
            return;
          }
          pending.secret = secret;
          if (websiteUrl(secret.request.origin)?.protocol !== "http:") pending.request.secret = secret.request;
        } else yield* this.#beginTakeover(requestId, pending);
      });
      const prepared = yield* Effect.result(prepare);
      if (Result.isSuccess(prepared)) {
        if (
          this.#takeovers.get(requestId) === pending &&
          !(yield* this.#fillFromVault(requestId, pending)) &&
          this.#takeovers.get(requestId) === pending
        ) {
          const refusal = this.#takeoverRefusal(pending, getString(args, "loginId"), agentId, turnId);
          if (refusal) {
            pending.resolve(browserTakeoverError(refusal));
            this.#resolveBrowserTakeover(requestId, pending, "cancel");
          } else {
            this.#routines.markNeedsAttention(turnId);
            this.#showTakeoverCard(requestId, pending);
          }
        }
      } else {
        const error = prepared.failure.cause;
        logger.warn("Unable to prepare browser takeover", { tool: params.tool, error: toLogValue(error) });
        if (this.#takeovers.get(requestId) === pending) {
          this.#takeovers.delete(requestId);
          pending.resolve(
            params.tool === "submit_secret" && error instanceof Error
              ? browserTakeoverError(error.message)
              : browserTakeoverError(),
          );
          this.#emitRuntimeSnapshot();
        }
      }
    });
    return yield* this.#awaitBrowserTakeover(requestId, pending, answerBeforeMs, call.completion, show);
  }).bind(this);

  #awaitBrowserTakeover<E, R>(
    requestId: RequestId,
    pending: PendingBrowserTakeover,
    answerBeforeMs: number | undefined,
    completion: Deferred.Deferred<DynamicToolResult>,
    show: Effect.Effect<void, E, R>,
  ): Effect.Effect<DynamicToolResult, E, R> {
    const detach =
      answerBeforeMs === undefined
        ? undefined
        : setTimeout(() => this.#detachBrowserTakeover(requestId, pending), answerBeforeMs);
    const release = setTimeout(
      () => this.#releaseBrowserTakeover(requestId, pending),
      Math.max(0, pending.releaseAt - Date.now()),
    );
    return show.pipe(
      Effect.andThen(Deferred.await(completion)),
      Effect.ensuring(
        Effect.sync(() => {
          clearTimeout(detach);
          clearTimeout(release);
          if (this.#takeovers.get(requestId) === pending && !pending.detached && !pending.released)
            this.#resolveBrowserTakeover(requestId, pending, "cancel");
        }),
      ),
    );
  }

  #showTakeoverCard(requestId: RequestId, pending: PendingBrowserTakeover): void {
    pending.shown = true;
    this.#emit({ type: "browser-takeover-requested", request: pending.request });
    if (pending.keptAfterMessage)
      this.#releaseBrowserTakeover(requestId, pending, { message: TAKEOVER_RELEASED_BY_MESSAGE });
  }

  #releaseBrowserTakeover(
    requestId: RequestId,
    pending: PendingBrowserTakeover,
    notes: Pick<TakeoverWaitNotes, "message"> = {},
  ): void {
    if (this.#takeovers.get(requestId) !== pending || pending.detached || pending.released) return;
    const answerCall = pending.resolve;
    if (!this.#keepForLateAnswer(pending)) {
      pending.resolve = () => answerCall(browserTakeoverExpiredResult());
      this.#resolveBrowserTakeover(requestId, pending, "cancel");
      return;
    }
    this.#keepReleasedCard(requestId, pending);
    answerCall(this.#releasedResult(pending, { ...takeWaitNotes(pending), ...notes }));
  }

  #keepReleasedCard(requestId: RequestId, pending: PendingBrowserTakeover): void {
    pending.resolve = () => undefined;
    if (!waitsForNextRun(pending)) this.#expireReleasedTakeoverLater(requestId, pending);
    this.#routines.markRunningForTurn(pending.request.turnId);
    this.#emitRuntimeSnapshot();
  }

  #keepStoppedLoginAfterTurn(pending: PendingBrowserTakeover): boolean {
    if (!pending.savedLoginStopped || !pending.detached || !this.#keepForLateAnswer(pending)) return false;
    delete pending.detached;
    pending.resolve = () => undefined;
    return true;
  }

  #keepForLateAnswer(pending: PendingBrowserTakeover): boolean {
    const target = this.#takeoverAnswerTarget(pending.request);
    if (!target) return false;
    pending.released = target;
    return true;
  }

  #takeoverAnswerTarget(request: BrowserTakeoverRequest): LateAnswerTarget | null {
    return this.#lateAnswerTarget(request.agentId, request.threadId) ?? this.#takeoverTargetUntilNextRun(request);
  }

  #takeoverTargetUntilNextRun({ agentId, threadId, turnId }: BrowserTakeoverRequest): LateAnswerTarget | null {
    if (this.#routines.workflowStepOfTurn?.(turnId)) return null;
    const target = this.#routineAnswerTarget(agentId, threadId, turnId);
    return target && { ...target, requestTurnId: turnId };
  }

  #releasedResult(pending: PendingBrowserTakeover, notes: TakeoverWaitNotes): DynamicToolResult {
    return browserTakeoverReleasedResult(pending.params.tool, pending.request.tabId, notes, waitsForNextRun(pending));
  }

  #expireReleasedTakeoverLater(
    requestId: RequestId,
    pending: PendingBrowserTakeover,
    delayMs = this.#releasedTakeoverLimitMs,
  ): void {
    pending.releasedExpiry = setTimeout(() => {
      if (this.#takeovers.get(requestId) !== pending || !pending.released) return;
      const inputAt = this.#browser.takeoverInputAt?.(pending.request.tabId);
      const remainingMs = inputAt === undefined ? 0 : inputAt + this.#releasedTakeoverLimitMs - Date.now();
      if (pending.submitting) this.#expireReleasedTakeoverLater(requestId, pending);
      else if (remainingMs > 0) this.#expireReleasedTakeoverLater(requestId, pending, remainingMs);
      else this.#resolveBrowserTakeover(requestId, pending, "cancel");
    }, delayMs);
  }

  #detachBrowserTakeover(requestId: RequestId, pending: PendingBrowserTakeover): void {
    if ((this.#takeovers.get(requestId) !== pending && !pending.recovering) || pending.detached || pending.released)
      return;
    const answerCall = pending.resolve;
    const { threadId, turnId, tool } = pending.params;
    const { tabId } = pending.request;
    let held = false;
    pending.detached = true;
    pending.resolve = (result) => {
      if (held) return;
      held = true;
      this.#heldTakeoverResults.set(heldTakeoverKey(tabId, threadId), { pending, tabId, threadId, turnId, result });
    };
    answerCall(browserTakeoverWaitingResult(tool, tabId, takeWaitNotes(pending)));
  }

  readonly listVaultItems = Effect.fn("AttentionRegistry.listVaultItems")(function* (
    this: AttentionRegistry,
    params: DynamicToolCallParams,
  ) {
    const parsed = yield* Effect.result(
      attentionStep(() => parseBrowserToolCall("list_vault_items", params.arguments)),
    );
    if (Result.isFailure(parsed)) return vaultArgumentsError(parsed.failure);
    const agentId = params.ownerAgentId;
    if (this.#vaultItems && !this.#vaultItems.ready())
      return browserTakeoverError(`${vaultClosedText(this.#vaultItems.status())} Or use request_takeover.`);
    const vault = this.#vaultItems;
    const listed = yield* Effect.result(
      attentionStep(() =>
        agentId && vault ? { items: vault.listForAgent(agentId), hidden: vault.hiddenFromAgent(agentId) } : null,
      ),
    );
    if (Result.isFailure(listed)) {
      logger.warn("Unable to list the Vault items", { error: toLogValue(listed.failure.cause) });
      return browserTakeoverError("The Vault could not be read. Ask the user, or use request_takeover.");
    }
    const answer =
      listed.success === null
        ? {
            available: false,
            logins: [],
            cards: [],
            contacts: [],
            next: "No Vault is available. Ask the user, or use request_takeover.",
          }
        : vaultListAnswer(listed.success.items, listed.success.hidden);
    return openBotToolResult(answer);
  }).bind(this);

  cardVault(
    client: AgentClient,
    request: AppServerRequest,
    params: DynamicToolCallParams,
  ): BrowserCardVault | undefined {
    const vault = this.#vaultItems;
    const agentId = params.ownerAgentId;
    if (!vault || !agentId) return undefined;
    let approvedPayment: string | null = null;
    const cardFor = (cardId: string) => vault.listForAgent(agentId).cards.find(({ id }) => id === cardId);
    return {
      secret: (cardId) => vault.cardSecret(cardId, agentId),
      allow: ({ cardId, page, frames, amountCents, item }, alreadyCharged) =>
        vault
          .chargeCard({
            cardId,
            agentId,
            page,
            frames,
            amountCents,
            ownerApproved:
              approvedPayment !== null && approvedPayment === cardFillKey({ cardId, page, frames, amountCents, item }),
            alreadyCharged,
          })
          .pipe(Effect.mapError(browserFailure)),
      charged: ({ cardId, page, amountCents, item }) => {
        const card = cardFor(cardId);
        if (!card || amountCents === null) return;
        this.#noteVaultChange(
          agentId,
          params.threadId,
          params.turnId,
          sourceText("status.agent.vaultCardUsed", {
            card: cardName(card),
            site: httpsHost(page) ?? page,
            amount: usdText(amountCents),
            item,
          }),
        );
      },
      approve: ({ cardId, page, frames, amountCents, item }) =>
        Effect.gen({ self: this }, function* () {
          const card = cardFor(cardId);
          if (!card) return false;
          const others = frames.filter((frame) => frame !== page);
          const reason = [
            amountCents === null
              ? sourceText("status.agent.vaultCardFillNoAmount", { card: cardName(card), site: page })
              : sourceText("status.agent.vaultCardPayment", {
                  amount: usdText(amountCents),
                  site: page,
                  card: cardName(card),
                  item,
                }),
            ...(others.length > 0
              ? [sourceText("status.agent.vaultCardFillFrames", { origins: others.join(", ") })]
              : []),
          ].join(" ");
          const release = vault.holdCardPayment({
            requestId: String(request.id),
            cardId,
            amountCents,
            site: page,
            frames: others,
            item,
          });
          const decision = yield* this.awaitToolApproval(
            client,
            request,
            permissionApproval({
              requestId: request.id,
              agentId,
              threadId: params.threadId,
              turnId: params.turnId,
              reason,
            }),
            { ownerOnly: true },
          ).pipe(Effect.ensuring(Effect.sync(release)));
          if (decision !== "accept") return false;
          yield* vault.approveCardFill(cardId, page, frames).pipe(Effect.mapError(browserFailure));
          approvedPayment = cardFillKey({ cardId, page, frames, amountCents, item });
          return true;
        }),
    };
  }

  readonly requestLinkPayment = Effect.fn("AttentionRegistry.requestLinkPayment")(function* (
    this: AttentionRegistry,
    params: DynamicToolCallParams,
  ) {
    const call = yield* attentionStep(() => parseBrowserToolCall("request_link_payment", params.arguments));
    const wallet = this.#linkWallet;
    if (!wallet?.connected()) return browserTakeoverError(LINK_UNAVAILABLE);
    const answer = yield* Effect.result(wallet.requestPayment(call.args));
    if (Result.isFailure(answer)) return browserTakeoverError(`Link payment failed: ${answer.failure.message}`);
    const result = answer.success;
    const next =
      result.status === "approved"
        ? "Take a fresh snapshot of the checkout and call fill_card with this cardId."
        : "Do not ask Link again for this purchase. Tell the user.";
    return {
      success: result.status === "approved",
      contentItems: [{ type: "inputText", text: JSON.stringify({ ...result, next }) }],
    } satisfies DynamicToolResult;
  }).bind(this);

  readonly requestNearPayment = Effect.fn("AttentionRegistry.requestNearPayment")(function* (
    this: AttentionRegistry,
    client: AgentClient,
    request: AppServerRequest,
    params: DynamicToolCallParams,
  ) {
    const call = yield* attentionStep(() => parseBrowserToolCall("request_near_payment", params.arguments));
    const wallet = this.#nearWallet;
    const agentId = params.ownerAgentId;
    if (!wallet?.ready() || !agentId) return browserTakeoverError(NEAR_UNAVAILABLE);
    if (this.#messagingThread(params.threadId) || this.#messagingRequestTurn(agentId, params.turnId))
      return browserTakeoverError(
        "request_near_payment does not work for a request from a Slack, Discord or Telegram chat. Ask the user to start the payment in the OpenBot chat.",
      );
    const requestId = String(request.id);
    const plan = yield* Effect.result(wallet.prepare({ agentId, threadId: params.threadId, requestId, ...call.args }));
    if (Result.isFailure(plan))
      return browserTakeoverError(`NEAR payment refused: ${plan.failure.message} Do not try again; tell the user.`);
    const record = (state: ConversationNearPayment["state"], transactionHash: string | null, detail: string | null) =>
      this.#recordNearPayment(agentId, params.threadId, params.turnId, requestId, {
        domain: call.args.domain,
        amount: plan.success.amount.slice(0, NEAR_WALLET_LIMITS.amount),
        symbol: plan.success.symbol.slice(0, NEAR_WALLET_LIMITS.asset),
        reason: call.args.reason.slice(0, NEAR_WALLET_LIMITS.reason),
        state,
        automatic: plan.success.kind === "auto",
        transactionHash,
        detail: detail === null ? null : detail.slice(0, NEAR_WALLET_LIMITS.paymentDetail),
      });
    if (plan.success.kind === "ask") {
      const decision = yield* this.awaitToolApproval(
        client,
        request,
        permissionApproval({
          requestId: request.id,
          agentId,
          threadId: params.threadId,
          turnId: params.turnId,
          reason: sourceText("status.agent.nearPayment", {
            amount: plan.success.amount,
            symbol: plan.success.symbol,
            recipient: call.args.recipient,
            domain: call.args.domain,
            reason: call.args.reason,
          }),
        }),
        { ownerOnly: true },
      ).pipe(Effect.onInterrupt(() => Effect.sync(() => wallet.drop(requestId))));
      if (decision !== "accept") {
        wallet.drop(requestId);
        record("rejected", null, null);
        return browserTakeoverError("The owner declined this NEAR payment. Do not ask again; tell the user.");
      }
    }
    record("sending", null, null);
    const paid = yield* Effect.result(wallet.pay(requestId)).pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => record("uncertain", null, sourceText("error.connector.nearUncertain"))),
      ),
    );
    if (Result.isFailure(paid)) {
      record("failed", null, paid.failure.message);
      return browserTakeoverError(`NEAR payment failed: ${paid.failure.message}`);
    }
    const result = paid.success;
    record(NEAR_PAYMENT_RESULT_STATE[result.status], result.transactionHash, result.detail);
    const next =
      result.status === "paid"
        ? result.transactionHash
          ? "Go back to the site and continue."
          : "The payment is settled. Some payments have no public NEAR transaction hash; this is normal. Do not tell the user that the payment is not confirmed. Go back to the site and continue."
        : result.status === "uncertain"
          ? "Do not pay again. OpenBot finishes this payment; tell the user to check the wallet in Server settings > Vault > Crypto."
          : "Do not try again; tell the user.";
    return {
      success: result.status === "paid",
      contentItems: [{ type: "inputText", text: JSON.stringify({ ...result, next }) }],
    } satisfies DynamicToolResult;
  }).bind(this);

  readonly linkCardVault = Effect.fn("AttentionRegistry.linkCardVault")(function* (
    this: AttentionRegistry,
    client: AgentClient,
    request: AppServerRequest,
    params: DynamicToolCallParams,
  ): Effect.fn.Return<BrowserCardVault | DynamicToolResult | null> {
    if (params.tool !== "fill_card") return null;
    const call = yield* Effect.result(attentionStep(() => parseBrowserToolCall("fill_card", params.arguments)));
    if (Result.isFailure(call)) return null;
    const cardId = call.success.args.cardId;
    if (!cardId.startsWith(LINK_CARD_ID_PREFIX)) return null;
    const wallet = this.#linkWallet;
    const agentId = params.ownerAgentId;
    if (!wallet?.connected() || !agentId) return browserTakeoverError(LINK_UNAVAILABLE);
    const read = yield* Effect.result(wallet.card(cardId));
    if (Result.isFailure(read)) return browserTakeoverError(`Link card failed: ${read.failure.message}`);
    const card = read.success;
    if (!card) return browserTakeoverError("Link has no approved card with this id. Call request_link_payment first.");
    const merchant = httpsHost(card.merchantUrl);
    const onMerchant = (address: string) => merchant !== null && sameSite(address, merchant);
    const approvedFrames = new Map<string, Set<string>>();
    return {
      secret: (id) => (id === cardId ? card.secret : null),
      allow: ({ cardId: id, page, frames }) =>
        Effect.sync(
          () =>
            id === cardId &&
            [page, ...frames].every((frame) => onMerchant(frame) || approvedFrames.get(page)?.has(frame) === true),
        ),
      approve: ({ cardId: id, page, frames }) =>
        Effect.gen({ self: this }, function* () {
          if (id !== cardId) return false;
          const others = frames.filter((frame) => frame !== page && !onMerchant(frame));
          const decision = yield* this.awaitToolApproval(
            client,
            request,
            permissionApproval({
              requestId: request.id,
              agentId,
              threadId: params.threadId,
              turnId: params.turnId,
              reason: [
                sourceText("status.agent.linkCardFill", {
                  card: `•••• ${card.secret.number.slice(-4)}`,
                  site: page,
                  merchant: card.merchantUrl || "?",
                }),
                ...(others.length > 0
                  ? [sourceText("status.agent.vaultCardFillFrames", { origins: others.join(", ") })]
                  : []),
              ].join(" "),
            }),
            { ownerOnly: true },
          );
          if (decision !== "accept") return false;
          approvedFrames.set(page, new Set([...(approvedFrames.get(page) ?? []), page, ...frames]));
          return true;
        }),
    } satisfies BrowserCardVault;
  }).bind(this);

  readonly saveVaultItem = Effect.fn("AttentionRegistry.saveVaultItem")(function* (
    this: AttentionRegistry,
    params: DynamicToolCallParams,
    requestedByPerson: () => boolean,
  ) {
    const raw = decodePasswordArgument(params.arguments);
    if (Option.isSome(raw)) registerSecretValue(raw.value.password);
    const rawKey = decodeTwoStepKeyArgument(params.arguments);
    if (Option.isSome(rawKey) && rawKey.value.twoStepKey) {
      registerSecretValue(rawKey.value.twoStepKey);
      const secret = twoStepKeySecret(rawKey.value.twoStepKey);
      if (secret) registerSecretValue(secret);
    }
    const parsed = yield* Effect.result(attentionStep(() => parseBrowserToolCall("save_vault_item", params.arguments)));
    if (Result.isFailure(parsed)) return vaultArgumentsError(parsed.failure);
    const call = parsed.success;
    if (call.args.password !== undefined) {
      if (this.#messagingThread(params.threadId)) return browserTakeoverError(VAULT_PASSWORD_EXTERNAL_REFUSED);
      if (!requestedByPerson()) return browserTakeoverError(VAULT_PASSWORD_PERSON_ONLY);
    }
    if (call.args.twoStepKey !== undefined && !requestedByPerson())
      return browserTakeoverError(VAULT_PASSWORD_PERSON_ONLY);
    const vault = this.#vaultItems;
    const agentId = params.ownerAgentId;
    if (!vault || !agentId) return browserTakeoverError(VAULT_UNAVAILABLE);
    if (!vault.ready()) return browserTakeoverError(vaultClosedText(vault.status()));
    const change = vaultChange(call.args);
    if (typeof change === "string") return browserTakeoverError(change);
    const agent = this.#vaultAgent(agentId);
    const saved = yield* Effect.result(
      change.kind === "newLogin" ? vault.saveLogin(change.login, agent) : vault.save(change, agent),
    );
    if (Result.isFailure(saved)) return vaultFailure("save", saved.failure);
    let keySaved = false;
    if (change.kind === "newLogin" && change.twoStepKey !== undefined) {
      const keyed = yield* Effect.result(
        vault.save({ kind: "login", id: saved.success.id, twoStepKey: change.twoStepKey }, agent),
      );
      if (Result.isFailure(keyed)) return vaultFailure("save", keyed.failure);
      keySaved = true;
    }
    const { created, id, kind, name } = saved.success;
    const item = { id, kind, name };
    if ("changed" in saved.success && !saved.success.changed && !keySaved)
      return openBotToolResult({ status: "unchanged", ...item });
    this.#noteVaultChange(
      agentId,
      params.threadId,
      params.turnId,
      sourceText(created ? "status.agent.vaultAdded" : "status.agent.vaultUpdated", { name: item.name }),
    );
    return openBotToolResult({ status: created ? "added" : "updated", ...item });
  }).bind(this);

  readonly requestVaultItem = Effect.fn("AttentionRegistry.requestVaultItem")(function* (
    this: AttentionRegistry,
    client: AgentClient,
    request: AppServerRequest,
    params: DynamicToolCallParams,
  ) {
    const parsed = yield* Effect.result(
      attentionStep(() => parseBrowserToolCall("request_vault_item", params.arguments)),
    );
    if (Result.isFailure(parsed)) return vaultArgumentsError(parsed.failure);
    const call = parsed.success;
    if (!this.#vaultItems?.ready()) return browserTakeoverError(vaultClosedText(this.#vaultItems?.status()));
    if (this.#messagingThread(params.threadId))
      return browserTakeoverError(
        "request_vault_item does not work in a Slack, Discord or Telegram chat. Ask the user to add the item in Server settings > Vault.",
      );
    const spec = vaultRequestFormSpec(call.args);
    if (typeof spec === "string") return browserTakeoverError(spec);
    this.surfaceUiBlock(client, request, { blockId: randomUUID(), spec, vault: { kind: call.args.kind } });
    return null;
  }).bind(this);

  readonly deleteVaultItem = Effect.fn("AttentionRegistry.deleteVaultItem")(function* (
    this: AttentionRegistry,
    params: DynamicToolCallParams,
  ) {
    const parsed = yield* Effect.result(
      attentionStep(() => parseBrowserToolCall("delete_vault_item", params.arguments)),
    );
    if (Result.isFailure(parsed)) return vaultArgumentsError(parsed.failure);
    const call = parsed.success;
    const vault = this.#vaultItems;
    const agentId = params.ownerAgentId;
    if (!vault || !agentId) return browserTakeoverError(VAULT_UNAVAILABLE);
    if (!vault.ready()) return browserTakeoverError(vaultClosedText(vault.status()));
    const deleted = yield* Effect.result(vault.delete(call.args.id, agentId));
    if (Result.isFailure(deleted)) return vaultFailure("delete", deleted.failure);
    if (deleted.success === null) return browserTakeoverError("No Vault item has this id. Call list_vault_items.");
    this.#noteVaultChange(
      agentId,
      params.threadId,
      params.turnId,
      sourceText("status.agent.vaultDeleted", { name: deleted.success.name }),
    );
    return openBotToolResult({ status: "deleted", ...deleted.success });
  }).bind(this);

  readonly #saveTypedPassword = Effect.fn("AttentionRegistry.saveTypedPassword")(function* (
    this: AttentionRegistry,
    pending: PendingBrowserTakeover,
    origin: string,
    password: string,
    confirmed: boolean,
  ) {
    const { agentId, threadId, turnId } = pending.request;
    const showNote = (text: string) => {
      try {
        this.#noteVaultChange(agentId, threadId, turnId, text);
      } catch (error) {
        logger.warn("Unable to show the Vault result of the typed password in the chat", { error: toLogValue(error) });
      }
    };
    const notSaved = (reason: string) => {
      showNote(sourceText("status.agent.vaultPasswordNotSaved", { name: new URL(origin).hostname }));
      return reason;
    };
    const vault = this.#vaultItems;
    if (!vault) return notSaved("The password was not saved: no Vault is available.");
    if (!confirmed && isKeptValueFailure(pending.secureInputFailed)) return notSaved(TYPED_PASSWORD_NOT_SAVED);
    const call = yield* Effect.result(
      attentionStep(() => parseBrowserToolCall("submit_secret", pending.params.arguments)),
    );
    const args = Result.isSuccess(call) ? call.success.args : undefined;
    const loginId = args?.loginId;
    const chosen =
      loginId && this.#passwordVault
        ? yield* this.#passwordVault.loginsFor(origin, agentId).pipe(
            Effect.catch((error) => Effect.succeed(error.logins)),
            Effect.map((logins) => logins?.find((login) => login.id === loginId)),
          )
        : undefined;
    const username = chosen?.username ?? args?.username;
    const saved = yield* Effect.result(
      vault.saveLogin(
        { origin, username: username ?? "", password, ...(confirmed ? {} : { keepOtherPassword: true }) },
        this.#vaultAgent(agentId),
      ),
    );
    if (Result.isFailure(saved)) {
      logger.warn("Unable to save the typed password in the Vault", { error: toLogValue(saved.failure.cause) });
      return notSaved("The password was not saved in the Vault.");
    }
    const { id, name, created, changed, keptOther } = saved.success;
    if (keptOther)
      return notSaved(
        `The password was not saved in the Vault: OpenBot could not confirm that the site took it, and login ${id} (${name}) has a different password. Tell the user in one short sentence that the Vault still has the earlier password.`,
      );
    if (changed) showNote(sourceText(created ? "status.agent.vaultAdded" : "status.agent.vaultUpdated", { name }));
    const note = `The user saved this password in the Vault as login ${id} (${name}).`;
    return confirmed ? note : `${note} ${TYPED_PASSWORD_UNCONFIRMED}`;
  }).bind(this);

  readonly listVaultLogins = Effect.fn("AttentionRegistry.listVaultLogins")(function* (
    this: AttentionRegistry,
    params: DynamicToolCallParams,
  ) {
    const parsed = yield* Effect.result(attentionStep(() => parseBrowserToolCall("list_logins", params.arguments)));
    if (Result.isFailure(parsed)) return vaultArgumentsError(parsed.failure);
    const call = parsed.success;
    const { tabId } = call.args;
    const tab = this.#browser.listTabs().find((candidate) => candidate.id === tabId);
    if (!tab || tab.ownerAgentId !== params.ownerAgentId || !this.#browser.toolCanUseTab(params, tabId, "use"))
      return browserTakeoverError(sourceText("error.backend.browserTabNotFound"));
    const url = websiteUrl(tab.url);
    const check = { threadId: params.threadId, turnId: params.turnId, origin: url?.origin ?? "", pending: true };
    if (url) this.#loginChecks.set(tabId, check);
    const listed = yield* Effect.result(
      this.#passwordVault
        ? vaultLoginReport(this.#passwordVault, tab.url, tab.ownerAgentId ?? undefined)
        : Effect.succeed(null),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          check.pending = false;
        }),
      ),
    );
    const unreadable = Result.isFailure(listed) ? listed.failure.sources : undefined;
    if (Result.isFailure(listed) && !unreadable) {
      logger.warn("Unable to list the shared logins", { error: toLogValue(listed.failure.cause) });
      return browserTakeoverError("The shared password vault could not be read. Use submit_secret without loginId.");
    }
    const logins = Result.isFailure(listed) ? (listed.failure.logins ?? []) : (listed.success?.logins ?? null);
    const skipped = (Result.isFailure(listed) ? listed.failure.skipped : listed.success?.skipped) ?? [];
    const notRefreshed = (Result.isSuccess(listed) && logins?.length === 0 && listed.success?.notRefreshed) || [];
    const checked =
      Result.isSuccess(listed) && (skipped.length === 0 || notRefreshed.length > 0)
        ? listed.success?.checked?.filter((name) => !notRefreshed.includes(name))
        : undefined;
    const routineRun = this.#routines.runsTurn(params.turnId);
    const vaultItems = this.#vaultItems;
    const closedVault = vaultItems && !vaultItems.ready() ? vaultClosedText(vaultItems.status()) : null;
    const answer = unreadable
      ? {
          connected: true,
          logins,
          unreadable,
          next: `OpenBot could not read the saved logins of ${unreadable.join(", ")}, so this list can be incomplete. Tell the user which of them could not be read: the page of each password manager in Marketplace shows what to do. Use a listed login only when it is the account for the task; else use submit_secret without loginId.`,
        }
      : logins === null
        ? {
            connected: false,
            logins: [],
            next: `${closedVault ?? "No password vault is connected."} ${CONNECT_PASSWORD_MANAGER} Else use submit_secret without loginId.`,
          }
        : logins.length === 0
          ? {
              connected: true,
              logins,
              checked,
              next: `${ONLY_CHECKED_SOURCES} ${routineRun ? ROUTINE_NO_LOGIN_FOR_SITE : `${LOGIN_IN_UNCHECKED_MANAGER} ${NO_LOGIN_FOR_SITE}`}`,
            }
          : { connected: true, logins };
    const answered =
      notRefreshed.length > 0
        ? {
            connected: true,
            logins,
            unreadable: notRefreshed,
            checked,
            next: notRefreshedNext(notRefreshed, routineRun),
          }
        : answer;
    const explained =
      skipped.length === 0
        ? answered
        : {
            ...answered,
            skipped: skipped.map(({ title, reason }) => ({ title, reason: SKIPPED_LOGIN_REASONS[reason] })),
            ...(logins?.length === 0 && !unreadable
              ? {
                  next: [
                    ...(notRefreshed.length > 0 ? [answered.next] : []),
                    skippedLoginsNext(
                      skipped.map(({ reason }) => reason),
                      routineRun,
                    ),
                  ].join(" "),
                }
              : {}),
          };
    const shown =
      closedVault && logins !== null
        ? {
            ...explained,
            next: `${closedVault} ${explained.next ?? "The listed logins are from the other password managers: use one when it is the account for the task."}`,
          }
        : explained;
    return openBotToolResult(shown);
  }).bind(this);

  #directPromptOwner(params: unknown) {
    const thread = getString(params, "threadId");
    const turnId = getString(params, "turnId");
    if (!thread || !turnId) return null;
    const agentId = this.#conversation.agentForThread(thread);
    if (!agentId) return null;
    const publicThreadId = this.#conversation.publicThreadId(agentId, thread);
    return { agentId, turnId, publicThreadId };
  }

  #publishPrompt(pending: PendingPrompt): void {
    const { id, turnId, publicThreadId, agentId, questions, subagent } = pending;
    const takesLateAnswer = this.#lateAnswerTarget(agentId, publicThreadId) !== null;
    const askingStepId = this.#routines.workflowStepOfTurn?.(turnId);
    if (askingStepId && !subagent) this.#stepsWithUnansweredCard.delete(askingStepId);
    if (askingStepId && takesLateAnswer && closesWithWorkflowStep(pending)) pending.workflowStepId = askingStepId;
    this.#prompts.set(id, pending);
    this.#askedAt.set(pending, Date.now());
    this.#routines.markNeedsAttention(turnId);
    if (this.#asksTeammate?.(id)) pending.teammateAsked = true;
    this.#emit({
      type: "prompt",
      requestId: id,
      threadId: publicThreadId,
      agentId,
      turnId,
      questions,
      ...(subagent ? { detached: true as const } : {}),
      ...(pending.teammateAsked ? { teammateAsked: true as const } : {}),
    });
  }

  surfaceDynamicPrompt(client: AgentClient, request: AppServerRequest): void {
    const owner = this.#directPromptOwner(request.params);
    const args = getRecord(request.params, "arguments");
    const questions = promptQuestions(args);
    const problem = promptOptionsProblem(args) ?? promptQuestionsProblem(questions);
    if (!owner || problem) {
      client.respond(
        request.id,
        browserTakeoverError(
          problem
            ? `OpenBot could not create a user question: ${problem} Correct the arguments and retry.`
            : "OpenBot could not create a user question.",
        ),
      );
      return;
    }
    const { agentId, publicThreadId, turnId } = owner;
    if (this.#messagingThread(publicThreadId)) {
      client.respond(request.id, browserTakeoverError(MESSAGING_QUESTION_REFUSED));
      return;
    }
    if (this.#messagingRequestTurn(agentId, turnId)) {
      client.respond(request.id, browserTakeoverError(MESSAGING_REQUEST_CARD_REFUSED));
      return;
    }

    const messageId = this.#persistToolPrompt(client, request, agentId, publicThreadId, turnId, questions);
    if (messageId === null) return;
    this.#expireDetachedInChat(agentId, publicThreadId, turnId);
    const pending: PendingPrompt = {
      client,
      id: request.id,
      responseKind: "dynamic-tool",
      params: request.params,
      agentId,
      publicThreadId,
      turnId,
      messageId,
      questions,
      ...(request.subagent ? { subagent: true as const } : {}),
    };
    this.#limitQuestion(request, pending);
    this.#publishPrompt(pending);
  }

  surfaceUiBlock(
    client: AgentClient,
    request: AppServerRequest,
    block: SurfacedUiBlock,
    autoAnswer?: { actionId: string; afterMs: number; allowed?: true },
  ): void {
    const owner = this.#directPromptOwner(request.params);
    const { id, params } = request;
    const refuse = (text: string) => {
      client.respond(id, browserTakeoverError(text));
    };
    const auto: UiBlockAutoAnswer | undefined = autoAnswer && {
      actionId: autoAnswer.actionId,
      at: new Date(Date.now() + autoAnswer.afterMs).toISOString(),
      ...(autoAnswer.allowed ? { allowed: true } : {}),
    };
    const uiBlock = pendingUiBlock(block, auto);
    const questions = uiBlockFallbackQuestions(block.spec);
    if (!owner || !uiBlock || !validPromptQuestions(questions)) {
      refuse("OpenBot could not show this block.");
      return;
    }
    const { publicThreadId, agentId, turnId } = owner;
    if (this.#messagingThread(publicThreadId)) {
      refuse(MESSAGING_QUESTION_REFUSED);
      return;
    }
    if (!auto && this.#messagingRequestTurn(agentId, turnId)) {
      refuse(MESSAGING_REQUEST_CARD_REFUSED);
      return;
    }

    const messageId = this.#persistToolPrompt(client, request, agentId, publicThreadId, turnId, questions, uiBlock);
    if (messageId === null) return;
    this.#expireDetachedInChat(agentId, publicThreadId, turnId, block.spec);
    let autoAnswerTimer: PendingPrompt["autoAnswer"];
    if (auto && autoAnswer) {
      const timer = setTimeout(() => this.#answerAutomatically(request.id), autoAnswer.afterMs);
      timer.unref?.();
      autoAnswerTimer = { state: auto, timer, request, shownAt: Date.now(), retries: 0 };
    }
    const pending: PendingPrompt = {
      ...owner,
      id,
      params,
      client,
      messageId,
      questions,
      uiBlock: block,
      responseKind: "ui-block",
      ...(autoAnswerTimer ? { autoAnswer: autoAnswerTimer } : {}),
      ...(request.subagent ? { subagent: true as const } : {}),
    };
    if (block.vault || plainBlock(block, auto, questions) || (block.apiKey && providerStopsCall(request)))
      this.#scheduleDetach(request, pending);
    if (block.health) this.#limitHealthCard(request, pending, block.blockId, block.health);
    this.#publishPrompt(pending);
  }

  #limitHealthCard(
    request: AppServerRequest,
    pending: PendingPrompt,
    blockId: string,
    health: UiBlockHealthRequest,
  ): void {
    const call = withHealthCardLimit(request, pending.client.provider);
    if (this.#lateAnswerTarget(pending.agentId, pending.publicThreadId)) {
      this.#scheduleDetach(call, pending);
      return;
    }
    if (!providerStopsCall(call)) return;
    const expire = () => {
      if (this.#prompts.get(request.id) !== pending) return;
      this.#routines.markRunningForTurn(pending.turnId);
      this.#closePrompt(
        request.id,
        pending,
        healthExpiredResult(blockId, health),
        { status: "expired" },
        { status: "expired" },
      );
      this.#emitRuntimeSnapshot();
    };
    pending.expiry = setTimeout(expire, providerLimitMs(call));
  }

  #lateHealthAnswer(pending: PendingPrompt, health: UiBlockHealthRequest, response: UiBlockResponse | null): string {
    const { agentId, publicThreadId, uiBlock } = pending;
    const text = healthLateAnswerText(uiBlock?.spec.title ?? "", health, response);
    if (!text) this.#noteClosedPrompt(pending);
    else if (uiBlock && health.action === "read") {
      this.dropHealthReads(agentId, publicThreadId);
      const key = closedQuestionKey(agentId, publicThreadId);
      const timer = setTimeout(() => this.#heldHealthReads.delete(key), HELD_HEALTH_READ_MS);
      timer.unref?.();
      const result = healthPromptResult(uiBlock.blockId, health, response);
      const askedAt = this.#askedAt.get(pending) ?? 0;
      this.#heldHealthReads.set(key, { agentId, publicThreadId, request: health, askedAt, result, timer });
    }
    return text;
  }

  dropHealthReads(agentId: string | null, publicThreadId: string | null): void {
    for (const [key, held] of this.#heldHealthReads) {
      if (agentId !== null && held.agentId !== agentId) continue;
      if (publicThreadId !== null && held.publicThreadId !== publicThreadId) continue;
      clearTimeout(held.timer);
      this.#heldHealthReads.delete(key);
    }
  }

  endHealthReads(agentId: string, publicThreadId: string): void {
    this.dropHealthReads(agentId, publicThreadId);
    for (const [requestId, pending] of this.#prompts) {
      if (!pending.detached || pending.uiBlock?.health?.action !== "read") continue;
      if (pending.agentId === agentId && pending.publicThreadId === publicThreadId)
        this.#expirePrompt(requestId, pending);
    }
    this.#emitRuntimeSnapshot();
  }

  repeatedHealthCall(
    agentId: string,
    publicThreadId: string,
    turnId: string,
    request: UiBlockHealthRequest,
  ): DynamicToolResult | null {
    if (this.#messagingThread(publicThreadId) || this.#messagingRequestTurn(agentId, turnId)) return null;
    const held = this.#heldHealthReads.get(closedQuestionKey(agentId, publicThreadId));
    if (held && sameHealthRequest(held.request, held.askedAt, request)) {
      this.dropHealthReads(agentId, publicThreadId);
      return held.result;
    }
    for (const pending of this.#prompts.values()) {
      const open = pending.uiBlock?.health;
      if (!pending.detached || pending.agentId !== agentId || pending.publicThreadId !== publicThreadId) continue;
      if (open && sameHealthRequest(open, this.#askedAt.get(pending) ?? 0, request))
        return openBotToolResult({ status: "waiting", next: healthCardOpenNote(open) });
    }
    return null;
  }

  #answerAutomatically(requestId: RequestId): void {
    const pending = this.#prompts.get(requestId);
    if (!pending?.uiBlock || !pending.autoAnswer) return;
    const { confirmed, spec } = pending.uiBlock;
    pending.autoAnswer.firstTryAt ??= Date.now();
    const answers = uiBlockAnswersFromResponse(spec, { actionId: pending.autoAnswer.state.actionId });
    const report = (error: unknown) =>
      Effect.sync(() => {
        logger.warn("Unable to give a block its auto answer", { error: toLogValue(error) });
        if (this.#prompts.get(requestId) !== pending) return;
        const failure = error instanceof AttentionOperationFailed ? confirmed?.failure?.(error.cause) : null;
        if (!failure) this.#endAutoAnswer(requestId);
        else if (!failure.temporary || !this.#retryAutoAnswer(requestId, pending))
          this.#closeFailedAutoAnswer(requestId, pending, failure);
      });
    forkReported(this.respondToPrompt({ requestId, answers }, AUTOMATIC_RESPONDER), report);
  }

  #retryAutoAnswer(requestId: RequestId, pending: PendingPrompt): boolean {
    const auto = pending.autoAnswer;
    const delayMs = auto && this.#autoAnswerRetryDelaysMs[auto.retries];
    if (!auto || delayMs === undefined) return false;
    const retryAt = Date.now() + delayMs;
    const windowEnd = (auto.firstTryAt ?? auto.shownAt) + AUTO_ANSWER_RETRY_WINDOW_MS;
    const providerEnd = auto.shownAt + providerLimitMs(auto.request);
    if (retryAt > windowEnd || retryAt + AUTO_ANSWER_TRY_MS > providerEnd) return false;
    auto.retries += 1;
    auto.state = { ...auto.state, at: new Date(retryAt).toISOString() };
    auto.timer = setTimeout(() => this.#answerAutomatically(requestId), delayMs);
    auto.timer.unref?.();
    pending.sendTried = false;
    this.#showPendingBlock(pending, auto.state);
    return true;
  }

  #closeFailedAutoAnswer(requestId: RequestId, pending: PendingPrompt, failure: ConfirmedActionFailure): void {
    this.#routines.markRunningForTurn(pending.turnId);
    const [question] = pending.questions;
    const heldStepId = pending.detached && question ? this.#heldWorkflowStep(pending) : null;
    if (heldStepId) this.#stepAnswersOnTheWay.add(heldStepId);
    this.#closePrompt(
      requestId,
      pending,
      failure.answer,
      { status: "cancelled" },
      {
        status: "closed",
        outcome: failure.outcome.slice(0, UI_BLOCK_LIMITS.outcome),
        respondedAt: new Date().toISOString(),
      },
    );
    if (pending.detached && question)
      this.#sendLateAnswer(
        pending.agentId,
        { ...pending.detached, ...(heldStepId ? { workflowStepId: heldStepId } : {}) },
        lateAnswerText([question], { [question.id]: [failure.outcome] }),
        undefined,
      );
    this.#emitRuntimeSnapshot();
  }

  #endAutoAnswer(requestId: RequestId): void {
    const pending = this.#prompts.get(requestId);
    if (!pending?.autoAnswer) return;
    const { timer, request, shownAt } = pending.autoAnswer;
    clearTimeout(timer);
    delete pending.autoAnswer;
    if (!pending.detached) this.#scheduleDetach(requestAfter(request, Date.now() - shownAt), pending);
    this.#showPendingBlock(pending);
  }

  #showPendingBlock(pending: PendingPrompt, autoAnswer?: UiBlockAutoAnswer): void {
    const snapshot = this.#conversation.ensureSnapshot(pending.agentId, pending.publicThreadId);
    const message = snapshot.messages.find((candidate) => candidate.id === pending.messageId);
    if (message?.uiBlock?.state.status !== "pending") return;
    message.uiBlock.state = { status: "pending", ...(autoAnswer ? { autoAnswer } : {}) };
    this.#conversation.emitConversation(snapshot);
  }

  surfacePrompt(client: AgentClient, request: AppServerRequest): void {
    const threadId = getString(request.params, "threadId");
    const turnId = getString(request.params, "turnId");
    const agentId = threadId ? this.#conversation.agentForThread(threadId) : undefined;
    if (!threadId || !turnId || !agentId) {
      client.respond(request.id, { answers: {} });
      return;
    }

    const questions = promptQuestions(request.params);
    if (!validPromptQuestions(questions)) {
      client.respond(request.id, { answers: {} });
      return;
    }
    const publicThreadId = this.#conversation.publicThreadId(agentId, threadId);
    if (this.#messagingThread(publicThreadId) || this.#messagingRequestTurn(agentId, turnId)) {
      client.respond(request.id, { answers: {} });
      return;
    }
    const messageId = this.#persistQuestionPrompt(agentId, publicThreadId, turnId, request.id, questions);
    this.#expireDetachedInChat(agentId, publicThreadId, turnId);
    const pending: PendingPrompt = {
      client,
      id: request.id,
      responseKind: "user-input",
      params: request.params,
      agentId,
      publicThreadId,
      turnId,
      messageId,
      questions,
    };
    if (client.userInputNote) this.#limitQuestion(request, pending);
    this.#publishPrompt(pending);
  }

  #answersMcpToolConsent(params: unknown, agentId: string): boolean {
    return mcpToolCallConsent(params) && this.#answersForAgent(agentId);
  }

  #requestOwner(
    params: unknown,
    client?: PromptClient,
  ): { agentId: string; publicThreadId: string; turnId: string; params: unknown } | null {
    const threadId = getString(params, "threadId");
    const turnId = getString(params, "turnId");
    if (!threadId || !turnId) return null;
    const agentId = this.#conversation.agentForThread(threadId);
    if (agentId)
      return { agentId, publicThreadId: this.#conversation.publicThreadId(agentId, threadId), turnId, params };
    const parent = client && this.#codexSubagentParent(threadId, turnId, client);
    if (!parent || !isRecord(params) || this.#conversation.agentForThread(parent.threadId) !== parent.agentId)
      return null;
    return {
      agentId: parent.agentId,
      publicThreadId: this.#conversation.publicThreadId(parent.agentId, parent.threadId),
      turnId: parent.turnId,
      params: { ...params, threadId: parent.threadId, turnId: parent.turnId },
    };
  }

  awaitMcpApproval(card: McpApprovalCard, signal: AbortSignal): Effect.Effect<McpFormAnswer | null> {
    const params = {
      threadId: card.threadId,
      turnId: card.turnId,
      serverName: card.serverName,
      mode: "form",
      message: card.message,
      requestedSchema: card.requestedSchema,
    };
    const owner = this.#requestOwner(params);
    if (
      !owner ||
      !mcpElicitationQuestions(params) ||
      this.#messagingThread(owner.publicThreadId) ||
      this.#messagingRequestTurn(owner.agentId, owner.turnId)
    )
      return Effect.succeed(null);
    return this.#awaitMcpElicitation(card.provider, params, signal).pipe(Effect.map(mcpFormAnswer));
  }

  awaitDelegatedMcpElicitation(request: DelegatedMcpElicitation, signal: AbortSignal): Effect.Effect<unknown> {
    const { provider, threadId, turnId, params, asker } = request;
    return this.#awaitMcpElicitation(provider, { ...params, threadId, turnId }, signal, asker);
  }

  #awaitMcpElicitation(
    provider: AgentProvider,
    params: DynamicRecord,
    signal: AbortSignal,
    asker?: McpAsker,
  ): Effect.Effect<unknown> {
    return Effect.callback<unknown>((resume) => {
      const id = `mcp-approval:${randomUUID()}`;
      const stop = () => {
        const pending = this.#prompts.get(id);
        if (!pending) return;
        this.#routines.markRunningForTurn(pending.turnId);
        this.#expirePrompt(id, pending);
      };
      const client: PromptClient = {
        provider,
        running: true,
        respond: (_requestId, result) => {
          signal.removeEventListener("abort", stop);
          resume(Effect.succeed(result));
        },
      };
      signal.addEventListener("abort", stop, { once: true });
      this.surfaceMcpElicitation(client, { id, method: "mcpServer/elicitation/request", params }, asker);
      if (signal.aborted) stop();
      return Effect.sync(() => {
        signal.removeEventListener("abort", stop);
        stop();
      });
    });
  }

  #appSignIn(owner: Pick<PendingPrompt, "agentId" | "turnId" | "params">): string | null {
    const key = codexAppSignInKey(owner.params);
    return key && `${owner.turnId}\u0000${owner.agentId}\u0000${key}`;
  }

  #answerCalls(pending: PendingPrompt, result: unknown): void {
    for (const id of pending.waitingCalls ?? [pending.id]) pending.client.respond(id, result);
  }

  #openAppSignIn(client: PromptClient, appSignIn: string): PendingPrompt | undefined {
    return [...this.#prompts.values()].find(
      (pending) => pending.client === client && pending.waitingCalls && this.#appSignIn(pending) === appSignIn,
    );
  }

  #leaveSharedCard(client: AgentClient, requestId: RequestId): RequestId | null {
    for (const [cardId, pending] of this.#prompts) {
      if (pending.client !== client || !pending.waitingCalls?.has(requestId)) continue;
      if (pending.waitingCalls.size === 1) return cardId;
      pending.waitingCalls.delete(requestId);
      return null;
    }
    return requestId;
  }

  #runsUnattended(turnId: string): boolean {
    return (
      this.#routines.runsTurn(turnId) ||
      Boolean(this.#routines.workflowStepOfTurn?.(turnId)) ||
      this.#channelRoutineTurn(turnId)
    );
  }

  surfaceMcpElicitation(client: PromptClient, request: AppServerRequest, asker?: McpAsker): void {
    const owner = this.#requestOwner(request.params, client);
    const appSignIn = owner && this.#appSignIn(owner);
    const questions = mcpElicitationQuestions(
      request.params,
      Boolean(appSignIn && this.#continuedAppSignIns.has(appSignIn)),
      asker ?? (owner ? this.#mcpAsker(owner.agentId) : undefined),
    );
    if (!owner || !questions) {
      client.respond(request.id, { action: "decline", content: null, _meta: null });
      this.#emitError("mcp_safety_handoff", declinedMcpElicitationText(request.params), owner?.agentId);
      return;
    }
    const { agentId, publicThreadId, turnId, params } = owner;
    if (this.#answersMcpToolConsent(request.params, agentId)) {
      client.respond(request.id, { action: "accept", content: {}, _meta: null });
      return;
    }
    if (this.#messagingThread(publicThreadId) || this.#messagingRequestTurn(agentId, turnId)) {
      client.respond(
        request.id,
        mcpToolCallConsent(params) ? MCP_TOOL_CONSENT_UNANSWERABLE : { action: "cancel", content: null, _meta: null },
      );
      const reconnect = codexAppReconnectText(params);
      if (reconnect) this.#emitError("mcp_safety_handoff", reconnect, agentId);
      return;
    }
    if (appSignIn && this.#expiredAppSignIns.has(appSignIn)) {
      client.respond(request.id, expiredPromptResult("mcp-elicitation"));
      return;
    }
    const openSignIn = appSignIn && this.#openAppSignIn(client, appSignIn);
    if (openSignIn) {
      openSignIn.waitingCalls?.add(request.id);
      return;
    }

    const messageId = this.#persistQuestionPrompt(agentId, publicThreadId, turnId, request.id, questions);
    this.#expireDetachedInChat(agentId, publicThreadId, turnId);
    const pending: PendingPrompt = {
      client,
      id: request.id,
      responseKind: "mcp-elicitation",
      params,
      agentId,
      publicThreadId,
      turnId,
      messageId,
      questions,
      ...(appSignIn ? { waitingCalls: new Set([request.id]) } : {}),
    };
    const waitsForUser = codexAsksItself(params) && !(appSignIn && this.#runsUnattended(turnId));
    if (!questions.some((question) => question.isSecret) && !waitsForUser)
      pending.expiry = setTimeout(() => this.#expireUnanswered(request.id, pending), this.#userAnswerLimitMs);
    this.#publishPrompt(pending);
  }

  clearForTurn(threadId: string, turnId: string, completed: boolean): void {
    for (const allowance of this.#requestAllowances) {
      if (allowance.startsWith(`${turnId}\u0000`)) this.#requestAllowances.delete(allowance);
    }
    for (const signIns of [this.#continuedAppSignIns, this.#expiredAppSignIns]) {
      for (const signIn of signIns) if (signIn.startsWith(`${turnId}\u0000`)) signIns.delete(signIn);
    }
    for (const [tabId, check] of this.#loginChecks) {
      if (check.turnId === turnId) this.#loginChecks.delete(tabId);
    }
    for (const [requestId, pending] of this.#prompts) {
      const pendingThreadId = getString(pending.params, "threadId");
      const pendingTurnId = getString(pending.params, "turnId");
      if (pendingThreadId !== threadId || pendingTurnId !== turnId || (completed && outlivesTurn(pending))) continue;
      this.#closeUnansweredPrompt(requestId, pending);
    }
    for (const [requestId, pending] of this.#approvals) {
      const pendingThreadId = getString(pending.params, "threadId") ?? getString(pending.params, "conversationId");
      const pendingTurnId = getString(pending.params, "turnId");
      if (pendingThreadId === threadId && (!pendingTurnId || pendingTurnId === turnId)) {
        this.#dismissApproval(requestId, pending);
      }
    }
    for (const [requestId, pending] of this.#takeovers) {
      if (pending.params.threadId !== threadId || pending.params.turnId !== turnId) continue;
      if (completed && (pending.released || (pending.subagent && !pending.detached))) continue;
      if (completed && this.#keepStoppedLoginAfterTurn(pending)) {
        this.#keepReleasedCard(requestId, pending);
        continue;
      }
      this.#resolveBrowserTakeover(requestId, pending, "cancel");
    }
    for (const { pending } of this.#recoveringTakeovers.values()) {
      if (pending.params.threadId !== threadId || pending.params.turnId !== turnId) continue;
      if (completed) this.#keepStoppedLoginAfterTurn(pending);
      else pending.stopped = true;
    }
    for (const [key, held] of this.#heldTakeoverResults) {
      if (held.threadId !== threadId || held.turnId !== turnId) continue;
      this.#heldTakeoverResults.delete(key);
      if (completed && this.#keepStoppedLoginAfterTurn(held.pending)) held.pending.answerLate?.();
    }
    for (const [key, held] of this.#heldOwnerAnswers) {
      if (held.threadId === threadId && held.turnId === turnId) this.#heldOwnerAnswers.delete(key);
    }
  }

  asksUserInTurn(agentId: string, publicThreadId: string, turnId: string, fromOwner = false): boolean {
    return (
      [...this.#prompts.values()].some((pending) => closesForUserMessage(pending, agentId, publicThreadId, turnId)) ||
      (fromOwner &&
        [...this.#approvals.values()].some((pending) =>
          closesForOwnerMessage(pending, agentId, publicThreadId, turnId),
        ))
    );
  }

  releaseForUserMessage(
    agentId: string,
    publicThreadId: string,
    turnId: string,
    privileged = true,
    spoken = false,
    fromOwner = false,
  ): void {
    let changed = false;
    for (const [requestId, pending] of this.#approvals) {
      if (!fromOwner || !closesForOwnerMessage(pending, agentId, publicThreadId, turnId)) continue;
      this.#routines.markRunningForTurn(turnId);
      this.#approvals.delete(requestId);
      this.#emitInputResolved("approval", requestId, agentId);
      pending.decide?.("message");
      changed = true;
    }
    for (const [requestId, pending] of this.#prompts) {
      if (!closesForUserMessage(pending, agentId, publicThreadId, turnId)) continue;
      this.#routines.markRunningForTurn(turnId);
      const keptForOwner =
        !privileged &&
        waitsForPrivilegedAnswer(pending) &&
        this.#detachForLateAnswer(requestId, pending, OWNER_DECISION_PROMPT_NOTE);
      const keptForVault =
        !keptForOwner &&
        staysOpenForMessage(pending) &&
        this.#detachForLateAnswer(requestId, pending, VAULT_FORM_OPEN_NOTE);
      const keptForSpeech =
        !keptForOwner &&
        !keptForVault &&
        spoken &&
        staysOpenForSpeech(pending) &&
        this.#detachForLateAnswer(requestId, pending, spokenTurnPromptNote(staysOpenForNextCard(pending)));
      if (keptForOwner) pending.heldForOwner = true;
      else if (keptForVault) pending.keptAfterMessage = true;
      else if (!keptForSpeech) this.#closeForUserMessage(requestId, pending);
      changed = true;
    }
    if (changed) this.#emitRuntimeSnapshot();
  }

  releaseTakeoversForUserMessage(agentId: string, publicThreadId: string, turnId: string): void {
    if (this.#routines.runsTurn(turnId) || !this.#lateAnswerTarget(agentId, publicThreadId)) return;
    for (const [requestId, pending] of this.#takeovers) {
      const { request } = pending;
      if (request.agentId !== agentId || request.threadId !== publicThreadId || request.turnId !== turnId) continue;
      if (pending.detached || pending.released) continue;
      pending.keptAfterMessage = true;
      if (pending.shown && !pending.submitting)
        this.#releaseBrowserTakeover(requestId, pending, { message: TAKEOVER_RELEASED_BY_MESSAGE });
    }
  }

  closeDetachedForUserMessage(agentId: string, publicThreadId: string, privileged = true, spoken = false): void {
    this.#routineQuestionsSince.delete(closedQuestionKey(agentId, publicThreadId));
    this.closeDetachedPrompts(agentId, publicThreadId, privileged, spoken);
    this.cancelReleasedTakeovers(agentId, publicThreadId);
  }

  cancelReleasedTakeovers(agentId: string, publicThreadId: string): void {
    for (const [requestId, pending] of this.#takeovers) {
      if (!pending.released || pending.keptAfterMessage || pending.submitting) continue;
      if (pending.request.agentId !== agentId || pending.request.threadId !== publicThreadId) continue;
      this.#resolveBrowserTakeover(requestId, pending, "cancel");
    }
  }

  closeDetachedPrompts(agentId: string, publicThreadId: string, privileged: boolean, spoken: boolean): void {
    let changed = false;
    for (const [requestId, pending] of this.#prompts) {
      if (!pending.detached || pending.saving) continue;
      if (pending.agentId !== agentId || pending.publicThreadId !== publicThreadId) continue;
      if (staysOpenForMessage(pending)) {
        pending.keptAfterMessage = true;
        continue;
      }
      if (!privileged && waitsForPrivilegedAnswer(pending)) continue;
      if (spoken && staysOpenForSpeech(pending)) continue;
      if (!this.#closeForUserMessage(requestId, pending)) continue;
      this.#noteClosedPrompt(pending);
      changed = true;
    }
    if (changed) this.#emitRuntimeSnapshot();
  }

  #closeForUserMessage(requestId: RequestId, pending: PendingPrompt): boolean {
    if (pending.responseKind === "mcp-elicitation") return false;
    const uiBlockState = pending.uiBlock
      ? answeredUiBlockState(pending.uiBlock.spec, null, undefined, undefined)
      : undefined;
    const emailUnsent = leavesEmailUnsent(pending);
    if (uiBlockState)
      uiBlockState.outcome = sourceText(
        emailUnsent ? "status.agent.emailClosedByMessage" : "status.agent.uiBlockClosedByMessage",
      );
    this.#closePrompt(
      requestId,
      pending,
      userMessagePromptResult(
        pending.responseKind,
        pending.uiBlock?.blockId,
        pending.client.userInputNote,
        pending.uiBlock?.note,
        emailUnsent,
      ),
      { status: "cancelled", closedBy: "message" },
      uiBlockState,
    );
    return true;
  }

  closeQuestionsOfEarlierRuns(agentId: string, publicThreadId: string): void {
    const key = closedQuestionKey(agentId, publicThreadId);
    const unansweredSince = this.#routineQuestionsSince.get(key);
    this.#routineQuestionsSince.delete(key);
    let changed = false;
    for (const [requestId, pending] of this.#prompts) {
      if (!waitsAfterRoutineRun(pending) || pending.saving) continue;
      if (pending.agentId !== agentId || pending.publicThreadId !== publicThreadId) continue;
      if (this.#heldWorkflowStep(pending)) continue;
      this.#expirePrompt(requestId, pending);
      this.#noteClosedPrompt(pending);
      this.#routineQuestionsSince.set(key, unansweredSince ?? pending.detachedAt ?? Date.now());
      changed = true;
    }
    if (changed) this.#emitRuntimeSnapshot();
  }

  #heldWorkflowStep(pending: PendingPrompt): string | null {
    const { workflowStepId } = pending;
    return workflowStepId && belongsToWorkflowStep(pending) && this.#routines.workflowStepRuns?.(workflowStepId)
      ? workflowStepId
      : null;
  }

  workflowStepCard(workflowStepId: string): WorkflowStepCard | null {
    if (this.#stepAnswersOnTheWay.has(workflowStepId)) return "open";
    for (const pending of this.#prompts.values())
      if (pending.detached && belongsToWorkflowStep(pending) && pending.workflowStepId === workflowStepId)
        return "open";
    return this.#stepsWithUnansweredCard.has(workflowStepId) ? "closed" : null;
  }

  workflowStepAnswerEnded(workflowStepId: string, sent: boolean): void {
    this.#stepAnswersOnTheWay.delete(workflowStepId);
    if (sent) this.#stepsWithUnansweredCard.delete(workflowStepId);
    else this.noteWorkflowStepUnanswered(workflowStepId);
  }

  noteWorkflowStepUnanswered(workflowStepId: string): void {
    this.#stepsWithUnansweredCard.add(workflowStepId);
  }

  #expireDetachedInChat(agentId: string, publicThreadId: string, turnId: string, next?: UiBlockSpec): void {
    const routineQuestion = this.#routines.runsTurn(turnId);
    let changed = false;
    for (const [requestId, pending] of this.#prompts) {
      if (!pending.detached || pending.saving || pending.heldForOwner) continue;
      if (pending.agentId !== agentId || pending.publicThreadId !== publicThreadId) continue;
      if (staysOpenForNextCard(pending) && !isDeepStrictEqual(pending.uiBlock?.spec, next)) continue;
      const heldStepId = this.#heldWorkflowStep(pending);
      if (heldStepId && heldStepId !== this.#routines.workflowStepOfTurn?.(turnId)) continue;
      if (routineQuestion && !this.#routines.runsTurn(pending.turnId)) continue;
      this.#expirePrompt(requestId, pending);
      this.#noteClosedPrompt(pending);
      changed = true;
    }
    if (changed) this.#emitRuntimeSnapshot();
  }

  expireWorkflowStepQuestions(workflowStepId: string): void {
    let changed = false;
    for (const [requestId, pending] of this.#prompts) {
      if (pending.workflowStepId !== workflowStepId || !outlivesTurn(pending) || pending.saving) continue;
      if (!closesWithWorkflowStep(pending)) continue;
      this.#expirePrompt(requestId, pending);
      this.#noteClosedPrompt(pending);
      changed = true;
    }
    this.#stepsWithUnansweredCard.delete(workflowStepId);
    if (changed) this.#emitRuntimeSnapshot();
  }

  expireDetached(agentId: string | null, publicThreadId: string | null): void {
    this.dropHealthReads(agentId, publicThreadId);
    let changed = false;
    for (const [requestId, pending] of this.#prompts) {
      if (!outlivesTurn(pending)) continue;
      if (agentId !== null && pending.agentId !== agentId) continue;
      if (publicThreadId !== null && pending.publicThreadId !== publicThreadId) continue;
      this.#expirePrompt(requestId, pending);
      changed = true;
    }
    if (changed) this.#emitRuntimeSnapshot();
    for (const [requestId, pending] of this.#takeovers) {
      if (!pending.subagent && !pending.released) continue;
      if (agentId !== null && pending.request.agentId !== agentId) continue;
      if (publicThreadId !== null && pending.request.threadId !== publicThreadId) continue;
      this.#resolveBrowserTakeover(requestId, pending, "cancel");
    }
    for (const { pending } of this.#recoveringTakeovers.values()) {
      if (agentId !== null && pending.request.agentId !== agentId) continue;
      if (publicThreadId !== null && pending.request.threadId !== publicThreadId) continue;
      pending.stopped = true;
    }
  }

  clearPrompts(client?: AgentClient): void {
    if (!client) this.dropHealthReads(null, null);
    for (const [requestId, pending] of this.#prompts) {
      if (client && (pending.client !== client || pending.detached)) continue;
      this.#expirePrompt(requestId, pending, client !== undefined || !this.#recoveredAtStart(pending));
    }
  }

  #recoveredAtStart(pending: PendingPrompt): boolean {
    return (
      pending.detached !== undefined &&
      !pending.subagent &&
      (belongsToWorkflowStep(pending) ||
        (pending.detached.taskId === undefined && pending.responseKind !== "mcp-elicitation"))
    );
  }

  noteClosedQuestions(agentId: string, publicThreadId: string, titles: readonly string[]): void {
    if (titles.length === 0) return;
    const key = closedQuestionKey(agentId, publicThreadId);
    const closed = [...(this.#closedQuestions.get(key) ?? []), ...titles].slice(-CLOSED_QUESTIONS_PER_CHAT);
    this.#closedQuestions.delete(key);
    this.#closedQuestions.set(key, closed);
    for (const oldest of this.#closedQuestions.keys()) {
      if (this.#closedQuestions.size <= CLOSED_QUESTION_CHAT_LIMIT) break;
      this.#closedQuestions.delete(oldest);
    }
  }

  speakableQuestions(agentId: string, turnId: string, requestId: RequestId): readonly AgentPromptQuestion[] | null {
    const pending = this.#prompts.get(requestId);
    if (!pending || pending.agentId !== agentId || pending.turnId !== turnId) return null;
    if (pending.uiBlock || pending.detached || pending.saving) return null;
    if (pending.responseKind === "mcp-elicitation" || pending.responseKind === "ui-block") return null;
    return pending.questions.some((question) => question.isSecret) ? null : pending.questions;
  }

  takeClosedQuestions(agentId: string, publicThreadId: string): string[] {
    const key = closedQuestionKey(agentId, publicThreadId);
    const closed = this.#closedQuestions.get(key) ?? [];
    this.#closedQuestions.delete(key);
    return closed;
  }

  #noteClosedPrompt(pending: PendingPrompt): void {
    if (pending.subagent || pending.responseKind === "mcp-elicitation") return;
    this.noteClosedQuestions(pending.agentId, pending.publicThreadId, [
      closedQuestionTitle(pending.questions, pending.uiBlock !== undefined, leavesEmailUnsent(pending)),
    ]);
  }

  cancelRequest(client: AgentClient, callId: RequestId, providerStoppedWaiting = false): void {
    let changed = false;
    const requestId = this.#leaveSharedCard(client, callId);
    if (requestId === null) return;
    const prompt = this.#prompts.get(requestId);
    if (prompt?.client === client && !prompt.detached) {
      const staysOpen =
        providerStoppedWaiting &&
        (this.#detachForLateAnswer(requestId, prompt) || this.#keepUntilNextRun(requestId, prompt));
      if (!staysOpen) {
        this.#routines.markRunningForTurn(prompt.turnId);
        this.#closeUnansweredPrompt(requestId, prompt);
      }
      changed = true;
    }
    const approval = this.#approvalOfCall(client, requestId);
    if (approval) {
      this.#routines.markRunningForTurn(approval.approval.turnId);
      this.#dismissApproval(approval.id, approval);
      changed = true;
    }
    for (const [key, takeover] of this.#takeovers) {
      if (
        takeover.client === client &&
        takeover.providerRequestId === requestId &&
        !takeover.detached &&
        !takeover.released
      ) {
        if (providerStoppedWaiting) this.#releaseBrowserTakeover(key, takeover);
        else this.#resolveBrowserTakeover(key, takeover, "cancel");
      }
    }
    if (providerStoppedWaiting)
      for (const { pending } of this.#recoveringTakeovers.values()) {
        if (
          pending.client !== client ||
          pending.providerRequestId !== requestId ||
          pending.detached ||
          pending.released ||
          pending.stopped
        )
          continue;
        if (!this.#keepForLateAnswer(pending)) continue;
        const answerCall = pending.resolve;
        pending.resolve = () => undefined;
        answerCall(this.#releasedResult(pending, takeWaitNotes(pending)));
      }
    if (changed) this.#emitRuntimeSnapshot();
  }

  #scheduleDetach(request: AppServerRequest, pending: PendingPrompt): void {
    const target = this.#lateAnswerTarget(pending.agentId, pending.publicThreadId) ?? this.#targetUntilNextRun(pending);
    if (!target || (target.untilNextRun && !providerStopsCall(request))) return;
    const limitMs = providerLimitMs(request);
    const hadFullAnswerTime = !target.untilNextRun && limitMs >= this.#userAnswerLimitMs;
    const detach: NonNullable<PendingPrompt["detach"]> = { target };
    const leaveTurn = () => {
      if (pending.saving && limitMs > this.#userAnswerLimitMs) detach.timer = setTimeout(leaveTurn, SAVING_RECHECK_MS);
      else this.#detachPrompt(request.id, pending, target, hadFullAnswerTime ? unansweredNote(pending) : undefined);
    };
    const waitMs = target.untilNextRun ? limitMs : Math.min(this.#userAnswerLimitMs, limitMs);
    detach.timer = setTimeout(leaveTurn, waitMs);
    pending.detach = detach;
  }

  #targetUntilNextRun(pending: PendingPrompt): LateAnswerTarget | null {
    if (!mayWaitAfterRoutineRun(pending)) return null;
    const target = this.#routineAnswerTarget(pending.agentId, pending.publicThreadId, pending.turnId);
    return target && { ...target, requestTurnId: pending.turnId };
  }

  #keepUntilNextRun(requestId: RequestId, pending: PendingPrompt): boolean {
    if (pending.saving || pending.questions.some((question) => question.isSecret)) return false;
    const target = this.#targetUntilNextRun(pending);
    return target !== null && this.#detachPrompt(requestId, pending, target);
  }

  #limitQuestion(request: AppServerRequest, pending: PendingPrompt): void {
    if (!pending.questions.some((question) => question.isSecret)) this.#scheduleDetach(request, pending);
  }

  detachPromptsOf(provider: AgentProvider): void {
    for (const [requestId, pending] of this.#prompts)
      if (pending.client.provider === provider && pending.detach && !pending.saving)
        this.#detachPrompt(requestId, pending);
  }

  #detachForLateAnswer(requestId: RequestId, pending: PendingPrompt, note?: string): boolean {
    const block = pending.uiBlock;
    const sendsNoValues = block?.apiKey !== undefined || block?.vault !== undefined || block?.health !== undefined;
    if (pending.saving || (!sendsNoValues && pending.questions.some((question) => question.isSecret))) return false;
    const target = this.#lateAnswerTarget(pending.agentId, pending.publicThreadId);
    return target !== null && this.#detachPrompt(requestId, pending, target, note);
  }

  #detachPrompt(requestId: RequestId, pending: PendingPrompt, target = pending.detach?.target, note?: string): boolean {
    if (this.#prompts.get(requestId) !== pending || !target) return false;
    clearTimeout(pending.detach?.timer);
    delete pending.detach;
    delete pending.teammateAsked;
    pending.detached = target;
    const workflowStepId =
      pending.workflowStepId ?? (pending.subagent ? null : this.#routines.workflowStepOfTurn?.(pending.turnId));
    if (workflowStepId) pending.workflowStepId = workflowStepId;
    pending.detachedAt =
      (target.untilNextRun
        ? this.#routineQuestionsSince.get(closedQuestionKey(pending.agentId, pending.publicThreadId))
        : undefined) ?? Date.now();
    this.#routines.markRunningForTurn(pending.turnId);
    if (pending.client.running) {
      try {
        pending.client.respond(
          pending.id,
          pending.uiBlock?.apiKey
            ? apiKeyWaitingResult(pending.uiBlock.blockId)
            : detachedPromptResult(pending.responseKind, note ?? openCardNote(pending), pending.uiBlock?.note),
        );
      } catch (error) {
        logger.warn("Unable to answer a detached prompt", { error: toLogValue(error) });
      }
    }
    this.#promptDetached?.(requestId);
    this.#emitRuntimeSnapshot();
    return true;
  }

  #closeUnansweredPrompt(requestId: RequestId, pending: PendingPrompt): void {
    if (pending.uiBlock || !this.#userStoppedTurn(pending.agentId, pending.publicThreadId, pending.turnId)) {
      this.#expirePrompt(requestId, pending);
      return;
    }
    this.#closePrompt(
      requestId,
      pending,
      expiredPromptResult(pending.responseKind),
      { status: "cancelled" },
      undefined,
    );
  }

  #expireUnanswered(requestId: RequestId, pending: PendingPrompt): void {
    if (this.#prompts.get(requestId) !== pending || pending.saving || pending.detached) return;
    const appSignIn = this.#appSignIn(pending);
    if (appSignIn) this.#expiredAppSignIns.add(appSignIn);
    this.#routines.markRunningForTurn(pending.turnId);
    this.#expirePrompt(requestId, pending);
    this.#emitRuntimeSnapshot();
  }

  #expirePrompt(requestId: RequestId, pending: PendingPrompt, persist = true): void {
    this.#closePrompt(
      requestId,
      pending,
      pending.uiBlock
        ? uiBlockPromptResult({ status: "expired", blockId: pending.uiBlock.blockId, note: pending.uiBlock.note })
        : expiredPromptResult(pending.responseKind),
      { status: "expired" },
      { status: "expired" },
      persist,
    );
  }

  #closePrompt(
    requestId: RequestId,
    pending: PendingPrompt,
    result: unknown,
    resolution: AgentPromptResolution,
    uiBlockState: UiBlockState | undefined,
    persist = true,
  ): void {
    this.#prompts.delete(requestId);
    clearTimeout(pending.autoAnswer?.timer);
    clearTimeout(pending.detach?.timer);
    clearTimeout(pending.expiry);
    const unansweredStepId = pending.detached ? this.#heldWorkflowStep(pending) : null;
    if (unansweredStepId) this.noteWorkflowStepUnanswered(unansweredStepId);
    this.#emitInputResolved("prompt", requestId, pending.agentId);
    if (pending.client.running && !pending.detached) {
      try {
        this.#answerCalls(pending, result);
      } catch (error) {
        logger.warn("Unable to answer a closed prompt", { error: toLogValue(error) });
      }
    }
    if (!persist) return;
    try {
      this.#resolvePersistedPrompt(pending, resolution, uiBlockState);
    } catch (error) {
      this.#emitError("prompt_persistence_failed", error, pending.agentId);
    }
  }

  clearBrowserTakeovers(client?: AgentClient): void {
    for (const [requestId, pending] of this.#takeovers) {
      if (client && (pending.client !== client || pending.released)) continue;
      this.#resolveBrowserTakeover(requestId, pending, "cancel");
    }
  }

  #dismissApproval(key: RequestId, pending: PendingApproval): void {
    this.#approvals.delete(key);
    const {
      client,
      id,
      approval: { agentId },
      hostedSiteMutation,
    } = pending;
    this.#emitInputResolved("approval", id, agentId);
    if (pending.decide) {
      pending.decide("cancel");
      return;
    }
    if (!client.running) return;
    if (!hostedSiteMutation) {
      try {
        const response = approvalReply(
          pending.method,
          pending.params,
          "decline",
          "This approval request is no longer pending.",
        );
        client.respond(id, response);
      } catch (error) {
        logger.warn("Unable to answer a cleared approval", { error: toLogValue(error) });
      }
      return;
    }
    const decline = this.#hostedSites.resolveApproval(hostedSiteMutation, { client, id, agentId }, "decline");
    const report = (error: unknown) => Effect.sync(() => this.#emitError("approval_cleanup_failed", error, agentId));
    forkReported(decline, report);
  }

  clearApprovals(client?: AgentClient): void {
    for (const [requestId, pending] of this.#approvals) {
      if (client && pending.client !== client) continue;
      this.#dismissApproval(requestId, pending);
    }
  }

  #emitInputResolved(kind: "prompt" | "approval", requestId: RequestId, agentId: string): void {
    this.#emit({ type: "agent-input-resolved", kind, requestId, agentId });
  }

  cancelTakeoversForMissingTabs(tabs: BrowserTab[]): void {
    for (const [requestId, pending] of this.#takeovers) {
      if (!tabs.some((tab) => tab.id === pending.request.tabId)) {
        this.#resolveBrowserTakeover(requestId, pending, "cancel");
      }
    }
    for (const [key, held] of this.#heldTakeoverResults) {
      if (!tabs.some((tab) => tab.id === held.tabId)) this.#heldTakeoverResults.delete(key);
    }
    for (const tabId of this.#loginChecks.keys()) {
      if (!tabs.some((tab) => tab.id === tabId)) this.#loginChecks.delete(tabId);
    }
    for (const tabId of this.#filledLogins.keys()) {
      const tab = tabs.find((candidate) => candidate.id === tabId);
      if (tab) this.#savedLoginFilled(tab);
      else this.#filledLogins.delete(tabId);
    }
    for (const tabId of this.#declinedChecks.keys()) {
      if (!tabs.some((tab) => tab.id === tabId)) this.#declinedChecks.delete(tabId);
    }
    for (const tabId of this.#scriptSkippedLogins.keys()) {
      if (!tabs.some((tab) => tab.id === tabId)) this.#scriptSkippedLogins.delete(tabId);
    }
  }

  #respondToMalformedApproval(client: AgentClient, request: AppServerRequest): void {
    client.respond(
      request.id,
      approvalReply(request.method, request.params, "decline", "OpenBot could not identify this approval."),
    );
  }

  #vaultLoginWebsite(loginId: string, agentId: string): string | undefined {
    if (!loginId.startsWith(OPENBOT_VAULT_LOGIN_PREFIX)) return undefined;
    const id = loginId.slice(OPENBOT_VAULT_LOGIN_PREFIX.length);
    return this.#vaultItems?.listForAgent(agentId).logins.find((login) => login.id === id)?.website;
  }

  readonly #fillFromVault = Effect.fn("AttentionRegistry.fillFromVault")(function* (
    this: AttentionRegistry,
    requestId: RequestId,
    pending: PendingBrowserTakeover,
  ) {
    const vault = this.#passwordVault;
    const request = pending.secret?.request;
    const namedLoginId = getString(pending.params.arguments, "loginId");
    const waitNote = (skip: SavedLoginSkip) => {
      if (namedLoginId) pending.vaultWaitNote = savedLoginWaitNote(namedLoginId, skip);
    };
    if (!request || request.method === "otp") return false;
    if (!vault?.connected()) {
      waitNote("not-connected");
      return false;
    }
    const kind = request.method === "password" ? "password" : "totp";
    const { agentId, turnId } = pending.request;
    const skip = (
      reason: string,
      note: string,
      { loginId, card }: { loginId?: string; card?: BrowserVaultSkipReason } = {},
    ) => {
      logger.info("Shared vault fill skipped", { origin: request.origin, method: request.method, loginId, reason });
      pending.vaultSkipped = `OpenBot did not fill a saved login: ${note}`;
      if (card) pending.request.vaultSkip = card;
      return false;
    };
    const parsed = yield* Effect.result(
      attentionStep(() => parseBrowserToolCall("submit_secret", pending.params.arguments)),
    );
    const args = Result.isSuccess(parsed) ? parsed.success.args : undefined;
    const loginId = args?.loginId;
    const namedCard = (card: BrowserVaultSkipReason) => (loginId ? { loginId, card } : {});
    const { tabId } = pending.request;
    if (pending.secret?.agentScriptedOrigin !== false) {
      if (loginId) this.#scriptSkippedLogins.set(tabId, request.origin);
      const savedLoginSkipped = this.#scriptSkippedLogins.get(tabId) === request.origin;
      const cardAdvisesReload = savedLoginSkipped && (Boolean(loginId) || pending.secret?.newPassword !== true);
      const opensNoCard =
        this.#messagingRequestTurn(agentId, turnId) || (Boolean(loginId) && this.#routines.runsTurn(turnId));
      const oneTimePageStep = opensNoCard ? STOP_ON_ONE_TIME_PAGE : loginId ? TYPE_ON_ONE_TIME_PAGE : "";
      return skip(
        "agent-scripted-origin",
        agentScriptNote(pending.secret?.agentScriptTabs ?? [], agentId, this.#agentName, oneTimePageStep),
        cardAdvisesReload ? { ...(loginId ? { loginId } : {}), card: "agent-script" } : {},
      );
    }
    this.#scriptSkippedLogins.delete(tabId);
    const withCode = pending.secret.withCode;
    const codeFields =
      'A code field has autocomplete="one-time-code", or is a text, tel, or number input with a word such as otp, totp, authentication code, or verification code in its id, name, aria-label, placeholder, title, or label, or a field named "code" or "passcode", also in another language that OpenBot supports, whose form, or the nearest part of the page around it, shows text that names an authenticator app and no email or SMS. A text, tel, or number input with another name is a code field only when it is the only visible input of its form, has a maxlength from 6 to 8, and that text names an authenticator app or a second factor, and no email, SMS, phone, call, sent code, PIN, CAPTCHA, or backup code. For a code in one-digit boxes, give all boxes in order as targets: they are code fields when they are the only visible inputs of that part of the page, and the text around them names an authenticator app or a second factor, and no sent, phone, PIN, CAPTCHA, or backup code. A password input is a code field only with such a word, and with no password word or password autocomplete. Its name and label have no backup, recovery, mail, phone, SMS, name, label (except "floating label"), promo, coupon, voucher, discount, gift, invite, referral, zip, postal, country, card, CVC, CVV, or CSC word.';
    if (pending.secret.vaultFillable !== true) {
      return skip(
        "field-kind",
        withCode
          ? `the field target is not a password input, or the code targets are not code fields. ${codeFields}`
          : kind === "password"
            ? "the field target is not a password input."
            : `the field targets are not code fields. ${codeFields}`,
        namedCard("field-kind"),
      );
    }
    if (!loginId && pending.secret.newPassword)
      return skip(
        "new-password",
        "this form sets a new password. Give loginId only when the task is to set that saved password.",
      );
    const fits = (login: VaultLogin) => kind === "password" || login.hasOneTimePassword;
    const found = yield* Effect.result(
      Effect.gen(function* () {
        if (Result.isFailure(parsed)) return yield* parsed.failure;
        if (!loginId) {
          const candidates = ((yield* vault.loginsFor(request.origin, agentId)) ?? []).filter(fits);
          return { chosen: false as const, saved: candidates.length > 0, several: candidates.length > 1 };
        }
        const secret = yield* vault.secretFor(loginId, request.origin, kind, agentId);
        const listed = secret ? null : yield* Effect.result(vault.loginsFor(request.origin, agentId));
        const sitesLogins = listed !== null && Result.isSuccess(listed) ? (listed.success ?? []) : null;
        const unknown = sitesLogins !== null && !sitesLogins.some((candidate) => candidate.id === loginId);
        const code = withCode && secret ? yield* vault.secretFor(loginId, request.origin, "totp", agentId) : undefined;
        return {
          chosen: true as const,
          loginId,
          secret,
          code,
          unknown,
          listUnread: listed !== null && Result.isFailure(listed),
          otherLogins: Boolean(sitesLogins?.some(fits)),
        };
      }),
    );
    if (Result.isFailure(found)) {
      logger.warn("Unable to fill from the shared vault", { error: toLogValue(found.failure.cause) });
      pending.vaultSkipped = "OpenBot did not fill a saved login: the password manager could not be read.";
      if (Result.isSuccess(parsed)) {
        waitNote("unreadable");
        pending.request.vaultSkip = "vault-unreadable";
      }
      return false;
    }
    const login = found.success;
    if (this.#takeovers.get(requestId) !== pending) return false;
    if (!login.chosen && login.saved) pending.savedLoginFits = true;
    if (!login.chosen)
      return skip(
        "no-login-id",
        login.saved
          ? "the call has no loginId. To fill a saved login of this site, call list_logins and pass its loginId."
          : "the call has no loginId, and no saved login fits this site.",
        login.several ? { card: "login-choice" } : {},
      );
    if (login.unknown) {
      const website = this.#vaultLoginWebsite(login.loginId, agentId);
      if (website !== undefined) {
        const otherSite = { website, fieldSite: request.origin };
        pending.vaultWaitNote = otherSiteLoginWaitNote(login.loginId, otherSite);
        return skip("other-site-login", otherSiteLoginNote(login.loginId, otherSite), {
          loginId: login.loginId,
          ...(login.otherLogins ? { card: "login-choice" } : {}),
        });
      }
      pending.loginUnknown = true;
      return skip("unknown-login", unknownLoginNote(login.loginId, request.origin), { loginId: login.loginId });
    }
    if (!login.secret) {
      waitNote(login.listUnread ? "unreadable" : kind === "password" ? "no-password" : "no-authenticator-key");
      return skip(
        "no-secret",
        `saved login ${login.loginId} has no ${kind === "password" ? "password" : "authenticator key"} for this site.`,
        { loginId: login.loginId, ...(login.listUnread ? {} : { card: "no-secret" }) },
      );
    }
    if (withCode && !login.code)
      return skip("no-code", `saved login ${login.loginId} has no authenticator key for this site.`, {
        loginId: login.loginId,
      });
    pending.vaultLoginId = login.loginId;
    const submitted = yield* Effect.result(
      this.respondToBrowserSecret(
        {
          requestId,
          agentId: pending.request.agentId,
          decision: "submit",
          secret: login.secret,
        },
        login.code ?? undefined,
      ),
    );
    if (Result.isFailure(submitted)) {
      logger.warn("Unable to submit the shared login", { error: toLogValue(submitted.failure.cause) });
      if (this.#takeovers.get(requestId) === pending) this.#resolveBrowserTakeover(requestId, pending, "cancel");
      return true;
    }
    if (this.#takeovers.get(requestId) === pending) this.#routines.markNeedsAttention(pending.request.turnId);
    return true;
  }).bind(this);

  #takeoverRefusal(
    pending: PendingBrowserTakeover,
    loginId: string | null,
    agentId: string,
    turnId: string,
  ): string | null {
    if (this.#messagingRequestTurn(agentId, turnId))
      return pending.vaultSkipped
        ? `${pending.vaultSkipped} ${MESSAGING_REQUEST_CARD_REFUSED}`
        : MESSAGING_REQUEST_CARD_REFUSED;
    const skipped = pending.vaultSkipped ?? "OpenBot did not fill a saved login: no password manager is connected.";
    if ((loginId || pending.savedLoginFits) && this.#routines.runsTurn(turnId))
      return `${skipped} ${ROUTINE_SAVED_LOGIN_NOT_FILLED}`;
    if (pending.secret?.withCode)
      return `${skipped} Correct the call, or use request_takeover so that the user signs in.`;
    if (pending.secret && websiteUrl(pending.secret.request.origin)?.protocol === "http:")
      return `${skipped} On an HTTP page, OpenBot fills only a saved login. Use request_takeover so that the user signs in.`;
    if (pending.loginUnknown)
      return `${pending.vaultSkipped} When no listed login fits, call submit_secret without loginId so that the user types the password or code in a card.`;
    if (pending.request.vaultSkip === "field-kind" && loginId)
      return `${pending.vaultSkipped} ${wrongFieldNext(pending.secret?.request.method === "password")}`;
    if (pending.request.vaultSkip === "agent-script" && loginId)
      return `${pending.vaultSkipped} When OpenBot still does not fill the saved login, call submit_secret without loginId so that the user types the password, or use request_takeover.`;
    return null;
  }

  #resolveBrowserTakeover(
    requestId: RequestId,
    pending: PendingBrowserTakeover,
    decision: RespondToBrowserTakeoverInput["decision"],
    vault?: string,
  ): void {
    clearTimeout(pending.releasedExpiry);
    pending.secret?.cancel();
    this.#routines.markRunningForTurn(pending.request.turnId);
    this.#takeovers.delete(requestId);
    const signInMissing =
      decision === "complete" &&
      pending.memberCompleted === true &&
      pending.request.reason === "sign-in-blocked" &&
      this.#browser.takeoverSignInArrived?.(pending.request.tabId) === false;
    const signInUnchecked =
      decision === "complete" &&
      pending.memberCompleted === true &&
      pending.request.reason === "sign-in-blocked" &&
      !signInMissing;
    const finished = decision === "complete" && pending.personCompleted === true;
    if ((finished || pending.personCancelled) && pending.secureInputFailed !== undefined)
      pending.userEnded = { finished, tabMoved: this.#browser.takeoverMoved?.(pending.request.tabId) === true };
    let recovery: Effect.Effect<boolean> | undefined;
    if (![...this.#takeovers.values()].some((candidate) => candidate.request.tabId === pending.request.tabId)) {
      this.#browser.endTakeover(pending.request.tabId, pending.personCompleted === true);
      if (decision === "complete" || pending.savedLoginNotKept !== undefined)
        recovery = this.#browser.takeoverRecovery?.(pending.request.tabId);
    }
    this.#emit({
      type: "browser-takeover-resolved",
      requestId: pending.request.requestId,
      agentId: pending.request.agentId,
    });
    this.#emitRuntimeSnapshot();
    if (!recovery) {
      this.#answerBrowserTakeover(pending, decision, vault, signInMissing, signInUnchecked, undefined);
      return;
    }
    const recoveringKey = heldTakeoverKey(pending.request.tabId, pending.params.threadId);
    const recovered = { turnId: pending.params.turnId, pending, done: Deferred.makeUnsafe<void>() };
    pending.recovering = true;
    this.#recoveringTakeovers.set(recoveringKey, recovered);
    Effect.runFork(
      recovery.pipe(
        Effect.map((cleared): TakeoverPageChange => (cleared ? "cleared" : undefined)),
        Effect.timeoutOrElse({
          duration: this.#takeoverRecoveryLimitMs,
          orElse: () => Effect.succeed<TakeoverPageChange>("loading"),
        }),
        Effect.andThen((recoveredPage) =>
          Effect.sync(() =>
            this.#answerBrowserTakeover(pending, decision, vault, signInMissing, signInUnchecked, recoveredPage),
          ),
        ),
        Effect.ensuring(
          Effect.suspend(() => {
            delete pending.recovering;
            if (this.#recoveringTakeovers.get(recoveringKey) === recovered)
              this.#recoveringTakeovers.delete(recoveringKey);
            return Deferred.succeed(recovered.done, undefined);
          }),
        ),
      ),
    );
  }

  #answerBrowserTakeover(
    pending: PendingBrowserTakeover,
    decision: RespondToBrowserTakeoverInput["decision"],
    vault: string | undefined,
    signInMissing: boolean,
    signInUnchecked: boolean,
    recoveredPage: TakeoverPageChange,
  ): void {
    if (pending.savedLoginNotKept !== undefined) {
      const text = `${pending.savedLoginNotKept} ${savedLoginNotKeptPage(recoveredPage)} ${SAVED_LOGIN_NOT_KEPT_NEXT}`;
      if (pending.released && !pending.stopped)
        this.#sendLateAnswer(
          pending.request.agentId,
          pending.released,
          `Browser tab ${pending.request.tabId}: ${text}`,
          undefined,
          "takeover",
        );
      pending.resolve(browserTakeoverError(text));
      return;
    }
    if (pending.savedLoginStopped && pending.detached)
      pending.answerLate = () =>
        this.#answerBrowserTakeover(pending, decision, vault, signInMissing, signInUnchecked, recoveredPage);
    const page = recoveredPage ?? (pending.pageReloaded === true ? "reloaded" : undefined);
    const vaultNote = vault ?? pending.typedPasswordNote;
    if (pending.released && !pending.stopped && (decision === "complete" || pending.personCancelled)) {
      const lateText = sourceText(
        decision === "complete" ? "status.agent.takeoverLateCompleted" : "status.agent.takeoverLateCancelled",
        { tabId: pending.request.tabId },
      );
      const lateNotes = browserTakeoverLateNotes(
        vaultNote,
        pending.vaultSkipped,
        signInMissing,
        pending.secureInputFailed,
        page,
        signInUnchecked,
        pending.clearedCode,
        pending.pageAlert,
        pending.userEnded,
      );
      this.#sendLateAnswer(
        pending.request.agentId,
        pending.released,
        lateNotes ? `${lateText}\n${lateNotes}` : lateText,
        undefined,
        "takeover",
      );
    }
    pending.resolve(
      browserTakeoverResult(
        decision,
        vaultNote,
        pending.vaultSkipped,
        signInMissing,
        pending.personCancelled === true,
        pending.secureInputFailed,
        page,
        signInUnchecked,
        pending.clearedCode,
        pending.pageAlert,
        pending.userEnded,
      ),
    );
  }

  #recordNearPayment(
    agentId: string,
    threadId: string,
    turnId: string,
    requestId: string,
    payment: ConversationNearPayment,
  ): void {
    const snapshot = this.#conversation.ensureSnapshot(agentId, this.#conversation.publicThreadId(agentId, threadId));
    const id = `near-payment:${turnId}:${requestId}`;
    const text = nearPaymentText(payment);
    const existing = snapshot.messages.find((message) => message.id === id);
    if (existing) {
      existing.nearPayment = payment;
      existing.text = text;
    } else {
      snapshot.messages.push({
        id,
        turnId,
        author: "system",
        source: "system",
        status: "completed",
        createdAt: new Date().toISOString(),
        itemType: NEAR_PAYMENT_ITEM_TYPE,
        text,
        nearPayment: payment,
      });
    }
    this.#conversation.emitConversation(snapshot);
  }

  #persistQuestionPrompt(
    agentId: string,
    publicThreadId: string,
    turnId: string,
    requestId: RequestId,
    questions: AgentPromptQuestion[],
    uiBlock?: ConversationUiBlock,
  ): string {
    const snapshot = this.#conversation.ensureSnapshot(agentId, publicThreadId);
    const messageId = `question-prompt:${turnId}:${String(requestId)}`;
    const existing = snapshot.messages.find((message) => message.id === messageId);
    if (!existing) {
      snapshot.messages.push({
        id: messageId,
        turnId,
        author: "assistant",
        source: "assistant",
        text: questionPromptText(questions, null),
        createdAt: new Date().toISOString(),
        status: "completed",
        itemType: "question_prompt",
        questionPrompt: {
          requestId,
          questions: structuredClone(questions),
          resolution: null,
        },
        ...(uiBlock ? { uiBlock } : {}),
      });
      try {
        this.#conversation.emitConversation(snapshot, "prompt.requested", { turnId, requestId });
      } catch (error) {
        const index = snapshot.messages.findIndex((message) => message.id === messageId);
        if (index >= 0) snapshot.messages.splice(index, 1);
        throw error;
      }
    }
    return messageId;
  }

  #persistToolPrompt(
    client: AgentClient,
    request: AppServerRequest,
    agentId: string,
    publicThreadId: string,
    turnId: string,
    questions: AgentPromptQuestion[],
    uiBlock?: ConversationUiBlock,
  ): string | null {
    try {
      return this.#persistQuestionPrompt(agentId, publicThreadId, turnId, request.id, questions, uiBlock);
    } catch (error) {
      this.#emitError("server_request_failed", error);
      const reason = classifyUserError(error) === "storage" ? "error.agent.cardDiskFull" : "error.agent.cardNotSaved";
      client.respond(request.id, browserTakeoverError(sourceText(reason)));
      return null;
    }
  }

  #resolvePersistedPrompt(
    pending: PendingPrompt,
    resolution: AgentPromptResolution,
    uiBlockState?: UiBlockState,
    vaultSaved?: UiVaultSavedItem,
    preview?: string,
  ): void {
    const snapshot = this.#conversation.ensureSnapshot(pending.agentId, pending.publicThreadId);
    const message = snapshot.messages.find((candidate) => candidate.id === pending.messageId);
    if (!message?.questionPrompt || message.questionPrompt.resolution !== null) return;
    message.questionPrompt.resolution = structuredClone(resolution);
    const edited =
      preview && message.uiBlock?.spec.type === "confirm"
        ? normalizeConversationUiBlock({ ...message.uiBlock, spec: { ...message.uiBlock.spec, preview } })
        : null;
    const editedQuestions = edited ? uiBlockFallbackQuestions(edited.spec) : null;
    if (edited && message.uiBlock && editedQuestions && validPromptQuestions(editedQuestions)) {
      message.uiBlock.spec = edited.spec;
      message.questionPrompt.questions = editedQuestions;
    }
    message.text = questionPromptText(message.questionPrompt.questions, resolution);
    if (message.uiBlock && pending.uiBlock?.archiveThreads)
      message.uiBlock.archiveThreads = pending.uiBlock.archiveThreads;
    if (uiBlockState && message.uiBlock) updateUiBlockState(message.uiBlock, uiBlockState, vaultSaved);
    this.#conversation.emitConversation(snapshot, "prompt.resolved", {
      turnId: pending.turnId,
      requestId: pending.id,
      status: resolution.status,
    });
  }

  #showWelcomeAnswer(
    pending: PendingPrompt,
    resolution: AgentPromptResolution,
    responder: PromptResponder | undefined,
  ): void {
    if (
      pending.detached ||
      pending.subagent ||
      pending.responseKind === "mcp-elicitation" ||
      responder?.automatic ||
      responder?.teammate
    )
      return;
    const text = welcomeAnswerText(pending.questions, resolution);
    if (!text) return;
    const snapshot = this.#conversation.ensureSnapshot(pending.agentId, pending.publicThreadId);
    const inTurn = snapshot.messages.filter((message) => message.turnId === pending.turnId);
    const welcomeTurn = inTurn.some(
      (message) => message.itemType === AGENT_WELCOME_ITEM_TYPE && !this.#takeoverAnswerDelivery(message.id),
    );
    const firstQuestion = inTurn.find((message) => message.questionPrompt)?.id === pending.messageId;
    const id = welcomeAnswerMessageId(pending.turnId, pending.id);
    if (!welcomeTurn || !firstQuestion || inTurn.some((message) => message.id === id)) return;
    snapshot.messages.push({
      id,
      turnId: pending.turnId,
      author: "user",
      source: "user",
      ...(responder?.sender ? { senderMember: structuredClone(responder.sender) } : {}),
      text,
      createdAt: new Date().toISOString(),
      status: "completed",
    });
    this.#conversation.emitConversation(snapshot);
  }
}

const NEAR_PAYMENT_RESULT_STATE = {
  paid: "paid",
  declined: "rejected",
  failed: "failed",
  uncertain: "uncertain",
} as const satisfies Record<NearPaymentResult["status"], ConversationNearPayment["state"]>;

function welcomeAnswerText(questions: AgentPromptQuestion[], resolution: AgentPromptResolution): string {
  const [question] = questions;
  if (questions.length !== 1 || !question || question.isSecret || resolution.status !== "answered") return "";
  const response = resolution.responses[question.id];
  return response?.status === "answered" && response.answers ? response.answers.join(", ").trim() : "";
}

function adminActionIds({ spec, confirmed }: SurfacedUiBlock): string[] {
  if (spec.type !== "confirm") return [];
  const ids = spec.actions.map((action) => action.id);
  const alternative = confirmed?.alternative?.actionId;
  if (confirmed?.members) return ids.filter((id) => id === alternative);
  return ids.filter((id) => id === confirmed?.actionId || id === alternative || uiBlockActionIsPrivileged(spec, id));
}

function pendingUiBlock(block: SurfacedUiBlock, autoAnswer?: UiBlockAutoAnswer) {
  const { blockId, spec, location, vault, health, apiKey, archiveThreads } = block;
  const state: UiBlockState = { status: "pending" };
  if (autoAnswer) state.autoAnswer = autoAnswer;
  const visible: ConversationUiBlock = { blockId, spec, state, version: UI_BLOCK_VERSION };
  if (health) visible.health = health;
  if (location) visible.location = true;
  if (vault) visible.vault = { kind: vault.kind };
  if (apiKey?.vault) visible.apiKey = true;
  if (archiveThreads) visible.archiveThreads = archiveThreads;
  const adminOnly = adminActionIds(block);
  if (adminOnly.length > 0) visible.adminActionIds = adminOnly;
  return normalizeConversationUiBlock(visible);
}

function updateUiBlockState(block: ConversationUiBlock, state: UiBlockState, saved?: UiVaultSavedItem): void {
  const candidate = { ...block, state };
  if (block.vault && saved) candidate.vault = { ...block.vault, saved };
  const accepted = normalizeConversationUiBlock(candidate);
  if (!accepted) {
    block.state = { status: state.status === "answered" ? "closed" : state.status };
    return;
  }
  block.state = accepted.state;
  if (accepted.vault) block.vault = accepted.vault;
}

function uiBlockAnswer(
  spec: UiBlockSpec,
  answers: Readonly<Record<string, readonly string[]>>,
  responder?: PromptResponder,
) {
  const submitted = uiBlockResponseFromAnswers(spec, answers);
  if (submitted === null) return null;
  const valid = validateUiBlockResponse(spec, submitted);
  if (!valid) throw new Error(sourceText("error.backend.uiBlockAnswerInvalid"));
  if (!responder || responder.privileged) return valid;

  const { actionId } = valid;
  const restricted =
    actionId === UI_BLOCK_TEXT_ACTION_ID ? uiBlockHasPrivilegedAction(spec) : uiBlockActionIsPrivileged(spec, actionId);
  if (restricted) throw new ForbiddenAttentionAnswer(sourceText("error.backend.uiBlockActionNotAllowed"));
  return valid;
}

function answeredUiBlockState(
  spec: UiBlockSpec,
  response: UiBlockResponse | null,
  responder?: PromptResponder,
  autoAnswer?: UiBlockAutoAnswer,
): UiBlockState {
  const outcome = response && uiBlockOutcomeText(spec, response);
  return {
    ...(response ? { status: "answered", response } : { status: "closed" }),
    ...(outcome?.trim() ? { outcome } : {}),
    ...(autoAnswer && responder?.automatic ? { autoAnswer: { ...autoAnswer, done: true } } : {}),
    ...(responder?.sender ? { respondedBy: structuredClone(responder.sender) } : {}),
    respondedAt: new Date().toISOString(),
  };
}

class AttentionOperationFailed extends Schema.TaggedError<AttentionOperationFailed>()("AttentionOperationFailed", {
  cause: Schema.Defect(),
}) {}

function localQuestionNeedsOpenBot(question: AgentPromptQuestion): boolean {
  return (
    question.isSecret ||
    redactText(question.id) !== question.id ||
    (question.options?.some((option) => redactText(option.label) !== option.label) ?? false)
  );
}

const { sync: attentionStep, rewrap: toAttentionOperationFailed } = causeHelpers(AttentionOperationFailed);

type ApprovalReply =
  | { permissions: DynamicRecord; scope: "turn" }
  | { decision: "approved" | { denied: { rejection: string } } }
  | { decision: "accept" | "decline" };

function approvalReply(
  method: string,
  params: unknown,
  decision: "accept" | "decline",
  rejection: string,
): ApprovalReply {
  if (method === "item/permissions/requestApproval")
    return { permissions: decision === "accept" ? (getRecord(params, "permissions") ?? {}) : {}, scope: "turn" };
  if (method === "applyPatchApproval" || method === "execCommandApproval")
    return { decision: decision === "accept" ? "approved" : { denied: { rejection } } };
  return { decision };
}

function mcpFormAnswer(result: unknown): McpFormAnswer {
  const action = isRecord(result) ? result.action : undefined;
  if (action !== "accept") return { action: action === "decline" ? "decline" : "cancel", content: null };
  const content = isRecord(result) && isRecord(result.content) ? result.content : {};
  return { action, content };
}
