import {
  type AgentEvent,
  type AgentSummary,
  type AgentTaskReadState,
  type AgentTurnCompletedEvent,
  type ConversationMessage,
  latestTurnAnswer,
  type NotificationRules,
  type ServerNotificationLevel,
  type WorkflowGraph,
} from "@openbot/contracts/ipc";
import type { LiveActivityRelayPush } from "@openbot/contracts/live-activity-relay";
import {
  type AndroidNotificationRelayPush,
  NOTIFICATION_SEALED_LIMIT,
  type NotificationRelayPush,
  type NotificationSound,
} from "@openbot/contracts/notification-relay";
import { TEAM_CHANNEL_ATTENTION_CAPABILITY } from "@openbot/contracts/team-protocol/current";
import { FOLLOW_UPS_CAPABILITY } from "@openbot/contracts/team-protocol/follow-ups-v1";
import { NOTIFICATION_RULES_CAPABILITY } from "@openbot/contracts/team-protocol/notification-rules-v1";
import { PUSH_NOTIFICATION_THREADS_CAPABILITY } from "@openbot/contracts/team-protocol/push-notification-threads-v1";
import { PUSH_NOTIFICATION_VOICE_CALL_QUIET_MS } from "@openbot/contracts/team-protocol/push-notification-voice-call-v1";
import { PUSH_NOTIFICATION_WORKFLOWS_CAPABILITY } from "@openbot/contracts/team-protocol/push-notification-workflows-v1";
import { ROUTINE_CARDS_CAPABILITY } from "@openbot/contracts/team-protocol/routine-cards-v1";
import { createFormat, resolveLocale, translateFor } from "@openbot/i18n";
import { mobileTranslateFor } from "@openbot/i18n/mobile";
import { redactText, toLogValue } from "@openbot/logging";
import {
  type AgentNotificationChannel,
  type AgentNotificationContent,
  agentEventCanNotify,
  agentEventRequestThread,
  agentNotificationLevel,
  notificationForAgentEvent,
  notificationForRequestReminder,
  notificationForSignInWait,
  notificationForUsageLimit,
  notificationRequestKey,
  plainPreview,
  type SignInWaitNotice,
  teammateTurnCompleted,
} from "@openbot/team-client/agent-notifications";
import {
  decodeLiveActivityBytes,
  LIVE_ACTIVITY_NONCE_BYTES,
  LIVE_ACTIVITY_SECRET_BYTES,
} from "@openbot/team-client/live-activity-seal";
import {
  notificationKindForAgentEvent,
  notificationRulesAllow,
  notificationRulesAllowMutableKind,
  notificationTargetMuted,
} from "@openbot/team-client/notification-rules";
import {
  type PushNotificationContent,
  type PushNotificationKeys,
  type PushNotificationKind,
  pushNotificationKeys,
  sealPushNotification,
} from "@openbot/team-client/push-notification-seal";
import {
  type ReminderRequest,
  type RequestReminder,
  reminderRequestAgentId,
} from "@openbot/team-client/request-reminders";
import { TeammateQuestionHold } from "@openbot/team-client/teammate-question-hold";
import { Effect, Exit, Fiber, Result, Schema, Scope } from "effect";
import type { McpSignInWait, ProviderSignInWait, ProviderSignInWaits } from "../backend/agent/provider-sign-in-waits";
import { isNoUpdateAnswer } from "../backend/agent/routine-quiet-runs";
import type { AgentService } from "../backend/agent-service";
import type { ShownTaskReport } from "../backend/agent-tasks/agent-tasks";
import type { ChannelWorkFailure } from "../backend/channel-service";
import type { FollowUpPost } from "../backend/follow-ups/service";
import type { WorkflowNotice } from "../backend/workflows/workflows";
import { LONGEST_AWAY_MS, notificationRulesAwayAfterMs } from "./notification-rule-filters";
import type { PushNotificationStore, PushTarget, StoredPushRegistration } from "./push-notification-store";
import type { TeamApiAgents } from "./team-api/dependencies";
import { markerExclusionsForCapabilities } from "./team-api/request-helpers";
import { workflowNoticeText } from "./workflow-notice-text";

const ANSWER_PAGE_SIZE = 20;
export const DESKTOP_USE_MS = 30 * 1000;
const HELD_EVENT_MS = 5 * 60 * 1000;
const HELD_EVENT_LIMIT = 20;
const HELD_FLUSH_DELAY_MS = 3_000;
const RESEND_DELAYS_MS = [10_000, 60_000] as const;

export type NotificationRelayRequest =
  | { platform: "ios"; push: NotificationRelayPush }
  | { platform: "android"; push: AndroidNotificationRelayPush };

type PushNotificationAgents = Pick<
  TeamApiAgents,
  "on" | "off" | "listAgents" | "readConversationPageFor" | "getRuntimeSnapshot" | "listConversationReads"
> &
  Pick<AgentService, "readTask" | "listTaskReads">;

interface WorkflowPushNotice {
  type: "workflow-notice";
  notice: WorkflowNotice;
}

export interface TaskReportSource {
  on(event: "taskReportShown", listener: (report: ShownTaskReport) => void): unknown;
  off(event: "taskReportShown", listener: (report: ShownTaskReport) => void): unknown;
  taskReportShownInMainChat(taskId: string, turnId: string): boolean;
  startedByTeammate(taskId: string): boolean;
}

interface TaskReportPushNotice {
  type: "task-report-shown";
  turn: AgentTurnCompletedEvent;
  answer: { id: string; text: string; createdAt: string };
}

export interface ChannelFailureSource {
  on(event: "channelWorkFailed", listener: (failure: ChannelWorkFailure) => void): unknown;
  off(event: "channelWorkFailed", listener: (failure: ChannelWorkFailure) => void): unknown;
  takeUnheardChannelStops?(): readonly ChannelWorkFailure[];
}

export interface FailedChannelWork {
  channel: AgentNotificationChannel;
  threadId: string;
}

interface ChannelFailurePushNotice {
  type: "channel-work-failed";
  failure: ChannelWorkFailure;
}

type PushNotice = AgentEvent | SignInWaitNotice | WorkflowPushNotice | TaskReportPushNotice | ChannelFailurePushNotice;
type UsageLimitReachedEvent = Extract<AgentEvent, { type: "usage-limit-reached" }>;

const USAGE_LIMIT_PUSH_KIND: PushNotificationKind = "failed";
const CHANNEL_FAILURE_PUSH_KIND: PushNotificationKind = "failed";

export type WorkflowPushNeed = "view" | "chat";

export interface WorkflowPushDetail {
  graph: WorkflowGraph;
  title: string;
}

export interface WorkflowNoticeSource {
  on(event: "notice", listener: (notice: WorkflowNotice) => void): unknown;
  off(event: "notice", listener: (notice: WorkflowNotice) => void): unknown;
}

