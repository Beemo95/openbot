import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { openCodeConfigEnv } from "../src/backend/opencode-config";
import { getRecord, getString } from "../src/backend/protocol";
import { requireProviderDriver } from "../src/backend/provider-drivers";
import { runTurn, stopClients } from "./provider-fakes/host";

const REPORT_DIR = "/Users/beemo/local-ai-production/reports/parallel_slots_validation";
const MODEL_ID = "strata-local/MrFuzzihead/Qwen3.8-35B-A3B-Distill-APEX-GGUF";
const VISION_IMG = "/Users/beemo/local-ai-production/experiments/multi_agent_ws/project/ui_spec.png";

function makePadding(targetExtraTokens: number, seed: string): string {
  if (targetExtraTokens <= 0) return "";
  const block = `[PAR-${seed}] module_state_${seed}_alpha_beta_gamma_delta_epsilon_zeta_eta_theta=1;\n`;
  const repeats = Math.max(1, Math.floor((targetExtraTokens * 2.8) / block.length));
  return block.repeat(repeats);
}

const TIER_EXTRA_TOKENS: Record<string, number> = {
  "8K": 1000,
  "32K": 24000,
  "64K": 55000,
  "128K": 115000,
};

async function main() {
  const slots = Number(process.argv[2] ?? "1");
  const nAgents = Number(process.argv[3] ?? "1");
  const tier = process.argv[4] ?? "8K";
  const checkCompat = process.argv[5] === "--compat";

  await mkdir(REPORT_DIR, { recursive: true });
  const root = await mkdtemp(join(tmpdir(), `openbot-par-s${slots}-a${nAgents}-${tier}-`));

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
    { permission: { "*": "allow", bash: "allow", read: "allow", write: "allow" } },
    () => providers,
    null,
  );
  const client = driver.createClient(cli, 300_000, {
    cwd: root,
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
  try {
    const startThread = async (agentId: string) => {
      const started = await runCauseEffect(
        client.request(
          "thread/start",
          {
            cwd: root,
            openbotAgentId: agentId,
            model: MODEL_ID,
          },
          (v) => v,
        ),
      );
      return getString(getRecord(started, "thread"), "id")!;
    };

    const tids = await Promise.all(
      Array.from({ length: nAgents }, (_, i) => startThread(`par-s${slots}-a${i + 1}-${tier}`)),
    );

    const extra = TIER_EXTRA_TOKENS[tier] ?? 1000;
    const t0 = Date.now();
    // Ask each agent to write ~250 words so Decode intervals overlap across concurrent slots!
    const perAgent = await Promise.all(
      tids.map(async (tid, idx) => {
        const startMs = Date.now();
        const pad = makePadding(extra, `s${slots}-a${idx + 1}-${tier}`);
        const res = await runTurn(client, tid, {
          model: MODEL_ID,
          text: `${pad}\nYou are Agent ${idx + 1}. Write a numbered list of 20 short architectural rules for resilient distributed systems (each rule ~12 words). Do not use any tool.`,
          timeoutMs: 300_000,
        });
        return {
          agent: idx + 1,
          status: res.status,
          error: res.error,
          wallMs: Date.now() - startMs,
          replyChars: res.reply.length,
        };
      }),
    );
    const teamWallMs = Date.now() - t0;

    let compat: Record<string, unknown> | undefined;
    if (checkCompat && tids.length >= 2) {
      const [visRes, toolRes] = await Promise.all([
        runTurn(client, tids[0]!, {
          model: MODEL_ID,
          text: `Inspect the attached image (${VISION_IMG}) and list its 3 colors concisely.`,
          images: [VISION_IMG],
          timeoutMs: 120_000,
        }),
        runTurn(client, tids[1]!, {
          model: MODEL_ID,
          text: `Run \`echo PARALLEL_TOOL_OK\` using bash and reply ONLY with that output.`,
          timeoutMs: 120_000,
        }),
      ]);
      compat = {
        visionStatus: visRes.status,
        visionOk: /green|cyan/i.test(visRes.reply) && /pink|red/i.test(visRes.reply),
        toolStatus: toolRes.status,
        toolOk: toolRes.reply.includes("PARALLEL_TOOL_OK"),
      };
    }

    const out = { slots, nAgents, tier, teamWallMs, perAgent, ...(compat ? { compat } : {}) };
    await writeFile(join(REPORT_DIR, `res_s${slots}_a${nAgents}_${tier}.json`), JSON.stringify(out, null, 2));
    console.log(JSON.stringify(out));
  } finally {
    await stopClients([client]);
    await rm(root, { recursive: true, force: true });
  }
}

void main();
