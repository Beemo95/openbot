import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type {
  AgentEvent,
  AgentProviderState,
  AgentRuntimeSnapshot,
  AgentSummary,
  NotificationException,
  NotificationRules,
} from "@openbot/contracts/ipc";
import type { AndroidLiveUpdateRelayPush, LiveActivityRelayPush } from "@openbot/contracts/live-activity-relay";
import { TEAM_CHANNEL_ATTENTION_CAPABILITY } from "@openbot/contracts/team-protocol/current";
import { FOLLOW_UPS_CAPABILITY, type FollowUpsEvent } from "@openbot/contracts/team-protocol/follow-ups-v1";
import { optionalRouteCodec } from "@openbot/contracts/team-protocol/optional-routes";
import { ASSISTANCE_CAPABILITY } from "@openbot/contracts/team-protocol/proactive-assistance-v1";
import { PUSH_NOTIFICATION_THREADS_CAPABILITY } from "@openbot/contracts/team-protocol/push-notification-threads-v1";
import {
  PUSH_NOTIFICATION_VOICE_CALL_QUIET_MS,
  PUSH_NOTIFICATION_VOICE_CALL_ROUTES,
} from "@openbot/contracts/team-protocol/push-notification-voice-call-v1";
import { createOpenBotLogger } from "@openbot/logging";
import {
  encodeLiveActivityBytes,
  LIVE_ACTIVITY_SECRET_BYTES,
  liveActivityKeys,
} from "@openbot/team-client/live-activity-seal";
import { defaultNotificationDefaults, notificationException } from "@openbot/team-client/notification-rules";
import { openPushNotification, pushNotificationKeys } from "@openbot/team-client/push-notification-seal";
import { Effect } from "effect";
import { openSealedLiveActivity } from "../apps/mobile/src/features/live-activity/model/live-activity-open";
import { ProviderSignInWaits } from "../src/backend/agent/provider-sign-in-waits";
import type { ChannelWorkFailure } from "../src/backend/channel-service";
import type { FollowUpPost } from "../src/backend/follow-ups/service";
import { LiveActivityPushService } from "../src/main/live-activity-push";
import {
  type NotificationRelayRequest,
  PushNotificationSendFailure,
  PushNotificationService,
} from "../src/main/push-notifications";
import { type E2eStep, makeStep } from "./e2e-report";

const OUT = resolve(import.meta.dirname, "../.openbot-build/push-notification-away-e2e");
const STEP_DEADLINE_MS = 20_000;
const MEMBER = "fixture-member";
const ANDROID = "android-session";
const IPHONE = "iphone-session";
const AGENT_A = "agent-a";
const AGENT_B = "agent-b";
const logger = createOpenBotLogger("push-notification-away-e2e");
const readOptions = {
  excludeRoutineEvents: true,
  excludeRoutineRunEvents: true,
  excludeHostedSiteEvents: true,
  excludeRoutineQuietAnswers: true,
};

const events = new EventEmitter<{ event: [AgentEvent] }>();
const state: {
  working: Set<string>;
  unread: Map<string, number>;
  failedTurns: { agentId: string; turnId: string }[];
  messageId: string;
  newestAgent: string | null;
} = { working: new Set(), unread: new Map(), failedTurns: [], messageId: "message", newestAgent: null };
const sent: NotificationRelayRequest[] = [];
const activityPushes: LiveActivityRelayPush[] = [];
const cards: AndroidLiveUpdateRelayPush[] = [];
const waiters = new Set<() => void>();
let failNextSend = false;
let clockOffset = 0;

function agentSummary(id: string): AgentSummary {
  return {
    id,
    name: id === AGENT_A ? "Agent A" : "Agent B",
    title: "",
    description: "",
    notifications: true,
    provider: "codex",
    model: "gpt-5.5",
    reasoningEffort: "medium",
    threadId: id,
    workspacePath: "",
    preview: "Done.",
    updatedAt: null,
    avatarSeed: id,
    avatarHue: null,
    avatarUrl: null,
  };
}

function snapshot(): AgentRuntimeSnapshot {
  return {
    agents: [AGENT_A, AGENT_B].map((id) => ({
      id,
      name: id === AGENT_A ? "Agent A" : "Agent B",
      notifications: true,
      preview: "Done.",
      updatedAt: "2026-10-30T00:00:00.000Z",
      avatarSeed: id,
      avatarHue: null,
      avatarUrl: null,
    })),
    activeTurns: [...state.working].map((agentId) => ({ agentId, threadId: agentId, turnId: `${agentId}-running` })),
    work: [],
    latestMessages: [...state.unread.keys()].map((agentId) => ({
      agentId,
      id: `${agentId}-${state.messageId}`,
      text: "Done.",
      createdAt: agentId === state.newestAgent ? "2026-10-30T00:00:01.000Z" : "2026-10-30T00:00:00.000Z",
    })),
    attentionComplete: true,
    pendingPrompts: [],
    pendingApprovals: [],
    pendingBrowserTakeovers: [],
    failedTurns: state.failedTurns,
  };
}