interface PushNotificationOptions {
  agents: PushNotificationAgents;
  followUps?: Pick<AgentService["followUps"], "subscribe">;
  signInWaits?: Pick<ProviderSignInWaits, "on" | "off">;
  workflowNotices?: WorkflowNoticeSource;
  taskReports?: TaskReportSource;
  channelFailures?: ChannelFailureSource;
  failedChannelWork?(failure: ChannelWorkFailure): FailedChannelWork | null;
  workflowDetail?(workflowId: string): Effect.Effect<WorkflowPushDetail | null>;
  workflowAllows?(viewer: PushNotificationViewer, graph: WorkflowGraph, need: WorkflowPushNeed): boolean;
  store: Pick<PushNotificationStore, "list" | "replace">;
  send(request: NotificationRelayRequest): Effect.Effect<"sent" | "gone", PushNotificationSendFailure>;
  hiddenAgentIds(protocol: number, capabilities: ReadonlySet<string>, memberId: string): ReadonlySet<string>;
  memberActive(memberId: string): boolean;
  lastUseElsewhere(memberId: string, sessionId: string): number | null;
  awayAfterMs?: number;
  notifyDuringDesktopUse?: boolean;
  memberLevels?(memberId: string): {
    server: ServerNotificationLevel | null;
    agents: ReadonlyMap<string, ServerNotificationLevel>;
  };
  memberRules?(memberId: string): NotificationRules | null;
  requestReminderSent?(reminder: RequestReminder): void;
  atHostComputer(memberId: string, event: AgentEvent | null, awayAfterMs: number): boolean;
  liveActivityShows(
    sessionId: string,
    subject: PushNotificationSubject,
    alert: LiveActivityRelayPush["alert"],
    startedAt: number | null,
  ): boolean;
  replyNotificationSettled?(sessionId: string): void;
  channelForThread?(threadId: string): AgentNotificationChannel | null;
  randomBytes(size: number): Uint8Array;
  now?: () => number;
  logger?: { warn(message: string, ...values: unknown[]): void };
}

export interface PushNotificationViewer {
  memberId: string;
  protocol: number;
  capabilities: ReadonlySet<string>;
}

export interface PushNotificationSubject {
  agentId: string;
  kind: PushNotificationKind;
  sideThread?: boolean;
}

interface ReminderSubject {
  request: ReminderRequest;
  event: Exclude<ReminderRequest, { type: "provider-sign-in-wait" }> | null;
  agentId: string;
  kind: PushNotificationKind;
  channel: AgentNotificationChannel | null;
}

interface NotifiedReply {
  unreadCount: number;
  firstUnreadMessageId: string | null;
}

export interface NotifiedReplies {
  readonly sending: readonly string[];
  readonly sent: ReadonlyMap<string, NotifiedReply>;
}

interface HeldEvent {
  event: PushNotice;
  at: number;
}

interface Registration {
  stored: StoredPushRegistration;
  capabilities: ReadonlySet<string>;
  keys: PushNotificationKeys;
  connected: boolean;
  held: HeldEvent[];
  replies: { sending: string[]; sent: Map<string, NotifiedReply> };
  flushTimer: ReturnType<typeof setTimeout> | null;
}

