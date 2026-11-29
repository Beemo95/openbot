/**
 * Independent cyclic tool-call & file-state loop guard for OpenBot agents.
 *
 * Designed as a self-contained module with minimal call-site hooks so it can
 * be reapplied cleanly across OpenBot updates.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const LOOP_GUARD_WINDOW_SIZE = 16;

export interface ToolCallObservation {
  readonly name: string;
  readonly toolKind?: string;
  readonly arguments?: unknown;
  readonly filePaths?: readonly string[];
  readonly status: "completed" | "failed";
  readonly errorText?: string;
}

export type LoopGuardDecision =
  | { readonly action: "allow" }
  | { readonly action: "steer"; readonly reason: string; readonly message: string }
  | { readonly action: "abort"; readonly reason: string };

interface RecordedCall {
  readonly name: string;
  readonly toolKind: string;
  readonly argsHash: string;
  readonly filePath: string | null;
  readonly fileHash: string | null;
  readonly status: "completed" | "failed";
  readonly isNoOpError: boolean;
}

const NOOP_ERROR_RE = /no changes to apply|oldstring and newstring are identical|leaves .* unchanged/iu;
const DOOM_LOOP_RE = /\bdoom[_ -]?loop\b|continue after repeated failures/iu;

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",")}}`;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function extractFilePath(obs: ToolCallObservation): string | null {
  if (obs.filePaths && obs.filePaths.length > 0 && obs.filePaths[0]) {
    return resolve(obs.filePaths[0]);
  }
  if (obs.arguments && typeof obs.arguments === "object" && !Array.isArray(obs.arguments)) {
    const args = obs.arguments as Record<string, unknown>;
    const candidate = args.path ?? args.filePath ?? args.filepath;
    if (typeof candidate === "string" && candidate.trim()) {
      return resolve(candidate.trim());
    }
  }
  return null;
}

function hashFileContent(filePath: string | null): string | null {
  if (!filePath) return null;
  try {
    const content = readFileSync(filePath);
    return createHash("sha256").update(content).digest("hex").slice(0, 16);
  } catch {
    return null;
  }
}

/**
 * Exclude OpenCode `doom_loop` permission requests from OpenBot auto-approval.
 */
export function isDoomLoopApproval(
  params: unknown,
  approval: { readonly kind?: string; readonly reason?: string | null; readonly permissions?: unknown },
): boolean {
  if (approval.kind !== "permissions") return false;
  if (typeof approval.reason === "string" && DOOM_LOOP_RE.test(approval.reason)) return true;
  if (approval.permissions && typeof approval.permissions === "object") {
    for (const key of Object.keys(approval.permissions as Record<string, unknown>)) {
      if (DOOM_LOOP_RE.test(key)) return true;
    }
  }
  if (params && typeof params === "object") {
    const rec = params as Record<string, unknown>;
    if (typeof rec.reason === "string" && DOOM_LOOP_RE.test(rec.reason)) return true;
    const toolCall = rec.toolCall;
    if (toolCall && typeof toolCall === "object") {
      const title = (toolCall as Record<string, unknown>).title;
      if (typeof title === "string" && DOOM_LOOP_RE.test(title)) return true;
    }
  }
  return false;
}

export class SessionLoopGuard {
  readonly #windowSize: number;
  readonly #hashFile: (path: string | null) => string | null;
  #history: RecordedCall[] = [];
  #correctionSent = false;
  #callsSinceCorrection = 0;

  constructor(options?: { windowSize?: number; hashFile?: (path: string | null) => string | null }) {
    this.#windowSize = options?.windowSize ?? LOOP_GUARD_WINDOW_SIZE;
    this.#hashFile = options?.hashFile ?? hashFileContent;
  }

  get historySize(): number {
    return this.#history.length;
  }

  get correctionSent(): boolean {
    return this.#correctionSent;
  }

  resetTurn(): void {
    this.#correctionSent = false;
    this.#callsSinceCorrection = 0;
  }

  record(obs: ToolCallObservation): LoopGuardDecision {
    const filePath = extractFilePath(obs);
    const isFileMutation =
      obs.toolKind === "edit" ||
      obs.toolKind === "delete" ||
      obs.toolKind === "move" ||
      obs.name === "edit" ||
      obs.name === "write";
    const fileHash = isFileMutation ? this.#hashFile(filePath) : null;
    const isNoOpError =
      obs.status === "failed" && typeof obs.errorText === "string" && NOOP_ERROR_RE.test(obs.errorText);

