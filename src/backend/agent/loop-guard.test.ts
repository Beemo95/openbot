import { describe, expect, it } from "vitest";
import { isDoomLoopApproval, LOOP_GUARD_WINDOW_SIZE, LoopGuardRegistry, SessionLoopGuard } from "./loop-guard";

describe("SessionLoopGuard", () => {
  it("keeps at most 16 tool calls in the sliding window", () => {
    const guard = new SessionLoopGuard({ hashFile: () => null });
    for (let i = 0; i < 25; i++) {
      const decision = guard.record({
        name: "shell",
        toolKind: "execute",
        arguments: { command: `echo ${i}` },
        status: "completed",
      });
      expect(decision.action).toBe("allow");
    }
    expect(guard.historySize).toBe(LOOP_GUARD_WINDOW_SIZE);
  });

  it("detects the 4-step A08 cyclic loop: steers first, aborts if repetition continues", () => {
    let fileContent = "hash_original";
    const guard = new SessionLoopGuard({ hashFile: () => fileContent });
    const filePath = "/tmp/torchlight-depths.html";

    const runCycle = () => {
      const d1 = guard.record({
        name: "shell",
        toolKind: "execute",
        arguments: { command: "sed -n '1368,1380p' torchlight-depths.html" },
        status: "completed",
      });
      fileContent = "hash_with_comments";
      const d2 = guard.record({
        name: "edit",
        toolKind: "edit",
        arguments: { path: filePath, oldString: "a", newString: "// c\na" },
        filePaths: [filePath],
        status: "completed",
      });
      fileContent = "hash_original";
      const d3 = guard.record({
        name: "edit",
        toolKind: "edit",
        arguments: { path: filePath, oldString: "// c\na", newString: "a" },
        filePaths: [filePath],
        status: "completed",
      });
      const d4 = guard.record({
        name: "edit",
        toolKind: "edit",
        arguments: { path: filePath, oldString: "a", newString: "a" },
        filePaths: [filePath],
        status: "failed",
        errorText: "No changes to apply: oldString and newString are identical.",
      });
      return [d1, d2, d3, d4];
    };

    // Cycle 1: allowed
    expect(runCycle().every((d) => d.action === "allow")).toBe(true);

    // Cycle 2: 3rd step completes 2nd file-state reversion -> steers once
    const cycle2 = runCycle();
    expect(cycle2.some((d) => d.action === "steer")).toBe(true);
    expect(cycle2.some((d) => d.action === "abort")).toBe(false);

    // Cycle 3: continues repeating after correction -> aborts
    const cycle3 = runCycle();
    expect(cycle3.some((d) => d.action === "abort")).toBe(true);
  });

  it("does not block normal repetitive work (different edits + repeated test runs)", () => {
    let version = 0;
    const guard = new SessionLoopGuard({ hashFile: () => `hash_${version}` });
    const filePath = "/tmp/app.ts";

    for (let i = 0; i < 8; i++) {
      version += 1;
      const editRes = guard.record({
        name: "edit",
        toolKind: "edit",
        arguments: { path: filePath, oldString: `line_${i}`, newString: `line_${i}_fixed` },
        filePaths: [filePath],
        status: "completed",
      });
      const testRes = guard.record({
        name: "shell",
        toolKind: "execute",
        arguments: { command: "npm test" },
        status: "completed",
      });
      expect(editRes.action).toBe("allow");
      expect(testRes.action).toBe("allow");
    }
  });

  it("isolates state per agent and session in LoopGuardRegistry", () => {
    const registry = new LoopGuardRegistry({ hashFile: () => null });
    const g1 = registry.get("agent-a", "session-1");
    const g2 = registry.get("agent-b", "session-1");
    const g3 = registry.get("agent-a", "session-2");
    expect(g1).not.toBe(g2);
    expect(g1).not.toBe(g3);
    registry.deleteSession("agent-a", "session-1");
    expect(registry.get("agent-a", "session-1")).not.toBe(g1);
  });
});

describe("isDoomLoopApproval", () => {
  it("identifies doom_loop permission requests to exclude from auto-approval", () => {
    expect(
      isDoomLoopApproval(
        { reason: "Continue after repeated failures" },
        { kind: "permissions", reason: "Continue after repeated failures", permissions: { doom_loop: true } },
      ),
    ).toBe(true);
    expect(
      isDoomLoopApproval({}, { kind: "permissions", reason: "Read external directory", permissions: { read: true } }),
    ).toBe(false);
    expect(isDoomLoopApproval({}, { kind: "command", reason: "doom_loop", permissions: null })).toBe(false);
  });
});