export class PushNotificationService {
  readonly #options: PushNotificationOptions;
  readonly #now: () => number;
  readonly #registrations = new Map<string, Registration>();
  readonly #computerInput = new Map<string, { memberId: string; at: number }>();
  readonly #voiceCalls = new Map<
    string,
    { agentIds: ReadonlySet<string>; threadIds: ReadonlySet<string>; until: number }
  >();
  readonly #awayAfterMs: number;
  readonly #teammateQuestions = new TeammateQuestionHold();
  readonly #unansweredSends = new Set<string>();
  readonly #listener = (event: AgentEvent) => {
    this.#releaseAnswered(event);
    if (event.type === "runtime-snapshot") this.#teammateQuestions.synced("", event.snapshot);
    if (this.#teammateQuestions.holds("", event, (question) => this.#listener(question))) return;
    if (this.#registrations.size === 0 || !canDeliverAgentEvent(event)) return;
    Effect.runFork(this.#deliver(event).pipe(Effect.forkIn(this.#scope, { startImmediately: true })));
  };
  readonly #taskReportListener = (report: ShownTaskReport) => {
    const notice: TaskReportPushNotice = {
      type: "task-report-shown",
      turn: {
        type: "turn-completed",
        agentId: report.agentId,
        threadId: report.threadId,
        turnId: report.turnId,
        status: "completed",
      },
      answer: { id: report.messageId, text: report.text, createdAt: report.createdAt },
    };
    Effect.runFork(this.#deliver(notice).pipe(Effect.forkIn(this.#scope, { startImmediately: true })));
  };
  readonly #signInListener = (wait: ProviderSignInWait) => {
    const notice: SignInWaitNotice = { type: "provider-sign-in-wait", ...wait };
    Effect.runFork(this.#deliver(notice).pipe(Effect.forkIn(this.#scope, { startImmediately: true })));
  };
  readonly #mcpSignInListener = (wait: McpSignInWait) => {
    const notice: SignInWaitNotice = { type: "mcp-sign-in-wait", ...wait, server: redactText(wait.server) };
    Effect.runFork(this.#deliver(notice).pipe(Effect.forkIn(this.#scope, { startImmediately: true })));
  };
  #stopFollowUps: (() => void) | undefined;
  readonly #workflowListener = (notice: WorkflowNotice) => {
    const received: WorkflowPushNotice = { type: "workflow-notice", notice };
    Effect.runFork(this.#deliver(received).pipe(Effect.forkIn(this.#scope, { startImmediately: true })));
  };
  readonly #channelFailureListener = (failure: ChannelWorkFailure) => {
    const received: ChannelFailurePushNotice = { type: "channel-work-failed", failure };
    Effect.runFork(this.#deliver(received).pipe(Effect.forkIn(this.#scope, { startImmediately: true })));
  };
  #scope = Scope.makeUnsafe();
  #listening = false;
  #running = false;
  readonly #saves = new Set<Fiber.Fiber<void>>();

  constructor(options: PushNotificationOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#awayAfterMs = options.awayAfterMs ?? DESKTOP_USE_MS;
  }

  computerInput(sessionId: string, memberId: string, idleSeconds: number): boolean {
    const now = this.#now();
    const kept = Math.max(this.#awayAfterMs, LONGEST_AWAY_MS);
    for (const [other, input] of this.#computerInput) {
      if (now - input.at >= kept) this.#computerInput.delete(other);
    }
    const at = now - idleSeconds * 1_000;
    if (now - at < kept) this.#computerInput.set(sessionId, { memberId, at });
    else this.#computerInput.delete(sessionId);
    return [...this.#registrations.values()].some((registration) => registration.stored.memberId === memberId);
  }

  #lastUseElsewhere(memberId: string, sessionId: string): number | null {
    let last = this.#options.lastUseElsewhere(memberId, sessionId);
    for (const [other, input] of this.#computerInput) {
      if (other !== sessionId && input.memberId === memberId && (last === null || input.at > last)) last = input.at;
    }
    return last;
  }

  start(): void {
    this.#running = true;
    for (const stored of this.#options.store.list()) {
      if (!this.#registrations.has(stored.sessionId)) this.#add(stored, false);
    }
    this.#listen();
  }

  register(sessionId: string, viewer: PushNotificationViewer, target: PushTarget): void {
    if (!this.#running) return;
    const { memberId, protocol, capabilities } = viewer;
    const previous = this.#registrations.get(sessionId);
    const threadReplies = previous?.stored.threadReplies;
    const threadChoice = threadReplies === undefined ? {} : { threadReplies };
    const stored = { sessionId, memberId, protocol, capabilities: [...capabilities], ...threadChoice, ...target };
    if (!this.#add(stored, true, previous)) throw new Error("The notification secret is not valid.");
    const registration = this.#registrations.get(sessionId);
    if (registration && target.value.away) this.#scheduleFlush(registration);
    else if (registration) this.#dropHeld(registration);
    const token = target.value.token;
    for (const [other, registration] of this.#registrations) {
      if (other !== sessionId && token !== null && registration.stored.value.token === token) {
        this.#registrations.delete(other);
      }
    }
    this.#listen();
    this.#save();
  }

  notifiedReplies(sessionId: string): NotifiedReplies | null {
    return this.#registrations.get(sessionId)?.replies ?? null;
  }

  setThreadReplies(sessionId: string, replies: boolean): void {
    const registration = this.#registrations.get(sessionId);
    if (!this.#running || !registration) return;
    if (registration.stored.threadReplies === replies) return;
    registration.stored = { ...registration.stored, threadReplies: replies };
    this.#save();
  }

  remind(reminder: RequestReminder): void {
    if (!this.#running) return;
    const requests = reminder.requests.map(({ request }) => this.#reminderSubject(request));
    let sent = false;
    for (const registration of this.#registrations.values()) {
      const notice = this.#reminderNotice(registration, requests);
      if (!notice) continue;
      sent = true;
      Effect.runFork(
        this.#send(registration, notice.content, notice.shortBody).pipe(
          Effect.forkIn(this.#scope, { startImmediately: true }),
        ),
      );
    }
    if (sent) this.#options.requestReminderSent?.(reminder);
  }

  #reminderSubject(request: ReminderRequest): ReminderSubject {
    const event = request.type === "provider-sign-in-wait" ? null : request;
    const threadId = event ? agentEventRequestThread(event) : null;
    return {
      request,
      event,
      agentId: reminderRequestAgentId(request),
      kind: (event ? eventSubject(event, false)?.kind : null) ?? "sign-in",
      channel: threadId ? (this.#options.channelForThread?.(threadId) ?? null) : null,
    };
  }

  #reminderNotice(
    registration: Registration,
    requests: readonly ReminderSubject[],
  ): { content: PushNotificationContent; shortBody: string } | null {
    const { value, memberId } = registration.stored;
    if (registration.stored.platform !== "android" && registration.stored.value.token === null) return null;
    const now = this.#now();
    const reached = requests.filter(({ request, event, agentId }) =>
      this.#reaches(registration, request, agentId, {
        desktopNotifies: event !== null,
        hostEvent: event,
        now,
        only: registration,
      }),
    );
    if (reached.length === 0) return null;
    const agents = this.#options.agents.listAgents();
    const hidden = new Set(agents.filter((agent) => agent.hiddenAt !== undefined).map((agent) => agent.id));
    const rules = this.#options.memberRules?.(memberId) ?? null;
    const chosen = this.#options.memberLevels?.(memberId);
    const translate = translateFor(resolveLocale("system", value.locale));
    const shows = registration.capabilities.has(TEAM_CHANNEL_ATTENTION_CAPABILITY);
    const fixed: AgentNotificationContent[] = [];
    const previews: AgentNotificationContent[] = [];
    let kind: PushNotificationKind | null = null;
    for (const subject of reached) {
      const { request, event, agentId } = subject;
      const userHidden = hidden.has(agentId);
      const target = { agentId, channelId: subject.channel?.id ?? null };
      const ruleKind = event ? notificationKindForAgentEvent(event) : ("sign-in" as const);
      if (
        rules &&
        (!ruleKind ||
          notificationTargetMuted(rules, target, now) ||
          !notificationRulesAllow(rules, { kind: ruleKind, ...target }, "phone", now, userHidden))
      )
        continue;
      const level = rules
        ? "all"
        : agentNotificationLevel(chosen?.server ?? value.level, chosen?.agents ?? null, agentId, userHidden);
      const channel = shows ? subject.channel : null;
      const notice =
        request.type === "provider-sign-in-wait"
          ? notificationForSignInWait(request, agents, translate, level)
          : notificationForAgentEvent(request, agents, translate, level, null, channel);
      if (!notice) continue;
      const preview =
        event && value.preview
          ? notificationForAgentEvent(event, agents, translate, level, { reply: null, redact: redactText }, channel)
          : null;
      fixed.push(notice);
      previews.push(preview ?? notice);
      kind ??= subject.kind;
    }
    const short = notificationForRequestReminder(fixed, agents, translate);
    const notice = notificationForRequestReminder(previews, agents, translate);
    if (!short || !notice || !kind) return null;
    const { agentId, threadId, title, body } = notice;
    return { content: { serverId: value.serverId, agentId, threadId, kind, title, body }, shortBody: short.body };
  }

  setVoiceCall(sessionId: string, agentIds: readonly string[], threadIds: readonly string[]): void {
    if (agentIds.length === 0 || threadIds.length === 0) this.#voiceCalls.delete(sessionId);
    else
      this.#voiceCalls.set(sessionId, {
        agentIds: new Set(agentIds),
        threadIds: new Set(threadIds),
        until: this.#now() + PUSH_NOTIFICATION_VOICE_CALL_QUIET_MS,
      });
  }

  #inVoiceCall(sessionId: string, agentId: string, threadId: string, now: number): boolean {
    const call = this.#voiceCalls.get(sessionId);
    if (!call) return false;
    if (call.until <= now) {
      this.#voiceCalls.delete(sessionId);
      return false;
    }
    return call.agentIds.has(agentId) && call.threadIds.has(threadId);
  }

  disconnected(sessionId: string): void {
    const registration = this.#registrations.get(sessionId);
    if (!registration) return;
    registration.connected = false;
    this.#scheduleFlush(registration);
  }

  reconnected(sessionId: string): void {
    const registration = this.#registrations.get(sessionId);
    if (!registration) return;
    registration.connected = true;
    if (!registration.stored.value.away) this.#dropHeld(registration);
  }

  remove(sessionId: string): void {
    this.#computerInput.delete(sessionId);
    this.#voiceCalls.delete(sessionId);
    const registration = this.#registrations.get(sessionId);
    if (!this.#running || !registration) return;
    this.#dropHeld(registration);
    this.#registrations.delete(sessionId);
    this.#save();
  }

  readonly dispose = Effect.fn("PushNotifications.dispose")(function* (this: PushNotificationService) {
    this.#running = false;
    this.#teammateQuestions.clear();
    if (this.#listening) {
      this.#options.agents.off("event", this.#listener);
      this.#options.signInWaits?.off("signInWait", this.#signInListener);
      this.#options.signInWaits?.off("mcpSignInWait", this.#mcpSignInListener);
      this.#stopFollowUps?.();
      this.#stopFollowUps = undefined;
      this.#options.workflowNotices?.off("notice", this.#workflowListener);
      this.#options.taskReports?.off("taskReportShown", this.#taskReportListener);
      this.#options.channelFailures?.off("channelWorkFailed", this.#channelFailureListener);
    }
    this.#listening = false;
    for (const registration of this.#registrations.values()) this.#dropHeld(registration);
    this.#registrations.clear();
    this.#computerInput.clear();
    yield* Fiber.awaitAll([...this.#saves]);
    yield* Scope.close(this.#scope, Exit.void);
    this.#scope = Scope.makeUnsafe();
  }, Effect.uninterruptible);

  #add(stored: StoredPushRegistration, connected: boolean, previous?: Registration): boolean {
    const secret = decodeLiveActivityBytes(stored.value.secret);
    if (secret?.length !== LIVE_ACTIVITY_SECRET_BYTES) return false;
    if (previous) this.#clearFlush(previous);
    this.#registrations.set(stored.sessionId, {
      stored,
      capabilities: new Set(stored.capabilities),
      keys: pushNotificationKeys(secret),
      connected,
      held: previous?.held ?? [],
      replies: previous?.replies ?? { sending: [], sent: new Map() },
      flushTimer: null,
    });
    return true;
  }

  #deliver = Effect.fn("PushNotifications.deliver")(function* (
    this: PushNotificationService,
    received: PushNotice,
    only?: Registration,
  ) {
    if (received.type === "provider-sign-in-wait" || received.type === "mcp-sign-in-wait")
      return yield* this.#deliverSignInWait(received, only);
    if (received.type === "workflow-notice") return yield* this.#deliverWorkflowNotice(received, only);
    if (received.type === "usage-limit-reached") return yield* this.#deliverUsageLimit(received, only);
    if (received.type === "channel-work-failed") return yield* this.#deliverChannelFailure(received, only);
    if (
      received.type === "thread-turn-completed" &&
      (this.#options.taskReports?.taskReportShownInMainChat(received.taskId, received.turn.turnId) ||
        (teammateTurnCompleted(received.turn) && this.#options.taskReports?.startedByTeammate(received.taskId)))
    )
      return;
    const shown = received.type === "task-report-shown" ? received : null;
    const agentEvent = received.type === "task-report-shown" ? received.turn : received;
    if (teammateTurnCompleted(agentEvent)) return;
    const thread = agentEvent.type === "thread-turn-completed" ? agentEvent : null;
    const event = thread ? thread.turn : agentEvent;
    const subject = eventSubject(event, thread !== null);
    if (!subject) return;
    const now = this.#now();
    const desktopNotifies = !thread || thread.routine;
    const targets = (only ? [only] : [...this.#registrations.values()]).filter((registration) => {
      if (
        thread &&
        !thread.routine &&
        (!registration.capabilities.has(PUSH_NOTIFICATION_THREADS_CAPABILITY) ||
          (registration.stored.threadReplies === false &&
            !(
              registration.capabilities.has(NOTIFICATION_RULES_CAPABILITY) &&
              this.#options.memberRules?.(registration.stored.memberId)
            )))
      )
        return false;
      return this.#reaches(registration, received, subject.agentId, {
        desktopNotifies,
        hostEvent: desktopNotifies ? event : agentEvent,
        now,
        only,
        sideThread: thread !== null && !thread.routine,
      });
    });
    if (!targets.length) return;
    const agents = this.#options.agents.listAgents();
    const userHidden = agents.some((agent) => agent.id === subject.agentId && agent.hiddenAt !== undefined);
    const requestThread = agentEventRequestThread(event);
    const channel = requestThread ? (this.#options.channelForThread?.(requestThread) ?? null) : null;
    let answer: TaskReportPushNotice["answer"] | null | undefined;
    for (const registration of targets) {
      const { stored } = registration;
      const { value, memberId, sessionId } = stored;
      const translate = translateFor(resolveLocale("system", value.locale));
      const rules = this.#options.memberRules?.(memberId) ?? null;
      const kind = notificationKindForAgentEvent(event, { sideThread: thread !== null && !thread.routine });
      const target = { agentId: subject.agentId, channelId: channel?.id ?? null };
      if (rules && (!kind || !notificationRulesAllow(rules, { kind, ...target }, "phone", now, userHidden))) continue;
      const chosen = this.#options.memberLevels?.(memberId);
      const level = rules
        ? "all"
        : agentNotificationLevel(chosen?.server ?? value.level, chosen?.agents ?? null, subject.agentId, userHidden);
      const eventChannel = registration.capabilities.has(TEAM_CHANNEL_ATTENTION_CAPABILITY) ? channel : null;
      const fixed = notificationForAgentEvent(event, agents, translate, level, null, eventChannel);
      if (!fixed) continue;
      if (stored.platform !== "android") {
        const sound = soundOf(stored.value);
        const startedAt =
          stored.value.liveActivityStartedAt === null ? null : stored.value.liveActivityStartedAt * 1_000;
        if (
          event.type !== "error" &&
          event.type !== "routine-paused" &&
          this.#options.liveActivityShows(sessionId, subject, sound ? { sound } : null, startedAt)
        )
          continue;
        if (stored.value.token === null) continue;
      }
      const cardAgentId =
        stored.platform === "android" &&
        event.type === "turn-completed" &&
        event.status === "completed" &&
        agents.some((agent) => agent.id === subject.agentId && agent.threadId === fixed.threadId)
          ? subject.agentId
          : null;
      if (cardAgentId !== null) registration.replies.sending.push(cardAgentId);
      if (value.preview && subject.kind === "reply" && event.type === "turn-completed" && answer === undefined) {
        answer = shown ? shown.answer : yield* this.#answer(event, memberId, agents, thread?.taskId ?? null);
      }
      const reply = answer?.text ?? null;
      const notice = value.preview
        ? (notificationForAgentEvent(event, agents, translate, level, { reply, redact: redactText }, eventChannel) ??
          fixed)
        : fixed;
      const includeReply =
        value.preview && stored.platform !== "android" && subject.kind === "reply" && !subject.sideThread;
      const content: PushNotificationContent = {
        serverId: value.serverId,
        agentId: notice.agentId,
        threadId: notice.threadId,
        kind: subject.kind,
        title: notice.title,
        body: notice.body,
        ...(includeReply && answer ? replyFields(answer) : {}),
      };
      const requestKey = notificationRequestKey(sessionId, event);
      if (requestKey !== null) this.#unansweredSends.add(requestKey);
      yield* this.#send(registration, content, fixed.body, cardAgentId, requestKey).pipe(
        Effect.ensuring(Effect.sync(() => requestKey !== null && this.#unansweredSends.delete(requestKey))),
        Effect.forkIn(this.#scope, { startImmediately: true }),
      );
    }
  });

  #deliverSignInWait = Effect.fn("PushNotifications.deliverSignInWait")(function* (
    this: PushNotificationService,
    notice: SignInWaitNotice,
    only?: Registration,
  ) {
    const now = this.#now();
    const targets = (only ? [only] : [...this.#registrations.values()]).filter((registration) =>
      this.#reaches(registration, notice, notice.agentId, { desktopNotifies: false, hostEvent: null, now, only }),
    );
    if (!targets.length) return;
    const agents = this.#options.agents.listAgents();
    const userHidden = agents.some((agent) => agent.id === notice.agentId && agent.hiddenAt !== undefined);
    for (const registration of targets) {
      const { stored } = registration;
      const { value, memberId } = stored;
      if (stored.platform !== "android" && stored.value.token === null) continue;
      const rules = this.#options.memberRules?.(memberId) ?? null;
      const target = { kind: "sign-in" as const, agentId: notice.agentId, channelId: null };
      if (rules && !notificationRulesAllow(rules, target, "phone", now, userHidden)) continue;
      const chosen = this.#options.memberLevels?.(memberId);
      const level = rules
        ? "all"
        : agentNotificationLevel(chosen?.server ?? value.level, chosen?.agents ?? null, notice.agentId, userHidden);
      const translate = translateFor(resolveLocale("system", value.locale));
      const content = notificationForSignInWait(notice, agents, translate, level);
      if (!content) continue;
      const sealedContent: PushNotificationContent = {
        serverId: value.serverId,
        agentId: content.agentId,
        threadId: content.threadId,
        kind: "sign-in",
        title: content.title,
        body: content.body,
      };
      yield* this.#send(registration, sealedContent, content.body).pipe(
        Effect.forkIn(this.#scope, { startImmediately: true }),
      );
    }
  });

  #deliverUsageLimit = Effect.fn("PushNotifications.deliverUsageLimit")(function* (
    this: PushNotificationService,
    event: UsageLimitReachedEvent,
    only?: Registration,
  ) {
    const now = this.#now();
    const targets = (only ? [only] : [...this.#registrations.values()]).filter((registration) =>
      this.#reaches(registration, event, event.agentId, { desktopNotifies: true, hostEvent: event, now, only }),
    );
    if (!targets.length) return;
    const agents = this.#options.agents.listAgents();
    const withoutHostTimeZone = { ...event, resetsAt: null };
    for (const registration of targets) {
      const { stored } = registration;
      const { value, memberId } = stored;
      if (stored.platform !== "android" && value.token === null) continue;
      const rules = this.#options.memberRules?.(memberId) ?? null;
      if (rules && !notificationRulesAllowMutableKind(rules, null, "phone", now)) continue;
      const level = rules ? "all" : (this.#options.memberLevels?.(memberId).server ?? value.level);
      const locale = resolveLocale("system", value.locale);
      const notice = notificationForUsageLimit(
        withoutHostTimeZone,
        agents,
        translateFor(locale),
        createFormat(locale),
        level,
      );
      if (!notice) continue;
      const content: PushNotificationContent = {
        serverId: value.serverId,
        agentId: notice.agentId,
        threadId: notice.threadId,
        kind: USAGE_LIMIT_PUSH_KIND,
        title: notice.title,
        body: notice.body,
      };
      yield* this.#send(registration, content, notice.body).pipe(
        Effect.forkIn(this.#scope, { startImmediately: true }),
      );
    }
  });

  #deliverChannelFailure = Effect.fn("PushNotifications.deliverChannelFailure")(function* (
    this: PushNotificationService,
    received: ChannelFailurePushNotice,
    only?: Registration,
  ) {
    const { agentId, taskId } = received.failure;
    const work = this.#options.failedChannelWork?.(received.failure);
    const agents = this.#options.agents.listAgents();
    const agent = agents.find((candidate) => candidate.id === agentId);
    if (!work || !agent?.notifications) return;
    const { channel, threadId } = work;
    const now = this.#now();
    const hostEvent: AgentTurnCompletedEvent = {
      type: "turn-completed",
      agentId,
      threadId,
      turnId: taskId,
      status: "failed",
    };
    const targets = (only ? [only] : [...this.#registrations.values()]).filter(
      (registration) =>
        registration.capabilities.has(TEAM_CHANNEL_ATTENTION_CAPABILITY) &&
        this.#reaches(registration, received, agentId, { desktopNotifies: true, hostEvent, now, only }),
    );
    const userHidden = agent.hiddenAt !== undefined;
    for (const registration of targets) {
      const { stored } = registration;
      const { value, memberId } = stored;
      if (stored.platform !== "android" && stored.value.token === null) continue;
      const rules = this.#options.memberRules?.(memberId) ?? null;
      const chosen = this.#options.memberLevels?.(memberId);
      const allowed = rules
        ? notificationRulesAllow(rules, { kind: "channel", agentId, channelId: channel.id }, "phone", now, userHidden)
        : agentNotificationLevel(chosen?.server ?? value.level, chosen?.agents ?? null, agentId, userHidden) === "all";
      if (!allowed) continue;
      const translate = translateFor(resolveLocale("system", value.locale));
      const body = translate(received.failure.stopped ? "notification.workStopped" : "notification.failed");
      const content: PushNotificationContent = {
        serverId: value.serverId,
        agentId,
        threadId,
        kind: CHANNEL_FAILURE_PUSH_KIND,
        title: translate("notification.channelTitle", { agent: agent.name, channel: channel.name }),
        body,
      };
      yield* this.#send(registration, content, body).pipe(Effect.forkIn(this.#scope, { startImmediately: true }));
    }
  });

  #deliverPost(memberId: string, post: FollowUpPost): void {
    const notice: TaskReportPushNotice = {
      type: "task-report-shown",
      turn: {
        type: "turn-completed",
        agentId: post.agentId,
        threadId: post.threadId,
        turnId: post.turnId,
        status: "completed",
      },
      answer: { id: post.turnId, text: post.text, createdAt: post.createdAt },
    };
    for (const registration of this.#registrations.values()) {
      if (registration.stored.memberId !== memberId) continue;
      Effect.runFork(this.#deliver(notice, registration).pipe(Effect.forkIn(this.#scope, { startImmediately: true })));
    }
  }

  #deliverFollowUp = Effect.fn("PushNotifications.deliverFollowUp")(function* (
    this: PushNotificationService,
    memberId: string,
    event: Extract<AgentEvent, { type: "follow-ups-changed" }>,
    alertCapability?: string,
  ) {
    const now = this.#now();
    for (const registration of this.#registrations.values()) {
      const { stored } = registration;
      const { value } = stored;
      if (memberId !== stored.memberId || !registration.capabilities.has(FOLLOW_UPS_CAPABILITY)) continue;
      if (alertCapability && !registration.capabilities.has(alertCapability)) continue;
      if (stored.platform !== "android" && value.token === null) continue;
      if (
        !this.#reaches(registration, event, null, {
          desktopNotifies: true,
          hostEvent: null,
          now,
          only: undefined,
          sendWhileOpen: true,
        })
      )
        continue;
      const rules = this.#options.memberRules?.(memberId);
      const level = this.#options.memberLevels?.(memberId).server ?? value.level;
      if (
        rules
          ? !notificationRulesAllow(rules, { kind: "workflow", agentId: null, channelId: null }, "phone", now)
          : level !== "all"
      )
        continue;
      const translate = translateFor(resolveLocale("system", value.locale));
      const body = translate("followUps.alert");
      const content: PushNotificationContent = {
        serverId: value.serverId,
        agentId: "",
        threadId: null,
        kind: "follow-up",
        title: translate("followUps.title"),
        body,
      };
      yield* this.#send(registration, content, body).pipe(Effect.forkIn(this.#scope, { startImmediately: true }));
    }
  });

