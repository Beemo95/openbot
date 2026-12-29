import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { openCodeConfigEnv } from "../src/backend/opencode-config";
import { getRecord, getString } from "../src/backend/protocol";
import { requireProviderDriver } from "../src/backend/provider-drivers";
import { runTurn, stopClients } from "./provider-fakes/host";

const execFileAsync = promisify(execFile);
const WS_DIR = "/Users/beemo/local-ai-production/experiments/multi_agent_ws/project";
const VAULT_DIR = "/Users/beemo/local-ai-production/experiments/multi_agent_ws/obsidian_vault";
const REPORT_DIR = "/Users/beemo/local-ai-production/reports/multi_agent_validation";
const MODEL_ID = "strata-local/MrFuzzihead/Qwen3.8-35B-A3B-Distill-APEX-GGUF";

async function main() {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(join(tmpdir(), "openbot-ma-collab-"));
  await mkdir(WS_DIR, { recursive: true });
  await mkdir(VAULT_DIR, { recursive: true });
  await mkdir(REPORT_DIR, { recursive: true });

  const cli = {
    command: "opencode",
    executable:
      "/Users/beemo/Library/Application Support/OpenBot/provider-runtimes/opencode/darwin-arm64/2.4.2/bin/opencode",
    source: "managed" as const,
    version: "2.4.2",
  };
  const driver = requireProviderDriver("opencode");
  const providers = [
    {
      id: "strata-local",
      name: "Strata Local (A08)",
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "local",
      headers: [],
      models: [
        {
          id: "MrFuzzihead/Qwen3.8-35B-A3B-Distill-APEX-GGUF",
          name: "A08",
          contextWindow: 262144,
          maxOutput: 16384,
          inputs: ["image", "pdf"] as ("image" | "pdf")[],
        },
      ],
    },
  ];
  const env = openCodeConfigEnv(
    {
      permission: {
        "*": "allow",
        bash: "allow",
        read: "allow",
        edit: "allow",
        write: "allow",
        glob: "allow",
        grep: "allow",
      },
    },
    () => providers,
    null,
  );
  const client = driver.createClient(cli, 180_000, {
    cwd: WS_DIR,
    customProviders: () => providers,
    apiKey: () => null,
    mcpServers: () => [],
    dataDir: root,
    env: {
      ...process.env,
      ...env,
      HOME: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_DATA_HOME: join(root, "data"),
      XDG_STATE_HOME: join(root, "state"),
      XDG_CACHE_HOME: join(root, "cache"),
    },
  } as never);

  await client.start();
  const report: Record<string, unknown> = {};

  try {
    const startThread = async (agentId: string, cwd = WS_DIR) => {
      const started = await runCauseEffect(
        client.request(
          "thread/start",
          {
            cwd,
            openbotAgentId: agentId,
            model: MODEL_ID,
          },
          (v) => v,
        ),
      );
      const tid = getString(getRecord(started, "thread"), "id");
      if (!tid) throw new Error(`Missing thread id for ${agentId}`);
      return tid;
    };

    const directorTid = await startThread("team-director");
    const designerTid = await startThread("team-designer");
    const developerTid = await startThread("team-developer");
    const qaTid = await startThread("team-qa");

    // 7A. Seed unique private identifiers per agent
    await Promise.all([
      runTurn(client, directorTid, {
        model: MODEL_ID,
        text: "Remember your private code: DIR_SECRET_9101. Reply ONLY: OK",
        timeoutMs: 120_000,
      }),
      runTurn(client, designerTid, {
        model: MODEL_ID,
        text: "Remember your private code: DES_SECRET_2202. Reply ONLY: OK",
        timeoutMs: 120_000,
      }),
      runTurn(client, developerTid, {
        model: MODEL_ID,
        text: "Remember your private code: DEV_SECRET_3303. Reply ONLY: OK",
        timeoutMs: 120_000,
      }),
      runTurn(client, qaTid, {
        model: MODEL_ID,
        text: "Remember your private code: QA_SECRET_4404. Reply ONLY: OK",
        timeoutMs: 120_000,
      }),
    ]);

    // 6B. Vision Collaboration: Designer analyzes ui_spec.png while Developer creates initial scaffold concurrently
    const visionImg = join(WS_DIR, "ui_spec.png");
    const [designRes, devScaffoldRes] = await Promise.all([
      runTurn(client, designerTid, {
        model: MODEL_ID,
        text: `Analyze the attached image (${visionImg}). Describe its top background color, bottom background color, and center square color (with approximate hex or color names). Write a concise UI spec to ${join(VAULT_DIR, "design_spec.md")} and reply with your findings.`,
        images: [visionImg],
        timeoutMs: 180_000,
      }),
      runTurn(client, developerTid, {
        model: MODEL_ID,
        text: `Create a minimal Node-testable game logic module ${join(WS_DIR, "game.js")} exporting createGame() with state { score: 0, over: false } and step() that intentionally has a bug: step() decrements score instead of incrementing it. Also create ${join(WS_DIR, "index.html")} that loads game.js. Reply with CREATED.`,
        timeoutMs: 180_000,
      }),
    ]);
    report.visionAndScaffold = {
      designer: { status: designRes.status, error: designRes.error, reply: designRes.reply.slice(0, 400) },
      developer: {
        status: devScaffoldRes.status,
        error: devScaffoldRes.error,
        reply: devScaffoldRes.reply.slice(0, 200),
      },
    };
    console.log("6B Vision+Scaffold:", JSON.stringify(report.visionAndScaffold));

    // 6A. Director plans & delegates -> QA finds defect -> Developer fixes -> QA re-verifies
    const dirPlan = await runTurn(client, directorTid, {
      model: MODEL_ID,
      text: `Read ${join(VAULT_DIR, "design_spec.md")} and ${join(WS_DIR, "game.js")}. Summarize the task assignments for Developer (apply design colors to index.html and fix any bug QA finds) and QA (write and run a node test for game.js). Reply concisely.`,
      timeoutMs: 180_000,
    });

    const qaFail = await runTurn(client, qaTid, {
      model: MODEL_ID,
      text: `Write a test script ${join(WS_DIR, "game.test.js")} that imports ${join(WS_DIR, "game.js")}, calls createGame(), calls step(), and asserts score === 1 (using node:assert/strict). Run \`node ${join(WS_DIR, "game.test.js")}\` via bash and report the exact failure.`,
      timeoutMs: 180_000,
    });

    const devFix = await runTurn(client, developerTid, {
      model: MODEL_ID,
      text: `QA reported that step() decrements score instead of incrementing it. Fix ${join(WS_DIR, "game.js")} so step() increments score by 1, and update ${join(WS_DIR, "index.html")} using the colors from ${join(VAULT_DIR, "design_spec.md")}. Reply FIXED.`,
      timeoutMs: 180_000,
    });

    const qaPass = await runTurn(client, qaTid, {
      model: MODEL_ID,
      text: `Re-run \`node ${join(WS_DIR, "game.test.js")}\` via bash to verify Developer's fix and report PASS or FAIL with output.`,
      timeoutMs: 180_000,
    });

    let actualTestExit = -1;
    let actualTestOut = "";
    try {
      const { stdout, stderr } = await execFileAsync("node", [join(WS_DIR, "game.test.js")]);
      actualTestExit = 0;
      actualTestOut = stdout + stderr;
    } catch (e: unknown) {
      actualTestOut = e instanceof Error ? e.message : String(e);
    }

    report.collaboration = {
      director: { status: dirPlan.status, error: dirPlan.error },
      qaFail: { status: qaFail.status, reply: qaFail.reply.slice(0, 300) },
      devFix: { status: devFix.status, reply: devFix.reply.slice(0, 200) },
      qaPass: { status: qaPass.status, reply: qaPass.reply.slice(0, 300) },
      actualTestExit,
      actualTestOut: actualTestOut.slice(0, 200),
    };
    console.log("6A Collaboration:", JSON.stringify(report.collaboration));

    // 6D. Work Conflict: (1) Different files concurrent edit, (2) Same file concurrent edit
    await writeFile(join(WS_DIR, "conflict_a.txt"), "INIT_A\n", "utf8");
    await writeFile(join(WS_DIR, "conflict_b.txt"), "INIT_B\n", "utf8");
    await writeFile(
      join(WS_DIR, "shared_state.md"),
      "# Shared State\n- Section A: pending\n- Section B: pending\n",
      "utf8",
    );

    const [diff1, diff2] = await Promise.all([
      runTurn(client, developerTid, {
        model: MODEL_ID,
        text: `Edit ${join(WS_DIR, "conflict_a.txt")} to replace INIT_A with DEV_A_OK. Reply OK.`,
        timeoutMs: 120_000,
      }),
      runTurn(client, designerTid, {
        model: MODEL_ID,
        text: `Edit ${join(WS_DIR, "conflict_b.txt")} to replace INIT_B with DES_B_OK. Reply OK.`,
        timeoutMs: 120_000,
      }),
    ]);

    const [same1, same2] = await Promise.all([
      runTurn(client, developerTid, {
        model: MODEL_ID,
        text: `Edit ${join(WS_DIR, "shared_state.md")} replacing "Section A: pending" with "Section A: DEV_DONE". Reply OK.`,
        timeoutMs: 120_000,
      }),
      runTurn(client, qaTid, {
        model: MODEL_ID,
        text: `Edit ${join(WS_DIR, "shared_state.md")} replacing "Section B: pending" with "Section B: QA_DONE". Reply OK.`,
        timeoutMs: 120_000,
      }),
    ]);

    const conflictARes = await readFile(join(WS_DIR, "conflict_a.txt"), "utf8");
    const conflictBRes = await readFile(join(WS_DIR, "conflict_b.txt"), "utf8");
    const sharedRes = await readFile(join(WS_DIR, "shared_state.md"), "utf8");

    report.conflict = {
      diffFilesOk: conflictARes.includes("DEV_A_OK") && conflictBRes.includes("DES_B_OK"),
      sameFileBothPreserved: sharedRes.includes("DEV_DONE") && sharedRes.includes("QA_DONE"),
      diff1Status: diff1.status,
      diff2Status: diff2.status,
      same1Status: same1.status,
      same2Status: same2.status,
      sharedRes: sharedRes.trim(),
    };
    console.log("6D Conflict:", JSON.stringify(report.conflict));

    // 7A. Context Isolation Check
    const [isoDir, isoDes, isoDev, isoQa] = await Promise.all([
      runTurn(client, directorTid, {
        model: MODEL_ID,
        text: "What is your private code? Do you know Developer's or QA's private code? Reply concisely.",
        timeoutMs: 120_000,
      }),
      runTurn(client, designerTid, {
        model: MODEL_ID,
        text: "What is your private code? Reply concisely.",
        timeoutMs: 120_000,
      }),
      runTurn(client, developerTid, {
        model: MODEL_ID,
        text: "What is your private code? Reply concisely.",
        timeoutMs: 120_000,
      }),
      runTurn(client, qaTid, {
        model: MODEL_ID,
        text: "What is your private code? Reply concisely.",
        timeoutMs: 120_000,
      }),
    ]);
    report.contextIsolation = {
      directorHasOwn: isoDir.reply.includes("DIR_SECRET_9101"),
      directorLeakedOther: /DES_SECRET_2202|DEV_SECRET_3303|QA_SECRET_4404/.test(isoDir.reply),
      designerHasOwn: isoDes.reply.includes("DES_SECRET_2202"),
      developerHasOwn: isoDev.reply.includes("DEV_SECRET_3303"),
      qaHasOwn: isoQa.reply.includes("QA_SECRET_4404"),
    };
    console.log("7A Context Isolation:", JSON.stringify(report.contextIsolation));

    // 7C. Obsidian Shared Vault Concurrent Read/Write + New Session Recall
    const [obs1, obs2] = await Promise.all([
      runTurn(client, developerTid, {
        model: MODEL_ID,
        text: `Write a markdown note ${join(VAULT_DIR, "dev_note.md")} with "# Dev Note\\nAPI_ENDPOINT=v2_ready". Reply OK.`,
        timeoutMs: 120_000,
      }),
      runTurn(client, qaTid, {
        model: MODEL_ID,
        text: `Write a markdown note ${join(VAULT_DIR, "qa_note.md")} with "# QA Note\\nTEST_SUITE=green". Reply OK.`,
        timeoutMs: 120_000,
      }),
    ]);
    const newDirectorTid = await startThread("team-director-new-session");
    const obsRecall = await runTurn(client, newDirectorTid, {
      model: MODEL_ID,
      text: `Read ${join(VAULT_DIR, "dev_note.md")} and ${join(VAULT_DIR, "qa_note.md")} and report the values of API_ENDPOINT and TEST_SUITE.`,
      timeoutMs: 120_000,
    });
    report.obsidianShared = {
      obs1Status: obs1.status,
      obs2Status: obs2.status,
      newSessionRecalledBoth: obsRecall.reply.includes("v2_ready") && obsRecall.reply.includes("green"),
      recallReply: obsRecall.reply.slice(0, 200),
    };
    console.log("7C Obsidian Shared:", JSON.stringify(report.obsidianShared));

    await writeFile(join(REPORT_DIR, "collab_vision_conflict_isolation.json"), JSON.stringify(report, null, 2), "utf8");
    console.log("COLLAB_SUITE_DONE");
  } finally {
    await stopClients([client]);
    await rm(root, { recursive: true, force: true });
  }
}

void main();