    const entry: RecordedCall = {
      name: obs.name.toLowerCase(),
      toolKind: obs.toolKind ?? "other",
      argsHash: sha256(canonicalize(obs.arguments ?? null)),
      filePath,
      fileHash,
      status: obs.status,
      isNoOpError,
    };

    this.#history.push(entry);
    if (this.#history.length > this.#windowSize) {
      this.#history.shift();
    }

    if (this.#correctionSent) {
      this.#callsSinceCorrection += 1;
    }

    const detected = this.#detectLoop();
    if (!detected) {
      // Allow recovery if genuine non-repeating progress continues after correction
      if (this.#correctionSent && this.#callsSinceCorrection >= 4 && !entry.isNoOpError) {
        this.#correctionSent = false;
        this.#callsSinceCorrection = 0;
      }
      return { action: "allow" };
    }

    if (!this.#correctionSent) {
      this.#correctionSent = true;
      this.#callsSinceCorrection = 0;
      return {
        action: "steer",
        reason: detected.reason,
        message: [
          "[Loop Guard] Repeated cyclic tool-call or no-op edit pattern detected:",
          detected.reason,
          "STOP repeating the same read/edit sequence. Inspect the actual file state carefully and either apply a genuinely different fix or explain the blocker clearly and stop.",
        ].join(" "),
      };
    }

    // Only abort if the loop persists after correction was already sent
    if (this.#callsSinceCorrection >= 2) {
      return { action: "abort", reason: detected.reason };
    }

    return { action: "allow" };
  }

  #detectLoop(): { reason: string } | null {
    const len = this.#history.length;
    if (len < 4) return null;

    // 1. Check exact sub-sequence cycle of period k (2..6) repeated >= 2 full cycles
    for (let k = 2; k <= 6; k++) {
      if (len < k * 2) continue;
      let match = true;
      for (let i = 0; i < k; i++) {
        const a = this.#history[len - k + i]!;
        const b = this.#history[len - 2 * k + i]!;
        if (a.name !== b.name || a.argsHash !== b.argsHash) {
          match = false;
          break;
        }
      }
      if (match) {
        const tools = this.#history
          .slice(len - k)
          .map((c) => c.name)
          .join(" -> ");
        return { reason: `Identical ${k}-step tool cycle repeated (${tools}).` };
      }
    }

    // 2. Check file-state ping-pong (H0 -> H1 -> H0) + no-op/reversion on the same file
    const latest = this.#history[len - 1]!;
    if (latest.filePath) {
      const sameFile = this.#history.filter((c) => c.filePath === latest.filePath);
      const noOpCount = sameFile.filter((c) => c.isNoOpError).length;
      if (noOpCount >= 2) {
        return { reason: `Repeated no-op edits (${noOpCount}x) on ${latest.filePath}.` };
      }
      const hashes = sameFile.map((c) => c.fileHash).filter((h): h is string => h !== null);
      if (hashes.length >= 4) {
        // Count how many times the file reverted to an earlier hash in the window
        const seen = new Set<string>();
        let reversions = 0;
        let prev: string | null = null;
        for (const h of hashes) {
          if (prev !== null && h !== prev && seen.has(h)) {
            reversions += 1;
          }
          seen.add(h);
          prev = h;
        }
        if (reversions >= 2) {
          return { reason: `File state ping-pong (${reversions} reversions) on ${latest.filePath}.` };
        }
      }
    }

    return null;
  }
}

export class LoopGuardRegistry {
  readonly #guards = new Map<string, SessionLoopGuard>();
  readonly #options?: { windowSize?: number; hashFile?: (path: string | null) => string | null };

  constructor(options?: { windowSize?: number; hashFile?: (path: string | null) => string | null }) {
    this.#options = options;
  }

  #key(agentId: string | null | undefined, sessionId: string): string {
    return `${agentId ?? "default"}:${sessionId}`;
  }

  get(agentId: string | null | undefined, sessionId: string): SessionLoopGuard {
    const key = this.#key(agentId, sessionId);
    let guard = this.#guards.get(key);
    if (!guard) {
      guard = new SessionLoopGuard(this.#options);
      this.#guards.set(key, guard);
    }
    return guard;
  }

  deleteSession(agentId: string | null | undefined, sessionId: string): void {
    this.#guards.delete(this.#key(agentId, sessionId));
  }
}