  #deliverWorkflowNotice = Effect.fn("PushNotifications.deliverWorkflowNotice")(function* (
    this: PushNotificationService,
    received: WorkflowPushNotice,
    only?: Registration,
  ) {
    const { notice } = received;
    const detail = yield* this.#options.workflowDetail?.(notice.workflowId) ?? Effect.succeed(null);
    const allows = this.#options.workflowAllows;
    if (!detail || !allows) return;
    const approval = notice.kind === "approval";
    const needsUser = approval || notice.kind === "failed";
    const now = this.#now();
    const targets = (only ? [only] : [...this.#registrations.values()]).filter((registration) => {
      const { memberId, protocol } = registration.stored;
      return (
        registration.capabilities.has(PUSH_NOTIFICATION_WORKFLOWS_CAPABILITY) &&
        this.#reaches(registration, received, null, {
          desktopNotifies: true,
          hostEvent: null,
          now,
          only,
          sendWhileOpen: true,
        }) &&
        allows(
          { memberId, protocol, capabilities: registration.capabilities },
          detail.graph,
          approval ? "chat" : "view",
        )
      );
    });
    for (const registration of targets) {
      const { stored } = registration;
      const { value, memberId } = stored;
      if (stored.platform !== "android" && value.token === null) continue;
      const rules = this.#options.memberRules?.(memberId) ?? null;
      const level = this.#options.memberLevels?.(memberId).server ?? value.level;
      if (rules) {
        const target = {
          kind: notice.kind === "output" ? ("workflow" as const) : notice.kind,
          agentId: null,
          channelId: null,
        };
        if (!notificationRulesAllow(rules, target, "phone", now)) continue;
      } else if (needsUser ? level === "nothing" : level !== "all") continue;
      const translate = translateFor(resolveLocale("system", value.locale));
      const fallback = workflowNoticeText(translate, notice.kind);
      const content: PushNotificationContent = {
        serverId: value.serverId,
        agentId: notice.workflowId,
        threadId: null,
        kind: "workflow",
        title: redactText(value.preview ? notice.workflowTitle : detail.title).trim(),
        body: (value.preview && plainPreview(redactText(notice.text))) || fallback,
      };
      yield* this.#send(registration, content, fallback).pipe(Effect.forkIn(this.#scope, { startImmediately: true }));
    }
  });

  #reaches(
    registration: Registration,
    received: PushNotice,
    agentId: string | null,
    delivery: {
      desktopNotifies: boolean;
      hostEvent: AgentEvent | null;
      now: number;
      only: Registration | undefined;
      sendWhileOpen?: boolean;
      sideThread?: boolean;
    },
  ): boolean {
    const { value, memberId, protocol, sessionId } = registration.stored;
    const { now } = delivery;
    const callThread = voiceCallThread(received);
    if (agentId !== null && callThread !== null && this.#inVoiceCall(sessionId, agentId, callThread, now)) return false;
    if (!value.away && registration.connected && !delivery.sendWhileOpen) {
      if (!delivery.only) this.#hold(registration, received, now);
      return false;
    }
    if (value.mutedUntil !== null && value.mutedUntil * 1_000 > now) return false;
    if (!this.#options.memberActive(memberId)) {
      this.remove(sessionId);
      return false;
    }
    if (agentId !== null && this.#options.hiddenAgentIds(protocol, registration.capabilities, memberId).has(agentId))
      return false;
    // BMO phone delivery keeps eligibility checks but does not depend on desktop activity.
    if (this.#options.notifyDuringDesktopUse) return true;
    const rules = this.#options.memberRules?.(memberId) ?? null;
    const awayAfterMs = rules ? notificationRulesAwayAfterMs(rules) : this.#awayAfterMs;
    if (awayAfterMs === null) return true;
    const desktopNotifies = delivery.desktopNotifies || (rules !== null && delivery.sideThread === true);
    const used = desktopNotifies
      ? this.#lastUseElsewhere(memberId, sessionId)
      : this.#options.lastUseElsewhere(memberId, sessionId);
    return !(
      (used !== null && now - used < awayAfterMs) ||
      this.#options.atHostComputer(memberId, delivery.hostEvent, awayAfterMs)
    );
  }

  #answer = Effect.fn("PushNotifications.answer")(function* (
    this: PushNotificationService,
    event: AgentTurnCompletedEvent,
    memberId: string,
    agents: readonly AgentSummary[],
    taskId: string | null,
  ) {
    let messages: ConversationMessage[] | null = null;
    if (taskId) {
      messages = yield* Effect.try(() => this.#options.agents.readTask(event.agentId, taskId).messages).pipe(
        Effect.catch(() => Effect.succeed(null)),
      );
    } else if (agents.find((agent) => agent.id === event.agentId)?.threadId === event.threadId) {
      const page = yield* this.#options.agents
        .readConversationPageFor(event.agentId, memberId, undefined, ANSWER_PAGE_SIZE)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      messages = page?.messages ?? null;
    }
    if (!messages) return null;
    const latest = latestTurnAnswer(messages, event.turnId);
    if (!latest?.text || isNoUpdateAnswer(latest.text)) return null;
    const { id, text, createdAt } = latest;
    return { id, text, createdAt };
  });

  #send = Effect.fn("PushNotifications.send")(function* (
    this: PushNotificationService,
    registration: Registration,
    content: PushNotificationContent,
    shortBody: string,
    cardAgentId: string | null = null,
    requestKey: string | null = null,
  ) {
    const { stored, keys } = registration;
    const seal = (notice: PushNotificationContent) => {
      const nonce = this.#options.randomBytes(LIVE_ACTIVITY_NONCE_BYTES);
      return sealPushNotification(notice, keys, nonce);
    };
    const { serverId, agentId, threadId, kind, title, body } = content;
    const destination = { serverId, agentId, threadId, kind };
    let sealed = sealWithPreview(content, seal) ?? seal({ ...destination, title, body });
    if (sealed.length > NOTIFICATION_SEALED_LIMIT) {
      sealed = seal({ ...destination, title: title.slice(0, 64), body: shortBody });
    }
    const request = relayRequest(stored, sealed, Math.floor(this.#now() / 1_000));
    if (!request) return;
    for (let attempt = 0; ; attempt += 1) {
      const result = yield* Effect.result(this.#options.send(request));
      if (cardAgentId !== null) {
        const sent = Result.isSuccess(result) && result.success === "sent";
        this.#replyAttempted(registration, cardAgentId, { sent, first: attempt === 0 });
      }
      if (Result.isSuccess(result)) {
        if (result.success === "gone" && this.#registrations.get(stored.sessionId) === registration) {
          this.remove(stored.sessionId);
        }
        return;
      }
      const delay = RESEND_DELAYS_MS[attempt];
      if (delay === undefined) {
        this.#options.logger?.warn("Push notification was not sent:", toLogValue(result.failure.cause));
        return;
      }
      yield* Effect.sleep(delay);
      if (requestKey !== null && !this.#unansweredSends.has(requestKey)) return;
      if (this.#registrations.get(stored.sessionId) !== registration) return;
    }
  });

  #replyAttempted(
    { stored, capabilities, replies }: Registration,
    agentId: string,
    { sent, first }: { sent: boolean; first: boolean },
  ): void {
    const waiting = first ? replies.sending.indexOf(agentId) : -1;
    if (waiting !== -1) replies.sending.splice(waiting, 1);
    if (sent) {
      const reads = this.#options.agents.listConversationReads(
        stored.memberId,
        markerExclusionsForCapabilities(capabilities),
      );
      const read = reads[agentId];
      if (read && read.unreadCount > 0) {
        const { unreadCount, firstUnreadMessageId } = read;
        replies.sent.set(agentId, { unreadCount, firstUnreadMessageId });
      } else replies.sent.delete(agentId);
    }
    this.#options.replyNotificationSettled?.(stored.sessionId);
  }

  #hold(registration: Registration, event: PushNotice, now: number): void {
    const held = registration.held.filter((item) => now - item.at < HELD_EVENT_MS);
    held.push({ event, at: now });
    registration.held = held.slice(-HELD_EVENT_LIMIT);
  }

  #dropHeld(registration: Registration): void {
    this.#clearFlush(registration);
    registration.held = [];
  }

  #clearFlush(registration: Registration): void {
    if (registration.flushTimer) clearTimeout(registration.flushTimer);
    registration.flushTimer = null;
  }

  #releaseAnswered(event: AgentEvent): void {
    const answered =
      event.type === "agent-input-resolved" || event.type === "browser-takeover-resolved"
        ? { agentId: event.agentId, requestId: event.requestId }
        : null;
    if (!answered) return;
    for (const [sessionId, registration] of this.#registrations) {
      this.#unansweredSends.delete(notificationRequestKey(sessionId, event) ?? "");
      registration.held = registration.held.filter(({ event: held }) => {
        const request = heldRequest(held);
        return !request || request.agentId !== answered.agentId || request.requestId !== answered.requestId;
      });
    }
  }

  #scheduleFlush(registration: Registration): void {
    if (!registration.held.length || registration.flushTimer) return;
    registration.flushTimer = setTimeout(() => {
      registration.flushTimer = null;
      if (this.#registrations.get(registration.stored.sessionId) !== registration) return;
      Effect.runFork(this.#flush(registration).pipe(Effect.forkIn(this.#scope, { startImmediately: true })));
    }, HELD_FLUSH_DELAY_MS);
  }

  #flush = Effect.fn("PushNotifications.flush")(function* (this: PushNotificationService, registration: Registration) {
    const { value, memberId } = registration.stored;
    if (!value.away && registration.connected) return;
    const now = this.#now();
    const held = registration.held.filter((item) => now - item.at < HELD_EVENT_MS);
    registration.held = [];
    if (!held.length) return;
    const snapshot = this.#options.agents.getRuntimeSnapshot();
    const exclusions = markerExclusionsForCapabilities(registration.capabilities);
    const reads = this.#options.agents.listConversationReads(memberId, exclusions);
    const threadReads = new Map<string, readonly AgentTaskReadState[]>();
    const threadUnread = (agentId: string, taskId: string): boolean | null => {
      let agentReads = threadReads.get(agentId);
      if (!agentReads) {
        agentReads = this.#options.agents.listTaskReads(
          agentId,
          memberId,
          exclusions,
          !registration.capabilities.has(ROUTINE_CARDS_CAPABILITY),
        );
        threadReads.set(agentId, agentReads);
      }
      const read = agentReads.find((candidate) => candidate.taskId === taskId);
      return read ? read.unreadCount > 0 : null;
    };
    const agents = this.#options.agents.listAgents();
    const sawScreen = registration.connected;
    for (const { event } of held) {
      const unseen = heldEventUnseen(event, snapshot, reads, agents, threadUnread);
      if (unseen === false || (unseen === null && sawScreen)) continue;
      yield* this.#deliver(event, registration);
    }
  });

  #save(): void {
    const registrations = [...this.#registrations.values()].map((registration) => registration.stored);
    const save = Effect.runFork(
      this.#options.store
        .replace(registrations)
        .pipe(
          Effect.catch((error) =>
            Effect.sync(() =>
              this.#options.logger?.warn("Push notification phones were not saved:", toLogValue(error.cause)),
            ),
          ),
        ),
    );
    this.#saves.add(save);
    save.addObserver(() => this.#saves.delete(save));
  }

  #listen(): void {
    if (this.#listening) return;
    this.#options.agents.on("event", this.#listener);
    this.#options.signInWaits?.on("signInWait", this.#signInListener);
    this.#options.signInWaits?.on("mcpSignInWait", this.#mcpSignInListener);
    this.#stopFollowUps = this.#options.followUps?.subscribe((memberId, event, posts, alertCapability) => {
      for (const post of posts) this.#deliverPost(memberId, post);
      if (!event.alert) return;
      Effect.runFork(
        this.#deliverFollowUp(memberId, event, alertCapability).pipe(
          Effect.forkIn(this.#scope, { startImmediately: true }),
        ),
      );
    });
    this.#options.workflowNotices?.on("notice", this.#workflowListener);
    this.#options.taskReports?.on("taskReportShown", this.#taskReportListener);
    this.#options.channelFailures?.on("channelWorkFailed", this.#channelFailureListener);
    this.#listening = true;
    for (const stop of this.#options.channelFailures?.takeUnheardChannelStops?.() ?? [])
      this.#channelFailureListener(stop);
  }
}