function reads() {
  return Object.fromEntries(
    [...state.unread].map(([agentId, unreadCount]) => [
      agentId,
      { unreadCount, firstUnreadMessageId: `${agentId}-${state.messageId}`, throughMessageId: null },
    ]),
  );
}

const agents = {
  on: (_name: "event", listener: (event: AgentEvent) => void) => events.on("event", listener),
  off: (_name: "event", listener: (event: AgentEvent) => void) => events.off("event", listener),
  listAgents: () => [agentSummary(AGENT_A), agentSummary(AGENT_B)],
  readConversationPageFor: () => Effect.die(new Error("Previews are off in this check.")),
  readTask: () => {
    throw new Error("Previews are off in this check.");
  },
  getRuntimeSnapshot: snapshot,
  listConversationReads: reads,
  listTaskReads: () => [],
};

const liveActivity = new LiveActivityPushService({
  agents,
  send: (push) =>
    Effect.sync(() => {
      activityPushes.push(push);
      return "sent" as const;
    }),
  sendAndroid: (push) =>
    Effect.sync(() => {
      cards.push(push);
      for (const wake of waiters) wake();
      return "sent" as const;
    }),
  notifiedReplies: (sessionId) => phones.notifiedReplies(sessionId),
  memberActive: (memberId) => memberId === MEMBER,
  randomBytes: (size) => new Uint8Array(randomBytes(size)),
});

const signInWaits = new ProviderSignInWaits((agentId) => agentId === AGENT_A || agentId === AGENT_B);

const followUps = new EventEmitter<{ changed: [string, FollowUpsEvent, readonly FollowUpPost[], string?] }>();
const channelFailures = new EventEmitter<{ channelWorkFailed: [ChannelWorkFailure] }>();
const failedTasks = new Set<string>();
let memberRules: NotificationRules | null = null;
let usedElsewhereAt: number | null = null;
let computerInUse = false;
let notifyWhileDesktopInUse = false;
const phones: PushNotificationService = new PushNotificationService({
  channelFailures,
  failedChannelWork: ({ taskId, agentId }) =>
    failedTasks.has(taskId) ? { channel: { id: "channel-1", name: "Launch" }, threadId: `channel-${agentId}` } : null,
  memberRules: () => memberRules,
  get notifyDuringDesktopUse() {
    return notifyWhileDesktopInUse;
  },
  followUps: {
    subscribe(listener) {
      followUps.on("changed", listener);
      return () => followUps.off("changed", listener);
    },
  },
  now: () => Date.now() + clockOffset,
  agents,
  signInWaits,
  store: { list: () => [], replace: () => Effect.void },
  send: (request) =>
    Effect.suspend(() => {
      if (failNextSend) {
        failNextSend = false;
        return Effect.fail(new PushNotificationSendFailure({ cause: new Error("Relay unavailable.") }));
      }
      sent.push(request);
      for (const wake of waiters) wake();
      return Effect.succeed("sent" as const);
    }),
  hiddenAgentIds: () => new Set(),
  memberActive: (memberId) => memberId === MEMBER,
  lastUseElsewhere: () => usedElsewhereAt,
  atHostComputer: () => computerInUse,
  liveActivityShows: (sessionId, subject, alert, startedAt) =>
    liveActivity.showsEvent(sessionId, subject, alert, startedAt),
  replyNotificationSettled: (sessionId) => liveActivity.replyNotificationSettled(sessionId),
  randomBytes: (size) => new Uint8Array(randomBytes(size)),
  logger,
});

const secrets = new Map([ANDROID, IPHONE].map((session) => [session, randomBytes(LIVE_ACTIVITY_SECRET_BYTES)]));
const androidSecret = encodeLiveActivityBytes(secrets.get(ANDROID) ?? new Uint8Array());
const iphoneSecret = encodeLiveActivityBytes(secrets.get(IPHONE) ?? new Uint8Array());

function openedContent(request: NotificationRelayRequest): {
  kind: string;
  agentId: string;
  threadId: string | null;
  title: string;
  body: string;
} {
  const secret = secrets.get(request.push.sessionId);
  assert.ok(secret, "A send went to an unknown phone.");
  const keys = pushNotificationKeys(secret);
  const text = openSealedLiveActivity(
    request.push.sealed,
    encodeLiveActivityBytes(keys.seal),
    encodeLiveActivityBytes(keys.tag),
  );
  assert.ok(text, "The phone cannot open the send.");
  return JSON.parse(text);
}

function opened(request: NotificationRelayRequest): string {
  const content = openedContent(request);
  return `${content.kind} ${content.agentId}`;
}

const providerState = (state: AgentProviderState) => ({
  providers: [{ id: "codex" as const, state, version: null, message: null }],
});

