import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { getRecord, getString } from "../src/backend/protocol";
import { OPENCODE_MODEL, startOpenCodeHarness } from "./opencode-agent-harness";
import { runTurn } from "./provider-fakes/host";

async function main() {
  const harness = await startOpenCodeHarness("loop-guard-e2e");
  const targetFile = join(harness.workspace, "app.html");
  await writeFile(
    targetFile,
    [
      "<html><body><script>",
      "function render() {",
      "  renderer.setRenderTarget(halfRes);",
      "  renderer.render(scene, camera);",
      "  renderer.setRenderTarget(null);",
      "  renderer.render(scene, camera);",
      "}",
      "// line-0",
      "// line-1",
      "// line-2",
      "// line-3",
      "// line-4",
      "// line-5",
      "</script></body></html>",
      "",
    ].join("\n"),
    "utf8",
  );

  try {
    await harness.writeGlobalConfig({
      permission: { "*": "allow", bash: "allow", edit: "allow" },
    });
    const client = harness.createClient();
    await client.start();

    const startThread = async (agentId: string) => {
      const started = await runCauseEffect(
        client.request(
          "thread/start",
          {
            cwd: harness.workspace,
            openbotAgentId: agentId,
            model: OPENCODE_MODEL,
          },
          (value) => value,
        ),
      );
      const id = getString(getRecord(started, "thread"), "id");
      if (!id) throw new Error("Missing thread.id");
      return id;
    };

    const make4StepAction = (step: number): ReturnType<NonNullable<typeof harness.script>> => {
      const mod = step % 4;
      if (mod === 0) {
        return { tool: "bash", arguments: { command: `sed -n '2,7p' ${targetFile}` } };
      }
      if (mod === 1) {
        return {
          tool: "edit",
          arguments: {
            filePath: targetFile,
            oldString: "  renderer.setRenderTarget(halfRes);\n  renderer.render(scene, camera);",
            newString: "  // halfRes pass\n  renderer.setRenderTarget(halfRes);\n  renderer.render(scene, camera);",
          },
        };
      }
      if (mod === 2) {
        return {
          tool: "edit",
          arguments: {
            filePath: targetFile,
            oldString: "  // halfRes pass\n  renderer.setRenderTarget(halfRes);\n  renderer.render(scene, camera);",
            newString: "  renderer.setRenderTarget(halfRes);\n  renderer.render(scene, camera);",
          },
        };
      }
      return {
        tool: "edit",
        arguments: {
          filePath: targetFile,
          oldString: "  renderer.setRenderTarget(null);\n  renderer.render(scene, camera);",
          newString: "  renderer.setRenderTarget(null);\n  renderer.render(scene, camera);",
        },
      };
    };

    // 1. Test 4-step cyclic loop -> steer -> model escapes
    {
      let step = 0;
      let sawSteer = false;
      harness.script = (req): ReturnType<NonNullable<typeof harness.script>> => {
        if (JSON.stringify(req.body).includes("[Loop Guard]")) {
          sawSteer = true;
          return { text: "ESCAPED_AFTER_STEER" };
        }
        return make4StepAction(step++);
      };
      const t1 = await startThread("agent-e2e-1");
      const r1 = await runTurn(client, t1, { model: OPENCODE_MODEL, text: "Fix render loop", timeoutMs: 30_000 });
      console.log("Test 1 (steer -> escape):", { status: r1.status, sawSteer, reply: r1.reply.trim(), steps: step });
      if (!sawSteer || r1.status !== "completed" || !r1.reply.includes("ESCAPED_AFTER_STEER")) {
        throw new Error(`Test 1 failed: ${JSON.stringify({ r1, sawSteer })}`);
      }
    }

    // 2. Test 4-step cyclic loop -> steer -> ignores steer -> abort
    {
      let step = 0;
      let sawSteer = false;
      harness.script = (req): ReturnType<NonNullable<typeof harness.script>> => {
        if (JSON.stringify(req.body).includes("[Loop Guard]")) sawSteer = true;
        return make4StepAction(step++);
      };
      const t2 = await startThread("agent-e2e-2");
      const r2 = await runTurn(client, t2, {
        model: OPENCODE_MODEL,
        text: "Fix render loop stubbornly",
        timeoutMs: 30_000,
      });
      console.log("Test 2 (steer -> abort):", { status: r2.status, sawSteer, error: r2.error, steps: step });
      if (!sawSteer || r2.status !== "failed") {
        throw new Error(`Test 2 failed: ${JSON.stringify({ r2, sawSteer })}`);
      }
    }

    // 3. Test normal repetitive work (6 distinct edits + bash checks) -> NO false positive
    {
      let step = 0;
      let sawSteer = false;
      harness.script = (req): ReturnType<NonNullable<typeof harness.script>> => {
        if (JSON.stringify(req.body).includes("[Loop Guard]")) sawSteer = true;
        if (step >= 12) return { text: "NORMAL_WORK_DONE" };
        const idx = Math.floor(step / 2);
        const isEdit = step % 2 === 0;
        step += 1;
        return isEdit
          ? {
              tool: "edit",
              arguments: {
                filePath: targetFile,
                oldString: `// line-${idx}`,
                newString: `// line-${idx}-updated`,
              },
            }
          : { tool: "bash", arguments: { command: "echo test-ok" } };
      };
      const t3 = await startThread("agent-e2e-3");
      const r3 = await runTurn(client, t3, { model: OPENCODE_MODEL, text: "Update 6 lines", timeoutMs: 30_000 });
      console.log("Test 3 (normal repetitive work):", {
        status: r3.status,
        sawSteer,
        reply: r3.reply.trim(),
        steps: step,
      });
      if (sawSteer || r3.status !== "completed" || !r3.reply.includes("NORMAL_WORK_DONE")) {
        throw new Error(`Test 3 failed: ${JSON.stringify({ r3, sawSteer })}`);
      }
    }

    // 4. Test cross-agent isolation: agent-e2e-2 aborted earlier, agent-e2e-4 starts clean
    {
      let sawSteer = false;
      let step = 0;
      harness.script = (req) => {
        if (JSON.stringify(req.body).includes("[Loop Guard]")) sawSteer = true;
        if (step === 0) {
          step += 1;
          return { tool: "bash", arguments: { command: "echo isolated-ok" } };
        }
        return { text: "ISOLATED_OK" };
      };
      const t4 = await startThread("agent-e2e-4");
      const r4 = await runTurn(client, t4, { model: OPENCODE_MODEL, text: "Run check", timeoutMs: 30_000 });
      console.log("Test 4 (cross-agent isolation):", { status: r4.status, sawSteer, reply: r4.reply.trim() });
      if (sawSteer || r4.status !== "completed" || !r4.reply.includes("ISOLATED_OK")) {
        throw new Error(`Test 4 failed: ${JSON.stringify({ r4, sawSteer })}`);
      }
    }

    console.log("ALL_E2E_PASSED");
  } finally {
    await harness.stop();
  }
}

void main();
