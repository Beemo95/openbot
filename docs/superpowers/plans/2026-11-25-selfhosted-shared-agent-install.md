# Self-Hosted Shared Agent Install Plan

> **For agentic workers:** use the repository's `AGENTS.md` rules. Work in an isolated worktree and run only focused verification.

**Goal:** Let a self-hosted OpenBot host install a public shared-agent link when its configured account API does not contain that template.

**Architecture:** Keep the existing Team API install route and permission checks. On the host, try the configured account API first, then read the same link-only template from the fixed public OpenBot origin with credentials omitted. Track the source for avatar downloads so the host never sends its local account token to the public origin.

**Threat model:** A compromised or malicious public response may contain hostile instructions or an asset. Decode template and skill data, cap binary reads, restrict public URLs to `openbot.run`, omit credentials, and require the existing admin install action. The host sends no agent workspace or account data to the public service.

**Tech Stack:** TypeScript, Effect 4, Electron main process, existing Team API end-to-end script.

**Spec:** User request in this conversation; the shared link is `https://openbot.run/agents/xwDzXa5f7bdgNuenppquGQ`.

## Global Constraints

- Preserve the existing Team API contract and admin gate.
- Decode all public template data at the fetch boundary.
- Do not send account credentials to `openbot.run`.
- Keep account and agent data on the host.
- Run only focused tests and lint changed files.

## Review Focus

- Local and hosted templates still resolve from the configured account API.
- A configured API 404 reaches the public source and installs a template.
- A public-source failure returns a safe template error.
- Public avatar requests contain no authorization header and stay on the fixed origin.
- Non-admin Team API clients cannot install a template.

---

### Task 1: Host template source fallback

**Files:**
- Modify: `src/main/agent-template-service.ts`
- Modify: `src/main/application-services.ts`

- [x] Add a public fetch boundary that reads `https://openbot.run/v1/agent-templates/<id>` with `credentials: "omit"` and redirects disabled.
- [x] Try the configured account API first, then use the public boundary when that read fails.
- [x] Carry the source through install and download any public avatar without account authorization.

### Task 2: Team API end-to-end coverage

**Files:**
- Modify: `scripts/team-api-routes-e2e.ts`

- [x] Exercise the existing host install route with the real `AgentTemplateService` and a controlled public response.
- [x] Verify install succeeds for an admin, the public fetch has no authorization header, and a non-admin is refused.

### Task 3: Release note and focused checks

**Files:**
- Create: `changelog.d/codex-selfhosted-shared-agent-install.md`

- [x] Run the Team API route end-to-end script.
- [x] Run Biome on changed source and script files.
- [x] Review the final diff and update this checklist.
