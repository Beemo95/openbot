import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { openCodeConfigEnv } from "../src/backend/opencode-config";
import { getRecord, getString } from "../src/backend/protocol";
import { requireProviderDriver } from "../src/backend/provider-drivers";
import { runTurn, stopClients } from "./provider-fakes/host";

const REPORT_DIR = "/Users/beemo/local-ai-production/reports/multi_agent_validation";
const MODEL_ID = "strata-local/MrFuzzihead/Qwen3.8-35B-A3B-Distill-APEX-GGUF";
const ROLES = ["Director", "Developer", "Designer", "QA"] as const;

function makePadding(targetExtraTokens: number, seed: string): string {
  if (targetExtraTokens <= 0) return "";
  // ~4 chars per token in English/code mix; include unique seed so prefix cache doesn't collapse across distinct agents
  const block = `[CTX-${seed}] module_state_${seed}_alpha_beta_gamma_delta_epsilon_zeta_eta_theta=1;\n`;
  const repeats = Math.max(1, Math.floor((targetExtraTokens * 3.8) / block.length));
  return block.repeat(repeats);
}

async function main() {
  const mode = process.argv[2] ?? "agents"; // "agents" | "contexts" | "switch32k" | "switch128k"
  await mkdir(REPORT_DIR, { recursive: true });
  const root = await mkdtemp(join(tmpdir(), `openbot-ma-${mode}-`));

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
        },
      ],
    },
  ];
  const env = openCodeConfigEnv({ permission: { "*": "deny" } }, () => providers, null);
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
  const results: unknown[] = [];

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
      const tid = getString(getRecord(started, "thread"), "id");
      if (!tid) throw new Error(`Missing thread id for ${agentId}`);
      return tid;
    };

    if (mode === "agents") {
      // Test 1, 2, 3, 4 agents x 3 reps at ~8K context
      for (const nAgents of [1, 2, 3, 4]) {
        const threads: { role: string; tid: string }[] = [];
        for (let i = 0; i < nAgents; i++) {
          threads.push({ role: ROLES[i]!, tid: await startThread(`bench-${nAgents}-${ROLES[i]}`) });
        }
        for (let rep = 1; rep <= 3; rep++) {
          const teamStart = Date.now();
          const perAgent = await Promise.all(
            threads.map(async ({ role, tid }, idx) => {
              const t0 = Date.now();
              const pad = rep === 1 ? makePadding(1200, `${nAgents}-${role}`) : "";
              const res = await runTurn(client, tid, {
                model: MODEL_ID,
                text: `${pad}\nYou are ${role}. Rep ${rep}. Reply with ONLY: ${role}_REP${rep}_OK_${idx}`,
                timeoutMs: 180_000,
              });
              return {
                role,
                status: res.status,
                error: res.error,
                wallMs: Date.now() - t0,
                replyLen: res.reply.length,
              };
            }),
          );
          const teamWallMs = Date.now() - teamStart;
          const row = { mode, nAgents, rep, teamWallMs, perAgent };
          results.push(row);
          console.log(JSON.stringify(row));
        }
      }
    } else if (mode === "contexts") {
      // Stepwise context lengths: 8K, 32K, 64K, 128K, 200K, 240K (single agent + 2-agent check)
      const tiers = [
        { label: "8K", extraTokens: 1200 },
        { label: "32K", extraTokens: 25000 },
        { label: "64K", extraTokens: 57000 },
        { label: "128K", extraTokens: 121000 },
        { label: "200K", extraTokens: 193000 },
        { label: "240K", extraTokens: 233000 },
      ];
      for (const tier of tiers) {
        const tid = await startThread(`ctx-${tier.label}`);
        const pad = makePadding(tier.extraTokens, `tier-${tier.label}`);
        const t0 = Date.now();
        const res = await runTurn(client, tid, {
          model: MODEL_ID,
          text: `${pad}\nReply with ONLY: CTX_${tier.label}_OK`,
          timeoutMs: 300_000,
        });
        const row = {
          mode,
          tier: tier.label,
          wallMs: Date.now() - t0,
          status: res.status,
          error: res.error,
          reply: res.reply.slice(0, 80),
        };
        results.push(row);
        console.log(JSON.stringify(row));
        if (res.status !== "completed") {
          console.log(`STOPPING_AT_${tier.label}`);
          break;
        }
      }
    } else if (mode === "contexts_high") {
      const tiers = [
        { label: "200K", extraTokens: 144000 },
        { label: "240K", extraTokens: 173000 },
      ];
      for (const tier of tiers) {
        const tid = await startThread(`ctx-${tier.label}`);
        const pad = makePadding(tier.extraTokens, `tier-${tier.label}`);
        const t0 = Date.now();
        const res = await runTurn(client, tid, {
          model: MODEL_ID,
          text: `${pad}\nReply with ONLY: CTX_${tier.label}_OK`,
          timeoutMs: 420_000,
        });
        const row = {
          mode,
          tier: tier.label,
          wallMs: Date.now() - t0,
          status: res.status,
          error: res.error,
          reply: res.reply.slice(0, 80),
        };
        results.push(row);
        console.log(JSON.stringify(row));
        if (res.status !== "completed") break;
      }
    } else if (mode === "switch32k" || mode === "switch128k") {
      const extraTokens = mode === "switch32k" ? 25000 : 91000;
      const tids: Record<string, string> = {};
      for (const role of ROLES) {
        tids[role] = await startThread(`${mode}-${role}`);
      }
      // Prime each agent once (Cold), then switch A -> B -> A -> C -> A -> D -> A
      const initialized = new Set<string>();
      const sequence = ["Director", "Developer", "Director", "Designer", "Director", "QA", "Director"] as const;
      for (let stepIdx = 0; stepIdx < sequence.length; stepIdx++) {
        const role = sequence[stepIdx]!;
        const isCold = !initialized.has(role);
        initialized.add(role);
        const pad = isCold ? makePadding(extraTokens, `${mode}-${role}`) : "";
        const t0 = Date.now();
        const res = await runTurn(client, tids[role]!, {
          model: MODEL_ID,
          text: `${pad}\nSwitch step ${stepIdx} for ${role}. Reply with ONLY: SW_${stepIdx}_${role}_OK`,
          timeoutMs: 300_000,
        });
        const row = { mode, stepIdx, role, isCold, wallMs: Date.now() - t0, status: res.status, error: res.error };
        results.push(row);
        console.log(JSON.stringify(row));
      }
    }

    await writeFile(join(REPORT_DIR, `bench_${mode}.json`), JSON.stringify(results, null, 2), "utf8");
  } finally {
    await stopClients([client]);
    await rm(root, { recursive: true, force: true });
  }
}

void main();