function voiceCallThread(received: PushNotice): string | null {
  if (received.type === "turn-completed") return received.threadId;
  if (received.type === "thread-turn-completed" || received.type === "task-report-shown")
    return received.turn.routineReport?.threadId ?? received.turn.threadId;
  return null;
}

function soundOf(value: StoredPushRegistration["value"]): NotificationSound | null {
  return value.sound === "none" ? null : value.sound;
}

function relayRequest(
  stored: StoredPushRegistration,
  sealed: string,
  timestamp: number,
): NotificationRelayRequest | null {
  const { sessionId, value } = stored;
  const sound = soundOf(value);
  if (stored.platform === "android") {
    return { platform: "android", push: { token: stored.value.token, sessionId, sealed, sound, timestamp } };
  }
  const { token, environment, locale } = stored.value;
  if (token === null) return null;
  const fallbackBody = mobileTranslateFor(resolveLocale("system", locale))("mobile.app.notification.unreadable");
  return { platform: "ios", push: { token, environment, sessionId, sealed, sound, timestamp, fallbackBody } };
}

function heldEventUnseen(
  event: PushNotice,
  snapshot: ReturnType<PushNotificationAgents["getRuntimeSnapshot"]>,
  reads: ReturnType<PushNotificationAgents["listConversationReads"]>,
  agents: readonly AgentSummary[],
  threadUnread: (agentId: string, taskId: string) => boolean | null,
): boolean | null {
  if (event.type === "error") return null;
  if (event.type === "task-report-shown") return (reads[event.turn.agentId]?.unreadCount ?? 0) > 0;
  if (event.type === "thread-turn-completed") {
    if (event.turn.status !== "completed") return null;
    const report = event.turn.routineReport;
    if (report?.taskId === null) return (reads[event.turn.agentId]?.unreadCount ?? 0) > 0;
    return threadUnread(event.turn.agentId, report?.taskId ?? event.taskId);
  }
  if (event.type === "provider-sign-in-wait" || event.type === "channel-work-failed") return true;
  if (event.type === "routine-paused") return (reads[event.agentId]?.unreadCount ?? 0) > 0;
  if (event.type !== "turn-completed") return true;
  if (event.status !== "completed") {
    return snapshot.failedTurns.some((failed) => failed.agentId === event.agentId && failed.turnId === event.turnId);
  }
  if (agents.find((agent) => agent.id === event.agentId)?.threadId !== event.threadId) return null;
  return (reads[event.agentId]?.unreadCount ?? 0) > 0;
}