function registerAndroid(away: boolean, capabilities: string[] = [], level: "all" | "needs-me" = "all"): void {
  phones.register(
    ANDROID,
    { memberId: MEMBER, protocol: 7, capabilities: new Set(capabilities) },
    {
      platform: "android",
      value: {
        serverId: "fixture-server",
        token: "android-token-".padEnd(40, "x"),
        secret: androidSecret,
        locale: "en",
        away,
        level,
        mutedUntil: null,
        preview: false,
        sound: "default",
      },
    },
  );
}

function sendsUntil(sessionId: string, from: number, last: string): Promise<string[]> {
  return new Promise((resolveSends, reject) => {
    const deadline = setTimeout(() => {
      waiters.delete(check);
      reject(new Error(`No "${last}" send to ${sessionId} before the deadline.`));
    }, STEP_DEADLINE_MS);
    const check = () => {
      const matching = sent
        .slice(from)
        .filter((request) => request.push.sessionId === sessionId)
        .map(opened);
      if (!matching.includes(last)) return;
      clearTimeout(deadline);
      waiters.delete(check);
      resolveSends(matching);
    };
    waiters.add(check);
    check();
  });
}

function shownCard(push: AndroidLiveUpdateRelayPush): { event: string; urgent: boolean; view: string | null } {
  if (!push.sealed) return { event: push.event, urgent: push.urgent, view: null };
  const secret = secrets.get(ANDROID);
  assert.ok(secret, "The Android phone has no secret.");
  const keys = liveActivityKeys(secret);
  const text = openSealedLiveActivity(
    push.sealed,
    encodeLiveActivityBytes(keys.seal),
    encodeLiveActivityBytes(keys.tag),
  );
  assert.ok(text, "The phone cannot open the card.");
  const props = JSON.parse(text);
  return { event: push.event, urgent: push.urgent, view: `${props.mode} ${props.title} ${props.footer}`.trim() };
}

function cardAfter(from: number): Promise<ReturnType<typeof shownCard>> {
  return new Promise((resolveCard, reject) => {
    const deadline = setTimeout(() => {
      waiters.delete(check);
      reject(new Error("The card did not change before the deadline."));
    }, STEP_DEADLINE_MS);
    const check = () => {
      const push = cards[from];
      if (!push) return;
      clearTimeout(deadline);
      waiters.delete(check);
      resolveCard(shownCard(push));
    };
    waiters.add(check);
    check();
  });
}

function registerAndroidCard(): void {
  liveActivity.registerAndroid(
    ANDROID,
    { memberId: MEMBER, hiddenAgentIds: () => new Set(), readOptions },
    {
      serverId: "fixture-server",
      token: "android-token-".padEnd(40, "x"),
      secret: androidSecret,
      locale: "en",
      away: true,
      photos: [],
    },
  );
}

type TurnCompleted = Extract<AgentEvent, { type: "turn-completed" }>;
const reply = (
  agentId: string,
  turnId: string,
  origin: "user" | "agent" = "user",
  change: Partial<Pick<TurnCompleted, "threadId" | "status">> = {},
): TurnCompleted => ({
  type: "turn-completed",
  agentId,
  threadId: agentId,
  turnId,
  status: "completed",
  origin,
  ...change,
});
const sideReply = (agentId: string, turnId: string, origin?: "user" | "agent") =>
  reply(agentId, turnId, origin, { threadId: `${agentId}-side` });
const failure = (agentId: string, turnId: string, origin?: "user" | "agent") =>
  reply(agentId, turnId, origin, { status: "failed" });
const routinePaused = (agentId: string): AgentEvent => ({
  type: "routine-paused",
  agentId,
  routineId: "routine-1",
  name: "Morning report",
  reason: "sign-in",
});
const prompt = (requestId: number): AgentEvent => ({
  type: "prompt",
  requestId,
  agentId: AGENT_A,
  threadId: AGENT_A,
  turnId: "turn-prompt",
  questions: [{ id: "q", header: "Question", question: "Which one?", options: null, isSecret: false }],
});

const steps: E2eStep[] = [];
const step = makeStep(steps, { log: false });

