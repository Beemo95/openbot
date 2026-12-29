import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type AgentSummary,
  type AgentTemplateDetail,
  decodeLibrarySkills,
  type SkillConversationEvent,
  WORKFLOW_BUILDER_AGENT_ID,
} from "@openbot/contracts/ipc";
import { AGENT_INSTALL_CAPABILITY, AGENT_INSTALL_ROUTES } from "@openbot/contracts/team-protocol/agent-install-v1";
import { sourceText } from "@openbot/i18n/source";
import { Cause, Effect, Exit, Schema } from "effect";
import { zipSync } from "fflate";
import { runLocalSkillTool } from "../src/backend/agent/skill-tools";
import { ToolOperationFailed } from "../src/backend/agent/tool-operation";
import { AgentLifecycleFailed } from "../src/backend/agent-service";
import { AgentTemplateService } from "../src/main/agent-template-service";
import { CentralAuthOperationError } from "../src/main/central-auth-effects";
import { localSkillLearner } from "../src/main/local-skill-learner";
import { LocalSkillLibrary } from "../src/main/local-skill-library";
import { localSkillTools } from "../src/main/local-skill-tools";
import { SkillMarketplaceFailure, SkillMarketplaceService } from "../src/main/skill-marketplace-service";
import { HttpError } from "../src/main/team-api/http-error";
import { routeAgentInstall } from "../src/main/team-api/route-agent-install";
import { agentSummary } from "./channel-service-e2e-support";

interface CaseReport {
  name: string;
  status: "pass" | "fail";
  reason?: string;
}

const report: {
  status: "running" | "pass" | "fail";
  cases: CaseReport[];
  events: SkillConversationEvent[];
  error?: string;
} = { status: "running", cases: [], events: [] };

const decodeLock = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      skills: Schema.Record(
        Schema.String,
        Schema.Struct({ version: Schema.Number, files: Schema.Record(Schema.String, Schema.String) }),
      ),
    }),
  ),
);

const decodeNotice = Schema.decodeUnknownSync(Schema.Struct({ notice: Schema.optional(Schema.String) }));

const decodeInstructionsFile = Schema.decodeUnknownSync(
  Schema.Struct({ state: Schema.String, instructionsFile: Schema.optional(Schema.String) }),
);

const SLUG = "report-format";
const ROOTS = [".agents/skills", ".claude/skills"];
const skillFile = (body: string) =>
  `---\nname: ${SLUG}\ndescription: Write the weekly report in the user's format.\n---\n${body}\n`;
const V1 = skillFile("1. Collect the numbers.\n2. Write a long summary.");
const V2 = skillFile("1. Collect the numbers.\n2. Write three bullets, no summary.");
const V3 = skillFile("1. Collect the numbers from the CSV column `total_eur`.\n2. Write three bullets, no summary.");

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

const namedSkill = (name: string, body: string) => `---\nname: ${name}\ndescription: Write a report.\n---\n${body}\n`;

const HELPER = "helper";
const helperFile = (body: string) => `---\nname: ${HELPER}\ndescription: Help with the task.\n---\n${body}\n`;
const NOTES = "---\nname: notes\ndescription: Keep notes.\n---\nWrite short notes.\n";
const MINE = helperFile("My own steps.");
const TEMPLATE_ALPHA = "TemplateAlpha_00000000";
const TEMPLATE_BRAVO = "TemplateBravo_00000000";
const TEMPLATE_CHARLIE = "TemplateCharl_00000000";
const TEMPLATE_DELTA = "TemplateDelta_00000000";
const decodeInstalled = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ agentId: Schema.String, name: Schema.String })),
);

function templateDetail(id: string, updatedAt: string, markdown: string[]): AgentTemplateDetail {
  return {
    id,
    name: "Helper Agent",
    title: "",
    description: "Help with the task.",
    avatarSeed: "helper-agent",
    avatarHue: null,
    avatarUrl: null,
    creatorName: "Template author",
    updatedAt,
    routines: [],
    skills: markdown.map((text) => {
      const name = text.match(/^name: "?([^"\n]+)"?$/mu)?.[1] ?? "";
      return { kind: "embedded", slug: name.toLowerCase().replaceAll(" ", "-"), name, markdown: text };
    }),
  };
}

const agent = (id: string, workspacePath: string): AgentSummary => agentSummary({ id, model: "gpt-5", workspacePath });