function heldRequest(event: PushNotice): { agentId: string; requestId: string | number } | null {
  switch (event.type) {
    case "prompt":
      return { agentId: event.agentId, requestId: event.requestId };
    case "approval":
      return { agentId: event.approval.agentId, requestId: event.approval.requestId };
    case "browser-takeover-requested":
      return { agentId: event.request.agentId, requestId: event.request.requestId };
    default:
      return null;
  }
}

function canDeliverAgentEvent(event: AgentEvent): boolean {
  if (event.type === "usage-limit-reached") return true;
  if (teammateTurnCompleted(event)) return false;
  if (event.type === "thread-turn-completed") return eventSubject(event.turn, true) !== null;
  return eventSubject(event, false) !== null;
}

function eventSubject(event: AgentEvent, sideThread: boolean): PushNotificationSubject | null {
  if (!agentEventCanNotify(event)) return null;
  switch (event.type) {
    case "turn-completed":
      return { agentId: event.agentId, kind: event.status === "completed" ? "reply" : "failed", sideThread };
    case "prompt":
      return { agentId: event.agentId, kind: "input" };
    case "approval":
      return { agentId: event.approval.agentId, kind: "approval" };
    case "browser-takeover-requested":
      return { agentId: event.request.agentId, kind: "browser" };
    case "routine-paused":
      return { agentId: event.agentId, kind: "failed" };
    case "error":
      return event.agentId ? { agentId: event.agentId, kind: "failed" } : null;
    default:
      return null;
  }
}