let passed = false;
let error: string | undefined;
try {
  phones.start();

  await step("BMO sends to an away Android phone while the desktop is in use", async () => {
    computerInUse = true;
    notifyWhileDesktopInUse = true;
    try {
      registerAndroid(true);
      const from = sent.length;
      events.emit("event", reply(AGENT_B, "bmo-desktop-active"));
      assert.deepEqual(await sendsUntil(ANDROID, from, `reply ${AGENT_B}`), [`reply ${AGENT_B}`]);
    } finally {
      notifyWhileDesktopInUse = false;
      computerInUse = false;
    }
  });

  await step("Only a supported phone of the correct member receives a private follow-up alert", async () => {
    const from = sent.length;
    const alert = { type: "follow-ups-changed", ready: true, alert: true } as const;
    registerAndroid(true);
    followUps.emit("changed", MEMBER, alert, []);
    registerAndroid(true, [FOLLOW_UPS_CAPABILITY], "needs-me");
    followUps.emit("changed", MEMBER, alert, []);
    registerAndroid(true, [FOLLOW_UPS_CAPABILITY]);
    followUps.emit("changed", "a different member", alert, []);
    followUps.emit("changed", MEMBER, { ...alert, alert: false }, []);
    followUps.emit("changed", MEMBER, alert, []);
    const said = await sendsUntil(ANDROID, from, "follow-up ");
    assert.equal(said.length, 1);
    const request = sent[from];
    const secret = secrets.get(ANDROID);
    assert.ok(request && secret);
    const opened = openPushNotification(request.push.sealed, "fixture-server", pushNotificationKeys(secret));
    assert.deepEqual(opened, {
      serverId: "fixture-server",
      agentId: "",
      threadId: null,
      kind: "follow-up",
      title: "Proactivity",
      body: "An item needs your attention.",
    });
    return { encrypted: true, previews: false };
  });

  await step("Only a phone that can open a suggestion receives its private alert", async () => {
    const alert = { type: "follow-ups-changed", ready: false, alert: true } as const;
    for (const supported of [false, true]) {
      registerAndroid(true, supported ? [FOLLOW_UPS_CAPABILITY, ASSISTANCE_CAPABILITY] : [FOLLOW_UPS_CAPABILITY]);
      const from = sent.length;
      followUps.emit("changed", MEMBER, alert, [], ASSISTANCE_CAPABILITY);
      events.emit("event", reply(AGENT_B, `after-suggestion-${supported}`));
      const barrier = `reply ${AGENT_B}`;
      assert.deepEqual(await sendsUntil(ANDROID, from, barrier), supported ? ["follow-up ", barrier] : [barrier]);
    }
  });

  await step("A failed check-in sends the phone one private alert without an error preview", async () => {
    registerAndroid(true, [FOLLOW_UPS_CAPABILITY]);
    const from = sent.length;
    events.emit("event", { ...failure(AGENT_A, "failed-check-in"), quiet: true });
    followUps.emit("changed", MEMBER, { type: "follow-ups-changed", ready: true, alert: true }, []);
    events.emit("event", reply(AGENT_B, "next-check-in"));
    const said = await sendsUntil(ANDROID, from, `reply ${AGENT_B}`);
    assert.deepEqual(said, ["follow-up ", `reply ${AGENT_B}`]);
    const content = sent
      .slice(from)
      .filter((request) => request.push.sessionId === ANDROID)
      .map(openedContent);
    assert.equal(content[0]?.threadId, null);
    assert.equal(content[1]?.threadId, AGENT_B);
    return { notifications: said };
  });

  await step("A message that the agent wrote on its own reaches only that member as a normal reply", async () => {
    registerAndroid(true);
    const from = sent.length;
    const post: FollowUpPost = {
      agentId: AGENT_A,
      threadId: AGENT_A,
      turnId: "proactive-fixture",
      text: "The quote for Maya is due today at 15:00. Do you want a short note to send her?",
      createdAt: new Date().toISOString(),
    };
    const quiet = { type: "follow-ups-changed", ready: true, alert: false } as const;
    followUps.emit("changed", "a different member", quiet, [post]);
    followUps.emit("changed", MEMBER, quiet, [post]);
    const said = await sendsUntil(ANDROID, from, `reply ${AGENT_A}`);
    assert.equal(said.length, 1);
    const request = sent.slice(from).find((candidate) => candidate.push.sessionId === ANDROID);
    assert.ok(request);
    const content = openedContent(request);
    assert.equal(content.kind, "reply");
    assert.equal(content.agentId, AGENT_A);
    assert.equal(content.threadId, AGENT_A);
    return { kind: content.kind, title: content.title };
  });

  await step("an unread reply that came while the phone looked on screen goes out when its path fails", async () => {
    registerAndroid(false);
    const from = sent.length;
    state.unread.set(AGENT_A, 1);
    events.emit("event", reply(AGENT_A, "turn-1"));
    events.emit("event", sideReply(AGENT_B, "turn-1b"));
    assert.equal(sent.length, from);
    phones.disconnected(ANDROID);
    const said = await sendsUntil(ANDROID, from, `reply ${AGENT_B}`);
    assert.deepEqual(said, [`reply ${AGENT_A}`, `reply ${AGENT_B}`]);
    return { said };
  });

  await step(
    "a read reply, a reply in another thread and an answered question stay quiet, a failed turn goes out",
    async () => {
      phones.reconnected(ANDROID);
      registerAndroid(false);
      const from = sent.length;
      state.unread.set(AGENT_A, 0);
      events.emit("event", reply(AGENT_A, "turn-2"));
      events.emit("event", sideReply(AGENT_A, "turn-2b"));
      events.emit("event", prompt(7));
      events.emit("event", { type: "agent-input-resolved", kind: "prompt", requestId: 7, agentId: AGENT_A });
      events.emit("event", routinePaused(AGENT_A));
      state.failedTurns = [{ agentId: AGENT_B, turnId: "turn-3" }];
      events.emit("event", failure(AGENT_B, "turn-3"));
      registerAndroid(true);
      const said = await sendsUntil(ANDROID, from, `failed ${AGENT_B}`);
      assert.deepEqual(said, [`failed ${AGENT_B}`]);
      return { said };
    },
  );

  await step("a pause of a routine that the person did not read in the chat goes out", async () => {
    registerAndroid(false);
    const from = sent.length;
    state.failedTurns = [];
    state.unread.set(AGENT_B, 1);
    events.emit("event", routinePaused(AGENT_B));
    registerAndroid(true);
    const said = await sendsUntil(ANDROID, from, `failed ${AGENT_B}`);
    assert.deepEqual(said, [`failed ${AGENT_B}`]);
    state.unread.delete(AGENT_B);
    return { said };
  });

  await step("a phone that comes back at once does not get the kept events", async () => {
    registerAndroid(false);
    const from = sent.length;
    state.unread.set(AGENT_A, 1);
    events.emit("event", reply(AGENT_A, "turn-4"));
    registerAndroid(true);
    registerAndroid(false);
    events.emit("event", prompt(8));
    phones.disconnected(ANDROID);
    const said = await sendsUntil(ANDROID, from, `input ${AGENT_A}`);
    assert.deepEqual(said, [`input ${AGENT_A}`], "The reply that the app showed on screen went out.");
    return { said };
  });

  await step("a send that fails goes again", async () => {
    const from = sent.length;
    failNextSend = true;
    events.emit("event", prompt(9));
    const said = await sendsUntil(ANDROID, from, `input ${AGENT_A}`);
    assert.equal(failNextSend, false);
    assert.deepEqual(said, [`input ${AGENT_A}`]);
    return { said };
  });

  await step(
    "a turn that a teammate's message started stays quiet, a task result and a failed turn go out",
    async () => {
      registerAndroid(true, [PUSH_NOTIFICATION_THREADS_CAPABILITY]);
      const from = sent.length;
      state.unread.set(AGENT_B, 1);
      events.emit("event", reply(AGENT_B, "turn-teammate", "agent"));
      events.emit("event", {
        type: "thread-turn-completed",
        taskId: "task-1",
        routine: false,
        turn: sideReply(AGENT_A, "turn-task", "agent"),
      });
      state.failedTurns = [{ agentId: AGENT_B, turnId: "turn-teammate-failed" }];
      events.emit("event", failure(AGENT_B, "turn-teammate-failed", "agent"));
      const said = await sendsUntil(ANDROID, from, `failed ${AGENT_B}`);
      assert.deepEqual(said, [`reply ${AGENT_A}`, `failed ${AGENT_B}`]);
      return { said };
    },
  );

  await step("a teammate-started turn that answers the person's request goes out", async () => {
    const from = sent.length;
    state.unread.set(AGENT_A, 1);
    state.unread.set(AGENT_B, 1);
    events.emit("event", reply(AGENT_A, "turn-teammate-quiet", "agent"));
    events.emit("event", {
      type: "turn-completed",
      agentId: AGENT_B,
      threadId: AGENT_B,
      turnId: "turn-teammate-answer",
      status: "completed",
      origin: "agent",
      answersUser: true,
    });
    const said = await sendsUntil(ANDROID, from, `reply ${AGENT_B}`);
    assert.deepEqual(said, [`reply ${AGENT_B}`]);
    return { said };
  });

  await step("a Live Activity replaces the notification only of an event that it shows", async () => {
    phones.register(
      IPHONE,
      { memberId: MEMBER, protocol: 7, capabilities: new Set() },
      {
        value: {
          serverId: "fixture-server",
          token: "cd".repeat(32),
          environment: "development",
          secret: iphoneSecret,
          locale: "en",
          away: true,
          level: "all",
          mutedUntil: null,
          preview: false,
          sound: "default",
          liveActivityStartedAt: Math.floor(Date.now() / 1000),
        },
      },
    );
    liveActivity.register(
      IPHONE,
      { memberId: MEMBER, hiddenAgentIds: () => new Set(), readOptions },
      {
        serverId: "fixture-server",
        token: "ef".repeat(32),
        environment: "development",
        secret: iphoneSecret,
        locale: "en",
        away: true,
        photos: [],
      },
    );
    const from = sent.length;
    state.failedTurns = [];
    state.working.add(AGENT_B);
    state.unread.set(AGENT_A, 1);
    events.emit("event", reply(AGENT_A, "turn-5"));
    await sendsUntil(IPHONE, from, `reply ${AGENT_A}`);
    state.working.delete(AGENT_B);
    events.emit("event", reply(AGENT_A, "turn-6"));
    state.failedTurns = [{ agentId: AGENT_B, turnId: "turn-7" }];
    events.emit("event", failure(AGENT_B, "turn-7"));
    events.emit("event", routinePaused(AGENT_B));
    events.emit("event", failure(AGENT_A, "turn-8"));
    const said = await sendsUntil(IPHONE, from, `failed ${AGENT_A}`);
    assert.deepEqual(said, [`reply ${AGENT_A}`, `failed ${AGENT_B}`, `failed ${AGENT_A}`]);
    return { said };
  });

  await step("an Android notification of a reply ends the card and does not put the reply on it later", async () => {
    registerAndroid(true);
    state.failedTurns = [];
    state.unread.clear();
    state.working.add(AGENT_A);
    const start = cards.length;
    registerAndroidCard();
    assert.equal((await cardAfter(start)).view, "working Agent A");
    state.working.delete(AGENT_A);
    state.unread.set(AGENT_A, 1);
    const from = sent.length;
    events.emit("event", reply(AGENT_A, "turn-card-1"));
    assert.deepEqual(await sendsUntil(ANDROID, from, `reply ${AGENT_A}`), [`reply ${AGENT_A}`]);
    const ended = await cardAfter(start + 1);
    assert.deepEqual(ended, { event: "end", urgent: true, view: null });

    state.working.add(AGENT_B);
    const again = cards.length;
    registerAndroidCard();
    assert.equal((await cardAfter(again)).view, "working Agent B");
    state.working.delete(AGENT_B);
    state.unread.set(AGENT_B, 1);
    events.emit("event", reply(AGENT_B, "turn-card-2"));
    assert.deepEqual(await cardAfter(again + 1), { event: "end", urgent: true, view: null });

    state.working.add(AGENT_A);
    state.unread.delete(AGENT_B);
    const routine = cards.length;
    registerAndroidCard();
    assert.equal((await cardAfter(routine)).view, "working Agent A");
    state.working.delete(AGENT_A);
    state.unread.set(AGENT_A, 2);
    events.emit("event", {
      type: "thread-turn-completed",
      taskId: "task-routine",
      routine: true,
      turn: { ...sideReply(AGENT_A, "turn-card-3"), routineReport: { threadId: AGENT_A, taskId: null } },
    });
    assert.deepEqual(await cardAfter(routine + 1), { event: "end", urgent: true, view: null });
    return { ended };
  });

  await step("the Android card shows a reply that sent no notification, also after a failed send", async () => {
    state.unread.clear();
    state.messageId = "later-message";
    state.working.add(AGENT_A);
    const start = cards.length;
    registerAndroidCard();
    await cardAfter(start);
    state.working.delete(AGENT_A);
    state.unread.set(AGENT_A, 1);
    const quiet = sent.length;
    events.emit("event", reply(AGENT_A, "turn-card-quiet", "agent"));
    const quietCard = await cardAfter(start + 1);
    assert.equal(quietCard.view, "message Agent A 1 unread");
    assert.equal(sent.length, quiet);

    failNextSend = true;
    state.newestAgent = AGENT_B;
    state.unread.set(AGENT_B, 1);
    events.emit("event", reply(AGENT_B, "turn-card-failed"));
    const failedCard = await cardAfter(start + 2);
    assert.equal(failedCard.view, "message Agent B 2 unread");
    assert.equal(sent.length, quiet, "The failed send was counted as sent.");
    await sendsUntil(ANDROID, quiet, `reply ${AGENT_B}`);
    const resentCard = await cardAfter(start + 3);
    assert.equal(resentCard.view, "message Agent A 1 unread");
    liveActivity.remove(ANDROID);
    return { quietCard, failedCard, resentCard };
  });

  await step(
    "queued work that waits for provider sign-in sends one push to each phone until the provider is available again",
    async () => {
      state.failedTurns = [];
      const from = sent.length;
      signInWaits.note(AGENT_A, "codex");
      signInWaits.note(AGENT_A, "codex");
      signInWaits.statusChanged(providerState("checking"));
      signInWaits.statusChanged(providerState("sign-in-required"));
      signInWaits.note(AGENT_A, "codex");
      events.emit("event", failure(AGENT_B, "turn-sign-in-1"));
      const first = await sendsUntil(ANDROID, from, `failed ${AGENT_B}`);
      assert.deepEqual(first, [`sign-in ${AGENT_A}`, `failed ${AGENT_B}`]);
      const iphoneFirst = await sendsUntil(IPHONE, from, `sign-in ${AGENT_A}`);
      assert.deepEqual(
        iphoneFirst.filter((said) => said.startsWith("sign-in")),
        [`sign-in ${AGENT_A}`],
      );
      const content = sent
        .slice(from)
        .map(openedContent)
        .find((item) => item.kind === "sign-in");
      assert.equal(content?.title, "Agent A");
      assert.equal(content?.body, "Waits for ChatGPT sign-in.");
      const again = sent.length;
      signInWaits.statusChanged(providerState("available"));
      signInWaits.statusChanged(providerState("sign-in-required"));
      signInWaits.note(AGENT_A, "codex");
      events.emit("event", failure(AGENT_B, "turn-sign-in-2"));
      const second = await sendsUntil(ANDROID, again, `failed ${AGENT_B}`);
      assert.deepEqual(second, [`sign-in ${AGENT_A}`, `failed ${AGENT_B}`]);
      return { first, iphoneFirst, second, content };
    },
  );

  await step("with Needs me, an MCP server sign-in card sends a sign-in push that opens its thread", async () => {
    registerAndroid(true, [], "needs-me");
    const from = sent.length;
    signInWaits.noteMcp({ agentId: AGENT_B, threadId: "routine-thread", server: "Notion" });
    events.emit("event", failure(AGENT_A, "turn-mcp-sign-in"));
    events.emit("event", prompt(31));
    const said = await sendsUntil(ANDROID, from, `input ${AGENT_A}`);
    assert.deepEqual(said, [`sign-in ${AGENT_B}`, `input ${AGENT_A}`]);
    const content = sent
      .slice(from)
      .filter((request) => request.push.sessionId === ANDROID)
      .map(openedContent)
      .find((item) => item.kind === "sign-in");
    assert.equal(content?.title, "Agent B");
    assert.equal(content?.body, "Waits for Notion sign-in.");
    assert.equal(content?.threadId, "routine-thread");
    return { said, content };
  });

  await step("a voice call keeps the replies of its agents quiet until it ends or stops renewing", async () => {
    const codec = optionalRouteCodec(PUSH_NOTIFICATION_VOICE_CALL_ROUTES.set);
    assert.ok(codec, "The route has no codec.");
    assert.deepEqual(codec.request({ agentIds: [AGENT_A], threadIds: [AGENT_A] }), {
      agentIds: [AGENT_A],
      threadIds: [AGENT_A],
    });
    assert.deepEqual(codec.request({ agentIds: [], threadIds: [] }), { agentIds: [], threadIds: [] });
    assert.throws(() => codec.request({ agentIds: [""], threadIds: [] }));
    assert.throws(() => codec.request({ agentIds: [AGENT_A] }));
    assert.throws(() => codec.request({}));
    registerAndroid(true, [PUSH_NOTIFICATION_THREADS_CAPABILITY]);
    state.failedTurns = [];
    state.unread.set(AGENT_A, 1);
    state.unread.set(AGENT_B, 1);
    const from = sent.length;
    phones.setVoiceCall(ANDROID, [AGENT_A], [AGENT_A]);
    events.emit("event", reply(AGENT_A, "turn-call-1"));
    events.emit("event", prompt(21));
    events.emit("event", reply(AGENT_B, "turn-call-2"));
    const during = await sendsUntil(ANDROID, from, `reply ${AGENT_B}`);
    assert.deepEqual(during, [`input ${AGENT_A}`, `reply ${AGENT_B}`]);
    const otherThread = sent.length;
    state.unread.set(AGENT_A, 1);
    events.emit("event", {
      type: "thread-turn-completed",
      taskId: "task-call",
      routine: false,
      turn: sideReply(AGENT_A, "turn-call-side", "agent"),
    });
    const side = await sendsUntil(ANDROID, otherThread, `reply ${AGENT_A}`);
    assert.deepEqual(side, [`reply ${AGENT_A}`], "A reply in another thread of the agent stayed quiet.");
    const ended = sent.length;
    phones.setVoiceCall(ANDROID, [], []);
    events.emit("event", reply(AGENT_A, "turn-call-3"));
    const after = await sendsUntil(ANDROID, ended, `reply ${AGENT_A}`);
    assert.deepEqual(after, [`reply ${AGENT_A}`]);
    const stale = sent.length;
    phones.setVoiceCall(ANDROID, [AGENT_A], [AGENT_A]);
    clockOffset += PUSH_NOTIFICATION_VOICE_CALL_QUIET_MS;
    events.emit("event", reply(AGENT_A, "turn-call-4"));
    const expired = await sendsUntil(ANDROID, stale, `reply ${AGENT_A}`);
    assert.deepEqual(expired, [`reply ${AGENT_A}`]);
    return { during, after, expired };
  });

  await step("with Needs me, a usage limit sends its notice to each phone without the host's reset time", async () => {
    registerAndroid(true, [], "needs-me");
    const from = sent.length;
    events.emit("event", {
      type: "usage-limit-reached",
      agentId: AGENT_B,
      provider: "codex",
      resetsAt: Math.floor(Date.now() / 1000) + 3600,
      agentCount: 2,
    });
    events.emit("event", prompt(41));
    const said = await sendsUntil(ANDROID, from, `input ${AGENT_A}`);
    assert.deepEqual(said, [`failed ${AGENT_B}`, `input ${AGENT_A}`]);
    const iphone = await sendsUntil(IPHONE, from, `failed ${AGENT_B}`);
    const content = sent
      .slice(from)
      .filter((request) => request.push.sessionId === ANDROID)
      .map(openedContent)
      .find((item) => item.kind === "failed");
    assert.equal(content?.title, "ChatGPT account reached its limit");
    assert.equal(content?.body, "2 agents wait. OpenBot will try again later.");
    assert.equal(content?.threadId, AGENT_B);
    return { said, iphone, content };
  });

  await step("failed channel work sends one notification that names the channel (#39644)", async () => {
    const capabilities = [TEAM_CHANNEL_ATTENTION_CAPABILITY];
    const fail = (taskId: string, agentId = AGENT_A) => {
      failedTasks.add(taskId);
      channelFailures.emit("channelWorkFailed", { channelId: "channel-1", taskId, agentId, at: "2026-10-30" });
    };
    const quiet: string[] = [];
    const staysQuiet = async (name: string) => {
      const from = sent.length;
      fail(name);
      await new Promise((settled) => setTimeout(settled, 50));
      assert.equal(sent.length, from, `A phone got a notification: ${name}.`);
      quiet.push(name);
    };
    phones.remove(IPHONE);
    registerAndroid(true, capabilities);
    const from = sent.length;
    fail("task-1");
    assert.deepEqual(await sendsUntil(ANDROID, from, `failed ${AGENT_A}`), [`failed ${AGENT_A}`]);
    const request = sent[from];
    assert.ok(request);
    const { title, body, threadId, kind } = openedContent(request);
    assert.deepEqual(
      { title, body, threadId, kind },
      { title: "Agent A in Launch", body: "Stopped with an error.", threadId: `channel-${AGENT_A}`, kind: "failed" },
    );

    registerAndroid(true, []);
    await staysQuiet("a phone that cannot open a channel");
    registerAndroid(true, capabilities, "needs-me");
    await staysQuiet("the level Needs me");
    registerAndroid(true, capabilities);
    usedElsewhereAt = Date.now() + clockOffset;
    await staysQuiet("a person who uses another device");
    usedElsewhereAt = null;
    computerInUse = true;
    await staysQuiet("a person at the host computer");
    computerInUse = false;
    const rules = (...exceptions: NotificationException[]): NotificationRules => ({
      saved: true,
      defaults: { ...defaultNotificationDefaults(), updatedAt: 1 },
      exceptions,
    });
    memberRules = rules(notificationException("channel", "channel-1", "nothing"));
    await staysQuiet("a muted channel");
    memberRules = rules(notificationException("agent", AGENT_A, "nothing"));
    await staysQuiet("a muted agent");
    memberRules = rules();
    const allowed = sent.length;
    fail("task-2");
    await sendsUntil(ANDROID, allowed, `failed ${AGENT_A}`);
    memberRules = null;

    registerAndroid(false, capabilities);
    const held = sent.length;
    fail("task-3");
    fail("task-4", AGENT_B);
    failedTasks.delete("task-3");
    assert.equal(sent.length, held, "An open app got a notification.");
    phones.disconnected(ANDROID);
    const left = await sendsUntil(ANDROID, held, `failed ${AGENT_B}`);
    assert.deepEqual(left, [`failed ${AGENT_B}`], "Work that runs again still sent its failure.");
    return { title, body, threadId, quiet, left };
  });
  passed = true;
} catch (cause) {
  error = cause instanceof Error ? cause.message : String(cause);
} finally {
  await Effect.runPromise(phones.dispose());
  await Effect.runPromise(liveActivity.dispose());
  const listenersRemaining =
    events.listenerCount("event") +
    channelFailures.listenerCount("channelWorkFailed") +
    signInWaits.listenerCount("signInWait") +
    signInWaits.listenerCount("mcpSignInWait");
  if (listenersRemaining !== 0) passed = false;
  mkdirSync(OUT, { recursive: true });
  writeFileSync(
    join(OUT, "report.json"),
    `${JSON.stringify(
      {
        passed,
        surface: "PushNotificationService + LiveActivityPushService -> injected relay send",
        transport: "injected local send adapter; no account, APNs, FCM, provider, or model",
        steps,
        error,
        sends: sent.map((request) => ({ platform: request.platform, session: request.push.sessionId })),
        listenersRemaining,
      },
      null,
      2,
    )}\n`,
  );
}
logger.info(`push-notification-away-e2e: ${passed ? "passed" : "failed"} (${join(OUT, "report.json")})`);
process.exit(passed ? 0 : 1);