async function writeSkill(workspace: string, folder: string, text: string): Promise<void> {
  const path = join(workspace, folder, "SKILL.md");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

async function installed(workspace: string): Promise<{ version: number; texts: string[] } | null> {
  const lock = decodeLock(await readFile(join(workspace, ".openbot/skills-lock.json"), "utf8"));
  const entry = Object.values(lock.skills)[0];
  if (!entry) return null;
  const texts = await Promise.all(ROOTS.map((root) => readFile(join(workspace, root, SLUG, "SKILL.md"), "utf8")));
  return { version: entry.version, texts };
}

async function templateScenarios(
  base: string,
  agents: AgentSummary[],
  library: LocalSkillLibrary,
  service: SkillMarketplaceService,
  scenario: (name: string, check: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const templates = new Map<string, AgentTemplateDetail>();
  let failInstall = false;
  const marketplaceInstalls: string[] = [];
  const templateService = new AgentTemplateService(
    {
      requestAuthorized: (path, _init, decoder) =>
        Effect.sync(() => decoder(templates.get(decodeURIComponent(path.split("/").at(-1) ?? "")))),
      downloadAuthorized: () => Effect.die(new Error("A template in this test has no avatar.")),
      resolveApiUrl: (value) => value,
    },
    {
      listAgents: () => agents,
      listRoutines: () => [],
      resolveAvatar: () => null,
      createAgentProfile: (input) =>
        Effect.promise(async () => {
          const id = `template-agent-${randomUUID()}`;
          const workspace = join(base, id);
          await mkdir(workspace);
          const created = { ...agent(id, workspace), name: input.name };
          agents.push(created);
          return created;
        }),
      setAvatar: () => Effect.die(new Error("A template in this test has no avatar.")),
      createRoutine: () => ({ id: "routine" }),
      deleteAgent: (agentId) =>
        Effect.sync(() => {
          agents.splice(
            agents.findIndex((item) => item.id === agentId),
            1,
          );
        }),
    },
    {
      listTemplateSkills: () => Effect.succeed([]),
      installVersion: (input) => Effect.sync(() => marketplaceInstalls.push(input.skillId)),
      installPublicVersion: () => Effect.die("This test uses the configured account catalog."),
      library: () => library,
      installLocal: (input) =>
        failInstall
          ? Effect.fail(new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.folderTaken")) }))
          : service.installLocal(input),
    },
  );
  const server = createServer((request, response) => {
    const json = (status: number, value: object | null) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
      return "handled" as const;
    };
    routeAgentInstall(
      {
        request,
        response,
        method: request.method ?? "",
        url: new URL(request.url ?? "/", "http://127.0.0.1"),
        protocol: 1,
        capabilities: new Set([AGENT_INSTALL_CAPABILITY]),
        member: {
          id: "owner",
          username: "owner",
          email: null,
          name: null,
          role: "owner",
          createdAt: "2026-11-25T00:00:00.000Z",
          disabled: false,
        },
        token: "",
        sessionId: "",
        sessionExpiresAt: "",
        fromChrome: null,
        agentLevel: () => "manage",
        sentMessage: () => undefined,
        json,
        empty: (status) => {
          response.writeHead(status);
          response.end();
          return "handled";
        },
      },
      {
        agentTemplates: templateService,
        marketplaceAgents: { install: () => Effect.die(new Error("This test adds only templates.")) },
      },
      new Set(),
      () => false,
    ).catch((error: unknown) => json(error instanceof HttpError ? error.status : 500, {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  const install = async (templateId: string) => {
    const detail = templates.get(templateId);
    const response = await fetch(`http://127.0.0.1:${port}${AGENT_INSTALL_ROUTES.template}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ templateId, timezone: "UTC", expectedUpdatedAt: detail?.updatedAt }),
    });
    return { status: response.status, body: await response.text() };
  };
  const bySlug = async (slug: string) => (await Effect.runPromise(library.list())).find((skill) => skill.slug === slug);
  const installedSlugs = async (agentId: string) =>
    (await Effect.runPromise(service.listInstalled(agentId))).map((skill) => [skill.slug, skill.skillId, skill.state]);

  try {
    const mineWorkspace = join(base, "mine");
    await mkdir(mineWorkspace);
    agents.push(agent("mine", mineWorkspace));
    const bundle = (text: string) => zipSync({ "SKILL.md": new TextEncoder().encode(text) });
    const own = await Effect.runPromise(library.createFromBundle(bundle(MINE)));
    const notes = await Effect.runPromise(library.createFromBundle(bundle(NOTES)));
    await Effect.runPromise(service.installLocal({ agentId: "mine", skillId: own.id, revision: 1 }));
    let copyId = "";

    await scenario("a template keeps your own skill with the same name and adds its own copy", async () => {
      templates.set(
        TEMPLATE_ALPHA,
        templateDetail(TEMPLATE_ALPHA, "2026-11-25T00:00:00.000Z", [helperFile("The template's steps."), NOTES]),
      );
      const added = await install(TEMPLATE_ALPHA);
      assert.equal(added.status, 200);
      const { agentId } = decodeInstalled(added.body);
      assert.deepEqual(await Effect.runPromise(library.revisions(own.id)), [1]);
      assert.equal((await Effect.runPromise(library.get(own.id))).instructions, "My own steps.");
      assert.deepEqual(await installedSlugs("mine"), [[HELPER, own.id, "installed"]]);
      const copy = await bySlug(`${HELPER}-2`);
      assert.ok(copy);
      copyId = copy.id;
      assert.equal(copy.name, `${HELPER} 2`);
      assert.equal(copy.instructions, "The template's steps.");
      assert.equal(await Effect.runPromise(library.templateOrigin(copy.id, 1)), `${TEMPLATE_ALPHA}:${HELPER}`);
      assert.equal(await Effect.runPromise(library.templateOrigin(own.id, 1)), null);
      assert.deepEqual((await installedSlugs(agentId)).toSorted(), [
        [`${HELPER}-2`, copy.id, "installed"],
        ["notes", notes.id, "installed"],
      ]);
    });

    await scenario("adding the same template again revises only its own copy", async () => {
      templates.set(
        TEMPLATE_ALPHA,
        templateDetail(TEMPLATE_ALPHA, "2026-11-25T01:00:00.000Z", [helperFile("The template's new steps.")]),
      );
      assert.equal((await install(TEMPLATE_ALPHA)).status, 200);
      assert.deepEqual((await Effect.runPromise(library.revisions(copyId))).toSorted(), [1, 2]);
      assert.deepEqual(await Effect.runPromise(library.revisions(own.id)), [1]);
      assert.equal(await bySlug(`${HELPER}-3`), undefined);
      assert.deepEqual(await installedSlugs("mine"), [[HELPER, own.id, "installed"]]);
    });

    await scenario("a template skill named like an earlier copy does not change that copy", async () => {
      const other = "---\nname: helper 2\ndescription: Help with another task.\n---\nA different skill.\n";
      templates.set(TEMPLATE_ALPHA, templateDetail(TEMPLATE_ALPHA, "2026-11-25T01:30:00.000Z", [other]));
      assert.equal((await install(TEMPLATE_ALPHA)).status, 200);
      assert.deepEqual((await Effect.runPromise(library.revisions(copyId))).toSorted(), [1, 2]);
      assert.equal((await Effect.runPromise(library.get(copyId))).instructions, "The template's new steps.");
      const separate = await bySlug(`${HELPER}-2-2`);
      assert.ok(separate);
      assert.equal(separate.instructions, "A different skill.");
      assert.equal(await Effect.runPromise(library.templateOrigin(separate.id, 1)), `${TEMPLATE_ALPHA}:${HELPER}-2`);
    });

    await scenario("a different template with the same skill name adds a separate copy", async () => {
      templates.set(
        TEMPLATE_BRAVO,
        templateDetail(TEMPLATE_BRAVO, "2026-11-25T02:00:00.000Z", [
          helperFile("Another author's steps.").replace(`name: ${HELPER}`, `name: "${HELPER}"`),
        ]),
      );
      assert.equal((await install(TEMPLATE_BRAVO)).status, 200);
      const copy = await bySlug(`${HELPER}-3`);
      assert.ok(copy);
      assert.equal(copy.name, `${HELPER} 3`);
      assert.equal(copy.instructions, "Another author's steps.");
      assert.equal(await Effect.runPromise(library.templateOrigin(copy.id, 1)), `${TEMPLATE_BRAVO}:${HELPER}`);
      assert.deepEqual((await Effect.runPromise(library.revisions(copyId))).toSorted(), [1, 2]);
      assert.deepEqual(await Effect.runPromise(library.revisions(own.id)), [1]);
    });

    await scenario("a failed template add leaves no new skill", async () => {
      templates.set(
        TEMPLATE_CHARLIE,
        templateDetail(TEMPLATE_CHARLIE, "2026-11-25T03:00:00.000Z", [helperFile("Steps that do not install.")]),
      );
      const before = (await readdir(library.root)).toSorted();
      failInstall = true;
      const failed = await install(TEMPLATE_CHARLIE).finally(() => {
        failInstall = false;
      });
      assert.equal(failed.status, 409);
      assert.deepEqual((await readdir(library.root)).toSorted(), before);
      assert.equal(await bySlug(`${HELPER}-4`), undefined);
      assert.deepEqual(await Effect.runPromise(library.revisions(own.id)), [1]);
    });

    await scenario("adding a template again keeps the edits that somebody made to its copy", async () => {
      const edited = helperFile("The template's steps with my edit.").replace(`name: ${HELPER}`, `name: ${HELPER} 2`);
      await Effect.runPromise(library.reviseFromBundle(copyId, 2, bundle(edited)));
      const add = async (updatedAt: string, text: string) => {
        templates.set(TEMPLATE_ALPHA, templateDetail(TEMPLATE_ALPHA, updatedAt, [helperFile(text)]));
        assert.equal((await install(TEMPLATE_ALPHA)).status, 200);
      };
      await add("2026-11-25T04:00:00.000Z", "The template's third steps.");
      assert.equal((await Effect.runPromise(library.get(copyId))).instructions, "The template's steps with my edit.");
      assert.equal((await Effect.runPromise(library.revisions(copyId))).length, 3);
      const fresh = await bySlug(`${HELPER}-4`);
      assert.ok(fresh);
      assert.equal(fresh.instructions, "The template's third steps.");
      for (const [updatedAt, text] of [
        ["2026-11-25T05:00:00.000Z", "The template's fourth steps."],
        ["2026-11-25T06:00:00.000Z", "The template's fifth steps."],
      ] as const)
        await add(updatedAt, text);
      assert.equal((await Effect.runPromise(library.revisions(fresh.id))).length, 3);
      assert.equal((await Effect.runPromise(library.get(fresh.id))).instructions, "The template's fifth steps.");
      assert.equal(await bySlug(`${HELPER}-5`), undefined);
    });

    await scenario("a renamed copy does not take the folder of a Marketplace skill in the same template", async () => {
      const detail = templateDetail(TEMPLATE_DELTA, "2026-11-25T07:00:00.000Z", [
        NOTES.replace("Write short notes.", "Write long notes."),
      ]);
      templates.set(TEMPLATE_DELTA, {
        ...detail,
        skills: [
          ...detail.skills,
          {
            kind: "marketplace",
            skillId: "market-notes",
            versionId: "1",
            slug: "notes-2",
            name: "notes 2",
            version: 1,
          },
        ],
      });
      assert.equal((await install(TEMPLATE_DELTA)).status, 200);
      assert.deepEqual(marketplaceInstalls, ["market-notes"]);
      assert.equal(await bySlug("notes-2"), undefined);
      assert.equal((await bySlug("notes-3"))?.instructions, "Write long notes.");
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function main(): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "openbot-skill-revision-"));
  const callerWorkspace = join(base, "caller");
  const otherWorkspace = join(base, "other");
  const learnerWorkspace = join(base, "learner");
  const repairWorkspace = join(base, "repair");
  const pathsWorkspace = join(base, "paths");
  const readerWorkspace = join(base, "reader");
  const fullWorkspace = join(base, "full");
  const raceWorkspace = join(base, "race");
  await mkdir(callerWorkspace);
  await mkdir(otherWorkspace);
  await mkdir(learnerWorkspace);
  await mkdir(repairWorkspace);
  await mkdir(pathsWorkspace);
  await mkdir(readerWorkspace);
  await mkdir(fullWorkspace);
  await mkdir(raceWorkspace);
  const agents: AgentSummary[] = [
    agent("caller", callerWorkspace),
    agent("other", otherWorkspace),
    agent("learner", learnerWorkspace),
    agent("repair", repairWorkspace),
    agent("paths", pathsWorkspace),
    agent("reader", readerWorkspace),
    { ...agent("claude-reader", readerWorkspace), provider: "claude" },
    agent("full", fullWorkspace),
    agent("race", raceWorkspace),
  ];
  const library = new LocalSkillLibrary(join(base, "library"), () => agents);
  const network = () => Effect.die(new Error("A local skill must not use the marketplace."));
  const serviceFor = (skillLibrary: LocalSkillLibrary, skillLimit?: () => number) =>
    new SkillMarketplaceService(
      { requestAuthorized: network, downloadAuthorized: network, resolveApiUrl: (value) => value },
      () => agents,
      () => Effect.void,
      skillLibrary,
      undefined,
      skillLimit,
    );
  const service = serviceFor(library);
  const tools = localSkillTools(service);
  const refreshFails = new SkillMarketplaceService(
    { requestAuthorized: network, downloadAuthorized: network, resolveApiUrl: (value) => value },
    () => agents,
    () =>
      Effect.fail(new AgentLifecycleFailed({ operation: "refresh", cause: new Error("The agent did not refresh.") })),
    library,
  );
  const learner = localSkillLearner(refreshFails);
  const learnerLock = async () =>
    decodeLock(await readFile(join(learnerWorkspace, ".openbot/skills-lock.json"), "utf8")).skills;
  const runWith = (skillTools: ReturnType<typeof localSkillTools>) => (agentId: string, tool: string, args: unknown) =>
    Effect.runPromiseExit(
      runLocalSkillTool(
        skillTools,
        agentId,
        tool,
        args,
        (target) => target ?? agentId,
        (event) => report.events.push(event),
      ),
    );
  const run = runWith(tools);
  const runOn = (platform: NodeJS.Platform) =>
    runWith(
      localSkillTools(serviceFor(new LocalSkillLibrary(join(base, `${platform}-library`), () => agents, platform))),
    );
  const refusedFolder = (exit: Exit.Exit<unknown, unknown>) =>
    Exit.isFailure(exit) &&
    String(exit.cause).includes("Use a relative skill folder inside the current agent workspace.");
  let skillId = "";
  const SKILL_LIMIT = 4;
  const limitedLibrary = new LocalSkillLibrary(join(base, "limited-library"), () => agents);
  const runLimited = runWith(localSkillTools(serviceFor(limitedLibrary, () => SKILL_LIMIT)));
  const librarySize = async () => (await Effect.runPromise(limitedLibrary.list())).length;
  const createNamed = async (agentId: string, workspace: string, name: string, folder = `drafts/${name}`) => {
    await writeSkill(workspace, folder, namedSkill(name, "Do it."));
    return runLimited(agentId, "create_skill", { sourcePath: folder });
  };
  const lockPath = (workspace: string) => join(workspace, ".openbot/skills-lock.json");
  const lockSize = async (workspace: string) =>
    Object.keys(decodeLock(await readFile(lockPath(workspace), "utf8")).skills).length;
  const refusedAtLimit = (exit: Exit.Exit<unknown, unknown>) =>
    Exit.isFailure(exit) &&
    String(exit.cause).includes(`up to ${SKILL_LIMIT} skills`) &&
    !String(exit.cause).includes("was saved");

  async function scenario(name: string, check: () => Promise<void>): Promise<void> {
    try {
      await check();
      report.cases.push({ name, status: "pass" });
    } catch (error) {
      const reason = error instanceof assert.AssertionError ? "Assertion failed." : "An operation failed.";
      report.cases.push({ name, status: "fail", reason });
    }
  }

  try {
    await scenario("create installs revision 1 for the caller", async () => {
      await writeSkill(callerWorkspace, "drafts/v1", V1);
      const created = await run("caller", "create_skill", { sourcePath: "drafts/v1" });
      assert.ok(Exit.isSuccess(created));
      skillId = report.events.at(-1)?.skillId ?? "";
      assert.match(skillId, /^local-skill-/u);
      assert.deepEqual(await installed(callerWorkspace), { version: 1, texts: [V1, V1] });
      assert.ok(Exit.isSuccess(await run("caller", "install_local_skill", { agentId: "other", skillId, revision: 1 })));
      assert.deepEqual(await installed(otherWorkspace), { version: 1, texts: [V1, V1] });
    });

    await scenario("revise installs the new revision for the caller only", async () => {
      await writeSkill(callerWorkspace, "drafts/v2", V2);
      const before = report.events.length;
      const revised = await run("caller", "revise_skill", { skillId, expectedRevision: 1, sourcePath: "drafts/v2" });
      assert.ok(Exit.isSuccess(revised));
      assert.deepEqual(
        report.events.slice(before).map((event) => [event.action, event.revision]),
        [["revised", 2]],
      );
      assert.deepEqual(await installed(callerWorkspace), { version: 2, texts: [V2, V2] });
      assert.deepEqual(await installed(otherWorkspace), { version: 1, texts: [V1, V1] });
    });

    await scenario("revise from the agent's edited installed copy", async () => {
      await writeFile(join(callerWorkspace, ".agents/skills", SLUG, "SKILL.md"), V3);
      const revised = await run("caller", "revise_skill", {
        skillId,
        expectedRevision: 2,
        sourcePath: `.agents/skills/${SLUG}`,
      });
      assert.ok(Exit.isSuccess(revised));
      assert.deepEqual(await installed(callerWorkspace), { version: 3, texts: [V3, V3] });
    });

    await scenario("a user's edit of the installed copy is kept", async () => {
      const edited = `${V3}\nMy own note.\n`;
      await writeFile(join(callerWorkspace, ".claude/skills", SLUG, "SKILL.md"), edited);
      await writeSkill(callerWorkspace, "drafts/v4", V2);
      const revised = await run("caller", "revise_skill", { skillId, expectedRevision: 3, sourcePath: "drafts/v4" });
      assert.ok(Exit.isFailure(revised));
      assert.ok(String(revised.cause).includes("was saved as revision 4"));
      assert.equal((await Effect.runPromise(library.get(skillId))).version, 4);
      assert.equal(await readFile(join(callerWorkspace, ".claude/skills", SLUG, "SKILL.md"), "utf8"), edited);
      assert.equal(await readFile(join(callerWorkspace, ".agents/skills", SLUG, "SKILL.md"), "utf8"), V3);
    });

    await scenario("revise replaces a damaged latest revision", async () => {
      const skill = (body: string, name = "damaged-check") =>
        `---\nname: ${name}\ndescription: Check a damaged revision.\n---\n${body}\n`;
      await writeSkill(repairWorkspace, "drafts/first", skill("First."));
      assert.ok(Exit.isSuccess(await run("repair", "create_skill", { sourcePath: "drafts/first" })));
      const id = report.events.at(-1)?.skillId ?? "";
      const bundlePath = (revision: number) => join(base, "library", id, String(revision), "bundle.zip");
      const reviseFrom = (sourcePath: string, expectedRevision: number) =>
        run("repair", "revise_skill", { skillId: id, expectedRevision, sourcePath });
      const refusal = (text: string) => (exit: Exit.Exit<unknown, unknown>) =>
        assert.ok(Exit.isFailure(exit) && String(exit.cause).includes(text));
      const damaged = (revision: string) => sourceText("error.skill.localRevisionDamaged", { revision });

      await writeFile(bundlePath(1), "");
      await writeSkill(repairWorkspace, "drafts/next", skill("Next."));
      refusal(damaged("1"))(await reviseFrom("drafts/next", 1));

      await writeFile(bundlePath(1), zipSync({ "SKILL.md": new TextEncoder().encode(skill("First.")) }));
      let revision = 1;
      for (const contents of [new Uint8Array(0), new Uint8Array(200)]) {
        assert.ok(Exit.isSuccess(await reviseFrom("drafts/next", revision)));
        revision += 1;
        await writeFile(bundlePath(revision), contents);
        refusal(damaged(String(revision)))(await run("repair", "read_local_skill", { skillId: id }));
        await writeSkill(repairWorkspace, "drafts/renamed", skill("Next.", "other-name"));
        refusal(sourceText("error.skill.localKeepName"))(await reviseFrom("drafts/renamed", revision));
        refusal(`Its latest revision is ${revision}.`)(await reviseFrom("drafts/next", revision - 1));
      }
      const replacement = await Effect.runPromise(library.create("repair", "drafts/next"));
      refusal(sourceText("error.skill.localNameTaken"))(await reviseFrom("drafts/next", revision));
      await Effect.runPromise(library.delete(replacement.id));
      await writeSkill(repairWorkspace, "drafts/last", skill("Last."));
      assert.ok(Exit.isSuccess(await reviseFrom("drafts/last", revision)));
      const saved = await Effect.runPromise(library.get(id));
      assert.equal(saved.version, revision + 1);
      assert.equal(saved.instructions, "Last.");
      assert.ok((await Effect.runPromise(library.list())).some((listed) => listed.id === id));
      for (const root of ROOTS)
        assert.equal(await readFile(join(repairWorkspace, root, "damaged-check/SKILL.md"), "utf8"), skill("Last."));
    });

    await scenario("read_local_skill points to an installed Marketplace skill", async () => {
      const offline = () =>
        Effect.fail(new CentralAuthOperationError({ cause: new Error("The marketplace is offline.") }));
      const readerTools = localSkillTools(
        new SkillMarketplaceService(
          { requestAuthorized: offline, downloadAuthorized: offline, resolveApiUrl: (value) => value },
          () => agents,
          () => Effect.void,
          library,
        ),
      );
      const readAs = (agentId: string, args: unknown) =>
        Effect.runPromiseExit(runLocalSkillTool(readerTools, agentId, "read_local_skill", args, () => agentId));
      const read = (args: unknown) => readAs("reader", args);
      const entry = (slug: string, enabled: boolean) => ({
        skillId: `openbot-curated-skill-${slug}`,
        slug,
        name: slug,
        version: 1,
        bundleSha256: hash(slug),
        receiptId: `receipt-${slug}`,
        files: { "SKILL.md": hash(V1) },
        enabled,
      });
      for (const root of ROOTS) await writeSkill(readerWorkspace, `${root}/notes`, V1);
      await writeSkill(readerWorkspace, ".openbot/skills-disabled/drafts", V1);
      await writeSkill(readerWorkspace, ".claude/skills/damaged", V2);
      await writeFile(
        join(readerWorkspace, ".openbot/skills-lock.json"),
        JSON.stringify({
          version: 1,
          skills: {
            "openbot-curated-skill-notes": entry("notes", true),
            "openbot-curated-skill-drafts": entry("drafts", false),
            "openbot-curated-skill-damaged": { ...entry("damaged", true), version: "1" },
          },
        }),
      );

      const enabled = await read({ skillId: "openbot-curated-skill-notes" });
      assert.ok(Exit.isSuccess(enabled));
      assert.deepEqual(enabled.value, {
        id: "openbot-curated-skill-notes",
        name: "notes",
        origin: "marketplace",
        enabled: true,
        state: "installed",
        installedVersion: 1,
        instructionsFile: ".agents/skills/notes/SKILL.md",
      });
      assert.equal(await readFile(join(readerWorkspace, ".agents/skills/notes/SKILL.md"), "utf8"), V1);

      const disabled = await read({ skillId: "openbot-curated-skill-drafts" });
      assert.ok(Exit.isSuccess(disabled));
      assert.deepEqual(disabled.value, {
        id: "openbot-curated-skill-drafts",
        name: "drafts",
        origin: "marketplace",
        enabled: false,
        state: "installed",
        installedVersion: 1,
      });

      const otherRevision = await read({ skillId: "openbot-curated-skill-notes", revision: 2 });
      assert.ok(Exit.isFailure(otherRevision));
      assert.ok(String(otherRevision.cause).includes("Skill not found."));

      const fileOf = async (agentId: string) => {
        const exit = await readAs(agentId, { skillId: "openbot-curated-skill-notes" });
        assert.ok(Exit.isSuccess(exit));
        return decodeInstructionsFile(exit.value);
      };
      const claudeCopy = ".claude/skills/notes/SKILL.md";
      await rm(join(readerWorkspace, claudeCopy));
      assert.deepEqual(await fileOf("reader"), { state: "needs-repair" });
      await writeFile(join(readerWorkspace, claudeCopy), V2);
      assert.deepEqual(await fileOf("reader"), {
        state: "modified",
        instructionsFile: ".agents/skills/notes/SKILL.md",
      });
      assert.deepEqual(await fileOf("claude-reader"), { state: "modified", instructionsFile: claudeCopy });
      await rm(join(readerWorkspace, ".agents/skills/notes"), { recursive: true });
      assert.deepEqual(await fileOf("reader"), { state: "modified", instructionsFile: claudeCopy });

      const damaged = await read({ skillId: "openbot-curated-skill-damaged" });
      assert.ok(Exit.isSuccess(damaged));
      assert.deepEqual(damaged.value, {
        id: "openbot-curated-skill-damaged",
        name: "damaged",
        origin: "marketplace",
        enabled: true,
        state: "modified",
        installedVersion: 0,
        problem: sourceText("error.skill.recordDamaged"),
      });

      const missing = await read({ skillId: "openbot-curated-skill-missing" });
      assert.ok(Exit.isFailure(missing));
      assert.ok(String(missing.cause).includes("Skill not found."));

      const local = await read({ skillId });
      assert.ok(Exit.isSuccess(local) && "archivePath" in local.value);
    });

    await scenario(
      "a skill id with a wrong or missing character names the near skill and changes nothing",
      async () => {
        const last = skillId.slice(-1);
        const before = await installed(callerWorkspace);
        const revisions = await Effect.runPromise(library.revisions(skillId));
        for (const id of [`${skillId.slice(0, -1)}${last === "0" ? "1" : "0"}`, skillId.slice(0, -1)]) {
          const { name } = await Effect.runPromise(library.get(skillId));
          const near = sourceText("error.skill.localIdNear", { id, name: JSON.stringify(name), nearId: skillId });
          const calls: [string, object][] = [
            ["read_local_skill", {}],
            ["revise_skill", { expectedRevision: Math.max(...revisions), sourcePath: "drafts/v2" }],
            ["install_local_skill", { revision: 1 }],
            ["set_skill_enabled", { enabled: false }],
            ["uninstall_skill", {}],
          ];
          for (const [tool, input] of calls) {
            const refused = await run("caller", tool, { ...input, skillId: id });
            assert.ok(Exit.isFailure(refused));
            const error = Cause.squash(refused.cause);
            assert.ok(error instanceof ToolOperationFailed && error.cause instanceof Error);
            assert.equal(error.cause.message, near);
          }
        }
        assert.deepEqual(await installed(callerWorkspace), before);
        assert.deepEqual(await Effect.runPromise(library.revisions(skillId)), revisions);
        const latest = Math.max(...revisions);
        const missing = { revision: String(latest + 1), latest: String(latest) };
        for (const tool of ["read_local_skill", "install_local_skill"]) {
          const spaced = await run("caller", tool, { skillId: ` ${skillId}\n`, revision: latest + 1 });
          assert.ok(Exit.isFailure(spaced));
          assert.ok(String(spaced.cause).includes(sourceText("error.skill.localRevisionNotFound", missing)));
        }
        const unknown = await run("caller", "read_local_skill", {
          skillId: "local-skill-00000000-0000-4000-8000-000000000099",
        });
        assert.ok(Exit.isFailure(unknown));
        assert.ok(String(unknown.cause).includes(sourceText("error.skill.localNotFound")));
      },
    );

    await scenario("create quotes an unquoted colon in the frontmatter", async () => {
      const description = "Use when: the user asks for the monthly report";
      const draft = `---\nname: monthly-report\ndescription: ${description}\n---\nWrite it.\n`;
      await writeSkill(otherWorkspace, "drafts/colon", draft);
      const created = await run("other", "create_skill", { sourcePath: "drafts/colon" });
      assert.ok(Exit.isSuccess(created));
      const saved = await Effect.runPromise(library.get(report.events.at(-1)?.skillId ?? ""));
      assert.equal(saved.description, description);
      assert.equal(saved.instructions, "Write it.");
      assert.equal(await readFile(join(otherWorkspace, "drafts/colon/SKILL.md"), "utf8"), draft);
    });

    await scenario("a stored revision with an unquoted colon can be listed, read, revised and installed", async () => {
      const legacyId = "local-skill-00000000-0000-4000-8000-000000000032";
      const description = "Audit the docs against an open pull request: check each changed page";
      const legacy = `---\nname: docs-audit\ndescription: ${description}\n---\nCheck the docs.\n`;
      const stored = zipSync({ "SKILL.md": new TextEncoder().encode(legacy) });
      await mkdir(join(base, "library", legacyId, "1"), { recursive: true });
      await writeFile(join(base, "library", legacyId, "1", "bundle.zip"), stored);

      const listed = await run("caller", "list_local_skills", {});
      assert.ok(Exit.isSuccess(listed));
      assert.ok(Array.isArray(listed.value));
      assert.ok(listed.value.some((skill: { id: string }) => skill.id === legacyId));

      const read = await run("caller", "read_local_skill", { skillId: legacyId });
      assert.ok(Exit.isSuccess(read));
      const detail = await Effect.runPromise(library.get(legacyId, 1));
      assert.equal(detail.description, description);
      assert.equal(detail.instructions, "Check the docs.");
      assert.equal(detail.bundleSha256, createHash("sha256").update(stored).digest("hex"));

      const installedOld = await run("other", "install_local_skill", { skillId: legacyId, revision: 1 });
      assert.ok(Exit.isSuccess(installedOld));
      for (const root of ROOTS) {
        const text = await readFile(join(otherWorkspace, root, "docs-audit/SKILL.md"), "utf8");
        assert.ok(text.includes(`description: ${JSON.stringify(description)}`));
      }
      const states = await Effect.runPromise(service.listInstalled("other"));
      assert.equal(states.find((skill) => skill.skillId === legacyId)?.state, "installed");

      await writeSkill(callerWorkspace, "drafts/docs-audit", legacy.replace("Check the docs.", "Check every page."));
      const revised = await run("caller", "revise_skill", {
        skillId: legacyId,
        expectedRevision: 1,
        sourcePath: "drafts/docs-audit",
      });
      assert.ok(Exit.isSuccess(revised));
      const installedLegacy = await run("other", "install_local_skill", { skillId: legacyId, revision: 2 });
      assert.ok(Exit.isSuccess(installedLegacy));
      const installedText = await readFile(join(otherWorkspace, ".agents/skills/docs-audit/SKILL.md"), "utf8");
      assert.ok(installedText.includes(`description: ${JSON.stringify(description)}`));
      assert.deepEqual(
        new Uint8Array(await readFile(join(base, "library", legacyId, "1", "bundle.zip"))),
        new Uint8Array(stored),
      );
    });

    await scenario("a learned update revises a stored revision with an unquoted colon", async () => {
      const legacyId = "local-skill-00000000-0000-4000-8000-000000000033";
      const legacy = "---\nname: release-check\ndescription: Check the release: tags and notes\n---\nCheck the tag.\n";
      const stored = zipSync({ "SKILL.md": new TextEncoder().encode(legacy) });
      await mkdir(join(base, "library", legacyId, "1"), { recursive: true });
      await writeFile(join(base, "library", legacyId, "1", "bundle.zip"), stored);

      const description = "Check the release: tags, notes and assets";
      const learned = await Effect.runPromiseExit(
        localSkillLearner(service).save(
          "caller",
          {
            action: "update",
            skillId: legacyId,
            expectedRevision: 1,
            description,
            instructions: "Check the tag and the assets.",
          },
          "automatic",
        ),
      );
      assert.ok(Exit.isSuccess(learned));
      assert.equal(learned.value.revision, 2);
      const saved = await Effect.runPromise(library.get(legacyId, 2));
      assert.equal(saved.name, "release-check");
      assert.equal(saved.description, description);
      assert.equal(saved.instructions, "Check the tag and the assets.");
      assert.deepEqual(
        new Uint8Array(await readFile(join(base, "library", legacyId, "1", "bundle.zip"))),
        new Uint8Array(stored),
      );
    });

    await scenario("create saves a name with no Latin letter", async () => {
      const name = "月次レポート";
      await writeSkill(
        otherWorkspace,
        "drafts/japanese",
        `---\nname: ${name}\ndescription: 月次レポートを書く\n---\n書く。\n`,
      );
      const created = await run("other", "create_skill", { sourcePath: "drafts/japanese" });
      assert.ok(Exit.isSuccess(created));
      const saved = await Effect.runPromise(library.get(report.events.at(-1)?.skillId ?? ""));
      assert.equal(saved.name, name);
    });

    await scenario("a folder path that ends with a slash is accepted", async () => {
      const runLinux = runOn("linux");
      await writeSkill(pathsWorkspace, "drafts/trailing", namedSkill("trailing-report", "Write it."));
      assert.ok(Exit.isSuccess(await runLinux("paths", "create_skill", { sourcePath: "drafts/trailing/" })));
      assert.ok(refusedFolder(await runLinux("paths", "create_skill", { sourcePath: "drafts\\trailing" })));
      await writeSkill(pathsWorkspace, ".agents/skills/managed-linux", namedSkill("managed-linux", "Write it."));
      assert.ok(
        Exit.isSuccess(await runLinux("paths", "create_skill", { sourcePath: ".agents/skills/managed-linux/" })),
      );
      assert.ok(!(await readdir(join(pathsWorkspace, ".claude/skills"))).includes("managed-linux"));
    });

    await scenario("Windows folder paths with backslashes are accepted on Windows", async () => {
      const runWindows = runOn("win32");
      await writeSkill(pathsWorkspace, "drafts/windows-v1", namedSkill("windows-report", "Write it."));
      await writeSkill(pathsWorkspace, "drafts/windows-v2", namedSkill("windows-report", "Write it in three bullets."));
      assert.ok(Exit.isSuccess(await runWindows("paths", "create_skill", { sourcePath: ".\\drafts\\windows-v1" })));
      const windowsSkillId = report.events.at(-1)?.skillId ?? "";
      const revised = await runWindows("paths", "revise_skill", {
        skillId: windowsSkillId,
        expectedRevision: 1,
        sourcePath: "drafts\\windows-v2\\",
      });
      assert.ok(Exit.isSuccess(revised));
      assert.equal(report.events.at(-1)?.revision, 2);
      await writeSkill(pathsWorkspace, ".agents/skills/managed-windows", namedSkill("managed-windows", "Write it."));
      assert.ok(
        Exit.isSuccess(
          await runWindows("paths", "create_skill", { sourcePath: ".\\.agents\\skills\\managed-windows\\" }),
        ),
      );
      assert.ok(!(await readdir(join(pathsWorkspace, ".claude/skills"))).includes("managed-windows"));
      for (const sourcePath of [
        "..\\caller\\drafts\\v1",
        "drafts\\..\\..\\caller\\drafts\\v1",
        "C:drafts\\windows-v1",
        "C:\\drafts\\windows-v1",
        "\\drafts\\windows-v1",
        "\\\\server\\share\\windows-v1",
        "drafts\\\\windows-v1",
      ]) {
        assert.ok(refusedFolder(await runWindows("paths", "create_skill", { sourcePath })), sourcePath);
      }
    });

    await scenario(
      "a learned skill stays in the library when its install is written but the refresh fails",
      async () => {
        const created = await Effect.runPromiseExit(
          learner.save(
            "learner",
            {
              action: "create",
              name: "deploy-steps",
              description: "Deploy the site.",
              instructions: "1. Build.\n2. Upload.",
            },
            "manual",
          ),
        );
        assert.ok(Exit.isFailure(created));
        const [learnedId, entry] = Object.entries(await learnerLock())[0] ?? [];
        assert.ok(learnedId && entry);
        assert.equal(entry.version, 1);
        assert.equal((await Effect.runPromise(library.get(learnedId))).version, 1);
        assert.ok(await Effect.runPromise(refreshFails.inLocalLibrary(learnedId)));

        const revised = await Effect.runPromiseExit(
          learner.save(
            "learner",
            {
              action: "update",
              skillId: learnedId,
              expectedRevision: 1,
              description: "Deploy the site.",
              instructions: "1. Build.\n2. Test.\n3. Upload.",
            },
            "manual",
          ),
        );
        assert.ok(Exit.isFailure(revised));
        assert.equal((await learnerLock())[learnedId]?.version, 2);
        assert.equal((await Effect.runPromise(library.get(learnedId))).version, 2);
      },
    );

    await scenario("a skill missing from the library gives recovery steps that work", async () => {
      const recovered = async (workspace: string, agentId: string, savesDraftFirst: boolean) => {
        const name = `${agentId}-lost`;
        const text = `---\nname: ${name}\ndescription: Lost skill.\n---\nKeep this text.\n`;
        await writeSkill(workspace, `drafts/${name}`, text);
        assert.ok(Exit.isSuccess(await run(agentId, "create_skill", { sourcePath: `drafts/${name}` })));
        const lostId = report.events.at(-1)?.skillId ?? "";
        await rm(join(base, "library", lostId), { recursive: true });

        const steps = `Copy .agents/skills/${name} to another folder in the workspace, remove ${lostId} with uninstall_skill`;
        const refused = [
          await run(agentId, "read_local_skill", { skillId: lostId }),
          await run(agentId, "revise_skill", { skillId: lostId, expectedRevision: 1, sourcePath: `drafts/${name}` }),
          await run(agentId, "install_local_skill", { skillId: lostId, revision: 1 }),
        ];
        for (const result of refused) {
          assert.ok(Exit.isFailure(result));
          assert.ok(String(result.cause).includes(`${steps}, then use create_skill with the copy.`));
        }

        const helper = agentId === "caller" ? "other" : "caller";
        const forOther = await run(helper, "install_local_skill", { agentId, skillId: lostId, revision: 1 });
        assert.ok(Exit.isFailure(forOther));
        assert.ok(String(forOther.cause).includes("This local skill does not exist."));

        let savedId = "";
        if (savesDraftFirst) {
          const blocked = await run(agentId, "create_skill", { sourcePath: `drafts/${name}` });
          assert.ok(Exit.isFailure(blocked));
          savedId = (await Effect.runPromise(library.list())).find((skill) => skill.slug === name)?.id ?? "";
          const expected = `${steps}, then install skill ${savedId} revision 1 with install_local_skill.`;
          const reread = await run(agentId, "read_local_skill", { skillId: lostId });
          assert.ok(Exit.isFailure(reread));
          for (const result of [blocked, reread]) assert.ok(String(result.cause).includes(expected));
          const fromScreen = await Effect.runPromiseExit(tools.install({ agentId, skillId: savedId, revision: 1 }));
          const fromHelper = await run(helper, "install_local_skill", { agentId, skillId: savedId, revision: 1 });
          for (const result of [fromScreen, fromHelper]) {
            assert.ok(Exit.isFailure(result));
            assert.ok(String(result.cause).includes("Another installed skill uses this folder name."));
            assert.ok(!String(result.cause).includes("uninstall_skill"));
          }
        }

        const copied = await readFile(join(workspace, ".agents/skills", name, "SKILL.md"), "utf8");
        await writeSkill(workspace, `drafts/${name}-copy`, copied);
        assert.ok(Exit.isSuccess(await run(agentId, "uninstall_skill", { skillId: lostId })));
        if (savesDraftFirst)
          assert.ok(Exit.isSuccess(await run(agentId, "install_local_skill", { skillId: savedId, revision: 1 })));
        else {
          assert.ok(Exit.isSuccess(await run(agentId, "create_skill", { sourcePath: `drafts/${name}-copy` })));
          savedId = report.events.at(-1)?.skillId ?? "";
        }
        assert.ok(Exit.isSuccess(await run(agentId, "read_local_skill", { skillId: savedId })));
        const revision = { skillId: savedId, expectedRevision: 1, sourcePath: `drafts/${name}-copy` };
        assert.ok(Exit.isSuccess(await run(agentId, "revise_skill", revision)));
        assert.equal(await readFile(join(workspace, ".agents/skills", name, "SKILL.md"), "utf8"), text);
      };
      await recovered(callerWorkspace, "caller", false);
      await recovered(otherWorkspace, "other", true);

      const unknown = await run("caller", "read_local_skill", {
        skillId: "local-skill-00000000-0000-4000-8000-000000000098",
      });
      assert.ok(Exit.isFailure(unknown));
      assert.ok(String(unknown.cause).includes("This local skill does not exist."));
    });

    await scenario("a lost skill keeps its text when another agent saved a different skill with its name", async () => {
      const skill = (name: string, text: string) => `---\nname: ${name}\ndescription: Deploy.\n---\n${text}\n`;
      await writeSkill(callerWorkspace, "drafts/deploy", skill("deploy", "Deploy the shop."));
      assert.ok(Exit.isSuccess(await run("caller", "create_skill", { sourcePath: "drafts/deploy" })));
      const lostId = report.events.at(-1)?.skillId ?? "";
      await rm(join(base, "library", lostId), { recursive: true });
      await writeSkill(otherWorkspace, "drafts/deploy", skill("deploy", "Deploy the blog."));
      assert.ok(Exit.isSuccess(await run("other", "create_skill", { sourcePath: "drafts/deploy" })));
      const otherId = report.events.at(-1)?.skillId ?? "";

      const attempts = [
        await run("caller", "read_local_skill", { skillId: lostId }),
        await run("caller", "revise_skill", { skillId: lostId, expectedRevision: 1, sourcePath: "drafts/deploy" }),
        await run("caller", "install_local_skill", { skillId: lostId, revision: 1 }),
      ];
      for (const result of attempts) {
        assert.ok(Exit.isFailure(result));
        const steps = String(result.cause);
        assert.ok(steps.includes("change the name in the SKILL.md of the copy and use create_skill with it."));
        assert.ok(!steps.includes(otherId));
      }

      await writeSkill(callerWorkspace, "drafts/shop-deploy", skill("shop-deploy", "Deploy the shop."));
      assert.ok(Exit.isSuccess(await run("caller", "uninstall_skill", { skillId: lostId })));
      assert.ok(Exit.isSuccess(await run("caller", "create_skill", { sourcePath: "drafts/shop-deploy" })));
      const kept = await readFile(join(callerWorkspace, ".agents/skills/shop-deploy/SKILL.md"), "utf8");
      assert.ok(kept.includes("Deploy the shop."));
      assert.equal((await Effect.runPromise(library.get(otherId))).instructions, "Deploy the blog.");
    });

    await scenario("a learned skill that could not be installed is withdrawn from the library", async () => {
      await writeSkill(
        learnerWorkspace,
        ".agents/skills/own-notes",
        "---\nname: own-notes\ndescription: Mine.\n---\nMine.\n",
      );
      const created = await Effect.runPromiseExit(
        learner.save(
          "learner",
          {
            action: "create",
            name: "own-notes",
            description: "Notes.",
            instructions: "Write notes.",
          },
          "manual",
        ),
      );
      assert.ok(Exit.isFailure(created));
      const listed = await Effect.runPromise(library.list());
      assert.ok(!listed.some((skill) => skill.slug === "own-notes"));
      assert.equal(Object.keys(await learnerLock()).length, 1);
      assert.ok(
        !(await Effect.runPromise(refreshFails.inLocalLibrary("local-skill-00000000-0000-4000-8000-000000000099"))),
      );
    });
    await scenario("the library lists every accepted icon, and makes one small copy of a large one", async () => {
      const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const png = (bytes: number, fill: number) => Buffer.concat([signature, Buffer.alloc(bytes - 8, fill)]);
      const dataUrl = (bytes: Buffer) => `data:image/png;base64,${bytes.toString("base64")}`;
      const icons = {
        "icon-none": null,
        "icon-small": png(4 * 1024, 1),
        "icon-large": png(200 * 1024, 2),
        "icon-kept": png(512 * 1024, 3),
        "icon-refused": png(512 * 1024 + 1, 4),
      };
      const copy = png(2 * 1024, 5);
      const iconLibrary = new LocalSkillLibrary(join(base, "icon-library"), () => []);
      for (const [name, icon] of Object.entries(icons)) {
        const text = `---\nname: ${name}\ndescription: Icon case.\n---\nWork.\n`;
        const files = { "SKILL.md": new TextEncoder().encode(text), ...(icon ? { "assets/icon.png": icon } : {}) };
        await Effect.runPromise(iconLibrary.createFromBundle(zipSync(files)));
      }
      const fitted: number[] = [];
      const iconService = new SkillMarketplaceService(
        { requestAuthorized: network, downloadAuthorized: network, resolveApiUrl: (value) => value },
        () => [],
        undefined,
        iconLibrary,
        undefined,
        undefined,
        (bytes) => {
          fitted.push(bytes.length);
          return bytes.equals(icons["icon-large"]) ? copy : null;
        },
      );
      const listed = async () => {
        const skills = decodeLibrarySkills(await Effect.runPromise(iconService.listLibrary()));
        return Object.fromEntries(skills.map((entry) => [entry.name, entry.iconUrl ?? null]));
      };
      const expected = {
        "icon-none": null,
        "icon-small": dataUrl(icons["icon-small"]),
        "icon-large": dataUrl(copy),
        "icon-kept": dataUrl(icons["icon-kept"]),
        "icon-refused": null,
      };
      assert.deepEqual(await listed(), expected);
      assert.deepEqual(await listed(), expected);
      assert.deepEqual(
        fitted.sort((a, b) => a - b),
        [200 * 1024, 512 * 1024],
      );
    });

    await templateScenarios(base, agents, library, service, scenario);

    await scenario("a revision of a skill saved from the agent's own folder says how to apply it", async () => {
      const ownFolder = ".agents/skills/own-steps";
      const own = (body: string) => `---\nname: own-steps\ndescription: Follow the user's steps.\n---\n${body}\n`;
      await writeSkill(otherWorkspace, ownFolder, own("Step one."));
      const created = await run("other", "create_skill", { sourcePath: ownFolder });
      assert.ok(Exit.isSuccess(created));
      const ownId = report.events.at(-1)?.skillId ?? "";

      await writeSkill(otherWorkspace, "drafts/own-steps", own("Step two."));
      const revised = await run("other", "revise_skill", {
        skillId: ownId,
        expectedRevision: 1,
        sourcePath: "drafts/own-steps",
      });
      assert.ok(Exit.isSuccess(revised));
      const { notice = "" } = decodeNotice(revised.value);
      assert.ok(notice.includes(ownFolder) && notice.includes("with the files of drafts/own-steps"));
      assert.equal(await readFile(join(otherWorkspace, ownFolder, "SKILL.md"), "utf8"), own("Step one."));

      const refused = await run("other", "install_local_skill", { skillId: ownId, revision: 2 });
      assert.ok(Exit.isFailure(refused));
      assert.ok(String(refused.cause).includes("has an older revision of this skill"));

      await writeSkill(otherWorkspace, ownFolder, own("Step two."));
      assert.ok(Exit.isSuccess(await run("other", "install_local_skill", { skillId: ownId, revision: 2 })));
      const lock = decodeLock(await readFile(join(otherWorkspace, ".openbot/skills-lock.json"), "utf8"));
      assert.equal(lock.skills[ownId]?.version, 2);

      await writeSkill(otherWorkspace, "drafts/own-steps", own("Step three."));
      const next = await run("other", "revise_skill", {
        skillId: ownId,
        expectedRevision: 2,
        sourcePath: "drafts/own-steps",
      });
      assert.ok(Exit.isSuccess(next));
      assert.equal(decodeNotice(next.value).notice, undefined);
      assert.equal(await readFile(join(otherWorkspace, ownFolder, "SKILL.md"), "utf8"), own("Step three."));
    });

    await scenario("a revision from the agent's own folder itself has no notice", async () => {
      const ownFolder = ".agents/skills/own-notes";
      const own = (body: string) => `---\nname: own-notes\ndescription: Keep the user's notes.\n---\n${body}\n`;
      await writeSkill(callerWorkspace, ownFolder, own("Note one."));
      const created = await run("caller", "create_skill", { sourcePath: ownFolder });
      assert.ok(Exit.isSuccess(created));
      await writeSkill(callerWorkspace, ownFolder, own("Note two."));
      const revised = await run("caller", "revise_skill", {
        skillId: report.events.at(-1)?.skillId ?? "",
        expectedRevision: 1,
        sourcePath: ownFolder,
      });
      assert.ok(Exit.isSuccess(revised));
      assert.equal(decodeNotice(revised.value).notice, undefined);
    });

    await scenario("an own folder with unsaved edits gets a notice that keeps the edits", async () => {
      const ownFolder = ".agents/skills/own-plan";
      const own = (body: string) => `---\nname: own-plan\ndescription: Plan the user's week.\n---\n${body}\n`;
      await writeSkill(callerWorkspace, ownFolder, own("Plan one."));
      const created = await run("caller", "create_skill", { sourcePath: ownFolder });
      assert.ok(Exit.isSuccess(created));
      const planId = report.events.at(-1)?.skillId ?? "";
      await writeSkill(callerWorkspace, ownFolder, own("My own plan."));
      await writeSkill(callerWorkspace, "drafts/own-plan", own("Plan two."));
      const revised = await run("caller", "revise_skill", {
        skillId: planId,
        expectedRevision: 1,
        sourcePath: "drafts/own-plan",
      });
      assert.ok(Exit.isSuccess(revised));
      const { notice = "" } = decodeNotice(revised.value);
      assert.ok(notice.includes(ownFolder) && notice.includes("keep that content"));
      const refused = await run("caller", "install_local_skill", { skillId: planId, revision: 2 });
      assert.ok(Exit.isFailure(refused));
      assert.ok(String(refused.cause).includes("already has its own skill"));
      assert.equal(await readFile(join(callerWorkspace, ownFolder, "SKILL.md"), "utf8"), own("My own plan."));
    });

    await scenario("an own folder with node_modules gets a notice until it has the new revision", async () => {
      const ownFolder = ".agents/skills/own-tool";
      const own = (body: string) => `---\nname: own-tool\ndescription: Run the user's tool.\n---\n${body}\n`;
      const packageFile = join(callerWorkspace, ownFolder, "node_modules/tool/index.js");
      await writeSkill(callerWorkspace, ownFolder, own("Tool one."));
      await mkdir(dirname(packageFile), { recursive: true });
      await writeFile(packageFile, "tool");
      assert.ok(Exit.isSuccess(await run("caller", "create_skill", { sourcePath: ownFolder })));
      const toolId = report.events.at(-1)?.skillId ?? "";
      const revise = async (body: string, sourcePath: string, expectedRevision: number) => {
        await writeSkill(callerWorkspace, sourcePath, own(body));
        const revised = await run("caller", "revise_skill", { skillId: toolId, expectedRevision, sourcePath });
        assert.ok(Exit.isSuccess(revised));
        return decodeNotice(revised.value).notice;
      };
      const notice = (await revise("Tool two.", "drafts/own-tool", 1)) ?? "";
      assert.ok(notice.includes(ownFolder) && notice.includes("do not call install_local_skill"));
      assert.equal(await revise("Tool three.", ownFolder, 2), undefined);
      assert.ok(Exit.isFailure(await run("caller", "install_local_skill", { skillId: toolId, revision: 3 })));
      assert.equal(await readFile(packageFile, "utf8"), "tool");
    });

    await scenario("a skill pack saved from the agent's own folder gets the notice and can be installed", async () => {
      const ownFolder = ".agents/skills/own-pack";
      const text = (name: string, body: string) => `---\nname: ${name}\ndescription: Pack.\n---\n${body}\n`;
      const writePack = async (folder: string, childBody: string) => {
        await writeSkill(callerWorkspace, folder, text("own-pack", "Use the child."));
        await writeSkill(callerWorkspace, `${folder}/skills/own-pack-child`, text("own-pack-child", childBody));
      };
      await writePack(ownFolder, "Child one.");
      assert.ok(Exit.isSuccess(await run("caller", "create_skill", { sourcePath: ownFolder })));
      const packId = report.events.at(-1)?.skillId ?? "";
      await writePack("drafts/own-pack", "Child two.");
      const input = { skillId: packId, expectedRevision: 1, sourcePath: "drafts/own-pack" };
      const revised = await run("caller", "revise_skill", input);
      assert.ok(Exit.isSuccess(revised));
      assert.ok(decodeNotice(revised.value).notice?.includes("then call install_local_skill"));
      const refused = await run("caller", "install_local_skill", { skillId: packId, revision: 2 });
      assert.ok(Exit.isFailure(refused));
      assert.ok(String(refused.cause).includes("has an older revision of this skill"));
      await writePack(ownFolder, "Child two.");
      assert.ok(Exit.isSuccess(await run("caller", "install_local_skill", { skillId: packId, revision: 2 })));
      const child = join(callerWorkspace, ".agents/skills/own-pack-child/SKILL.md");
      assert.equal(await readFile(child, "utf8"), text("own-pack-child", "Child two."));
    });

    await scenario("the agent gets a notice for each folder that is installed as a separate skill", async () => {
      const text = (name: string) => `---\nname: ${name}\ndescription: Kit.\n---\nUse ${name}.\n`;
      const source = "drafts/kit";
      await writeSkill(callerWorkspace, source, text("kit"));
      for (const name of ["kit-plan", "kit-run", "audit"])
        await writeSkill(callerWorkspace, `${source}/skills/${name}`, text(name));
      const noticeOf = async (agentId: string, tool: string, args: unknown) => {
        const result = await run(agentId, tool, args);
        assert.ok(Exit.isSuccess(result));
        return decodeNotice(result.value).notice;
      };
      const created = await noticeOf("caller", "create_skill", { sourcePath: source });
      assert.ok(created?.includes("No file is missing.") && created.includes("Folders: kit-plan, kit-run."));
      const kitId = report.events.at(-1)?.skillId ?? "";
      const installed = join(callerWorkspace, ".agents/skills");
      assert.equal(await readFile(join(installed, "kit-plan/SKILL.md"), "utf8"), text("kit-plan"));
      assert.equal(await readFile(join(installed, "kit/skills/audit/SKILL.md"), "utf8"), text("audit"));
      assert.ok((await noticeOf("caller", "read_local_skill", { skillId: kitId }))?.startsWith("An install puts"));
      const revision = (expectedRevision: number) => ({ skillId: kitId, expectedRevision, sourcePath: source });
      await writeSkill(learnerWorkspace, source, text("kit"));
      await writeSkill(learnerWorkspace, `${source}/skills/kit-plan`, text("kit-plan"));
      assert.equal(await noticeOf("learner", "revise_skill", revision(1)), undefined);
      const target = { skillId: kitId, revision: 2 };
      assert.ok((await noticeOf("learner", "install_local_skill", target))?.includes("Folders: kit-plan."));
      await rm(join(callerWorkspace, source, "skills"), { recursive: true });
      await writeSkill(callerWorkspace, `${source}/skills/audit`, text("audit"));
      assert.equal(await noticeOf("caller", "revise_skill", revision(2)), undefined);
      assert.equal(await noticeOf("caller", "read_local_skill", { skillId: kitId }), undefined);
      await assert.rejects(readFile(join(installed, "kit-plan/SKILL.md"), "utf8"));
    });

    await scenario("create at the skill limit saves nothing", async () => {
      for (let index = 0; index < SKILL_LIMIT; index += 1)
        assert.ok(Exit.isSuccess(await createNamed("full", fullWorkspace, `limit-skill-${index}`)));
      assert.equal(await lockSize(fullWorkspace), SKILL_LIMIT);
      const before = await librarySize();
      assert.ok(refusedAtLimit(await createNamed("full", fullWorkspace, "limit-skill-extra")));
      assert.equal(await librarySize(), before);
      assert.equal(await lockSize(fullWorkspace), SKILL_LIMIT);
    });

    await scenario("create from the agent's own skill folder at the limit still saves it", async () => {
      const before = await librarySize();
      const saved = await createNamed("full", fullWorkspace, "own-folder-skill", ".agents/skills/own-folder-skill");
      assert.ok(Exit.isSuccess(saved));
      assert.equal(await librarySize(), before + 1);
      assert.equal(await lockSize(fullWorkspace), SKILL_LIMIT);
    });

    await scenario("create from a skill folder with another name at the limit saves nothing", async () => {
      const before = await librarySize();
      await writeSkill(fullWorkspace, ".agents/skills/odd-folder", namedSkill("odd-name", "Do it."));
      assert.ok(refusedAtLimit(await runLimited("full", "create_skill", { sourcePath: ".agents/skills/odd-folder" })));
      assert.equal(await librarySize(), before);
      assert.equal(await lockSize(fullWorkspace), SKILL_LIMIT);
    });

    await scenario("two creates at one free slot install one and save only that one", async () => {
      for (let index = 1; index < SKILL_LIMIT; index += 1)
        assert.ok(Exit.isSuccess(await createNamed("race", raceWorkspace, `race-skill-${index}`)));
      const before = await librarySize();
      const results = await Promise.all([
        createNamed("race", raceWorkspace, "race-skill-a"),
        createNamed("race", raceWorkspace, "race-skill-b"),
      ]);
      assert.equal(results.filter(Exit.isSuccess).length, 1);
      assert.equal(results.filter(refusedAtLimit).length, 1);
      assert.equal(await librarySize(), before + 1);
      assert.equal(await lockSize(raceWorkspace), SKILL_LIMIT);
    });

    await scenario("a damaged skill record counts for the limit before a create saves", async () => {
      const lock = JSON.parse(await readFile(lockPath(raceWorkspace), "utf8"));
      const [damagedId] = Object.keys(lock.skills);
      assert.ok(damagedId);
      lock.skills[damagedId] = { skillId: damagedId };
      await writeFile(lockPath(raceWorkspace), JSON.stringify(lock));
      const before = await librarySize();
      assert.ok(refusedAtLimit(await createNamed("race", raceWorkspace, "race-skill-damaged")));
      assert.equal(await librarySize(), before);
    });

    await scenario("create from the agent's own skill folder saves when the skill record is not readable", async () => {
      await writeFile(lockPath(raceWorkspace), "not json");
      const before = await librarySize();
      assert.ok(Exit.isSuccess(await createNamed("race", raceWorkspace, "own-unread", ".agents/skills/own-unread")));
      assert.equal(await librarySize(), before + 1);
    });

    await scenario("the library list leaves out the workflow chat, and a delete removes its copy", async () => {
      const builderWorkspace = join(base, "builder");
      await mkdir(builderWorkspace);
      agents.push(agent(WORKFLOW_BUILDER_AGENT_ID, builderWorkspace));
      const createForBuilder = async (name: string) => {
        await writeSkill(builderWorkspace, `drafts/${name}`, namedSkill(name, "Do it."));
        const created = await run(WORKFLOW_BUILDER_AGENT_ID, "create_skill", { sourcePath: `drafts/${name}` });
        assert.ok(Exit.isSuccess(created));
        return report.events.at(-1)?.skillId ?? "";
      };
      const onlyId = await createForBuilder("builder-only");
      const sharedId = await createForBuilder("builder-shared");
      assert.ok(Exit.isSuccess(await run("other", "install_local_skill", { skillId: sharedId, revision: 1 })));
      const holders = async () => {
        const skills = decodeLibrarySkills(await Effect.runPromise(service.listLibrary()));
        return [onlyId, sharedId].map((id) => skills.find((skill) => skill.id === id)?.agentIds);
      };
      assert.deepEqual(await holders(), [[], ["other"]]);
      assert.equal(await lockSize(builderWorkspace), 2);

      await Effect.runPromise(service.deleteLibrarySkills([onlyId, sharedId]));
      assert.deepEqual(await holders(), [undefined, undefined]);
      assert.equal(await lockSize(builderWorkspace), 0);
      assert.deepEqual(await readdir(join(builderWorkspace, ".agents/skills")), []);
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
  report.status = report.cases.every((item) => item.status === "pass") ? "pass" : "fail";
}

await main().catch((error: unknown) => {
  report.status = "fail";
  report.error = error instanceof Error ? (error.stack ?? error.message) : String(error);
});
await mkdir(".openbot-build", { recursive: true });
await writeFile(".openbot-build/skill-revision-e2e.json", `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({ status: report.status, cases: report.cases, error: report.error })}\n`);
process.exitCode = report.status === "pass" ? 0 : 1;