function replyFields({ id, text, createdAt }: TaskReportPushNotice["answer"]) {
  const clean = redactText(text).trim();
  if (!clean) return {};
  const characters = [...clean];
  const identity = { messageId: id, createdAt };
  const maxLength = 1_500;
  if (characters.length <= maxLength) return { ...identity, previewText: clean };
  return { ...identity, previewText: shortenedReply(characters, maxLength - 1), previewTruncated: true };
}

function shortenedReply(characters: string[], keep: number): string {
  return `${characters.slice(0, keep).join("").trimEnd()}…`;
}

function sealWithPreview(
  notice: PushNotificationContent,
  encode: (notice: PushNotificationContent) => string,
): string | null {
  const complete = encode(notice);
  if (!notice.previewText || complete.length <= NOTIFICATION_SEALED_LIMIT) return complete;

  const characters = [...notice.previewText];
  let accepted = 0;
  let rejected = characters.length;
  let result: string | null = null;
  while (rejected - accepted > 1) {
    const length = Math.floor((accepted + rejected) / 2);
    const previewText = shortenedReply(characters, length);
    const candidate = encode({ ...notice, previewText, previewTruncated: true });
    if (candidate.length > NOTIFICATION_SEALED_LIMIT) {
      rejected = length;
    } else {
      accepted = length;
      result = candidate;
    }
  }
  return result;
}

export class PushNotificationSendFailure extends Schema.TaggedError<PushNotificationSendFailure>()(
  "PushNotificationSendFailure",
  { cause: Schema.Defect() },
) {}
