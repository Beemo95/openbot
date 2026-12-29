import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { agentSkillFolders, MANAGED_SKILL_FOLDERS } from "@openbot/contracts/agent-providers";
import { OPENBOT_AGENT_TEMPLATE_ORIGIN } from "@openbot/contracts/agent-template-links";
import type {
  AgentSummary,
  AgentTemplateSkill,
  GithubSkillSource,
  HostNewAgentSkills,
  InstalledSkill,
  InstallSkillInput,
  LibrarySkill,
  MarketplaceAgentSkill,
  MarketplaceSkillDetail,
  MarketplaceSkillPage,
  MarketplaceSkillQuery,
  SetEnabledSkillInput,
  SetNewAgentSkillInput,
  UninstallSkillInput,
} from "@openbot/contracts/ipc";
import {
  AGENT_TEMPLATE_LIMITS,
  DEFAULT_AGENT_SKILL_LIMIT,
  decodeMarketplaceSkillDetail,
  decodeMarketplaceSkillPage,
  isFolderSkill,
  isGithubSkillId,
  isOtherGithubCommit,
  isSkillEnabled,
  isWorkflowBuilderAgentId,
  marketplaceQueryParams,
  parseGithubSkillId,
  SKILL_DESCRIPTION_MAX_LENGTH,
} from "@openbot/contracts/ipc";
import { isIdentifier } from "@openbot/contracts/ipc-bounded-values";
import { isBoolean, isDynamicRecord, isNumber, isString } from "@openbot/contracts/runtime-values";
import { sourceText } from "@openbot/i18n/source";
import { createOpenBotLogger } from "@openbot/logging";
import { Cache, Effect, Exit, Fiber, Result, Schema, Semaphore } from "effect";
import { parse as parseYaml } from "yaml";
import type { SkillInstallSource } from "../backend/agent/skill-learning";
import type { LocalSkillEdits, StaleOwnFolders } from "../backend/agent/skill-tools";
import type { AgentLifecycleFailed } from "../backend/agent-service";
import { isHeldTargetError, writeFileAtomically } from "../backend/atomic-json-file";
import { causeHelpers } from "../backend/effect-boundary";
import { isCrossDeviceError } from "../backend/file-errors";
import { fsPromisesWithoutAsarArchives } from "../backend/fs-without-asar-archives";
import type { CentralAuthManager } from "./central-auth-manager";
import type { GithubSkillSourceReader } from "./github-skill-source";
import { isLocalSkillId, type LocalSkillFailure, type LocalSkillLibrary } from "./local-skill-library";
import { awaitPendingManagedSkillSyncs, listManagedSkillsForChat, MANAGED_SKILL_SLUGS } from "./managed-skill-service";
import type { NewAgentSkillsStore } from "./new-agent-skills-store";
import {
  listFolderSkills,
  listHomeFolderSkills,
  MAX_LISTED_SKILLS,
  providerHomeSkillNames,
} from "./skill-folder-discovery";
import {
  FINDER_METADATA_FILE,
  inspectSkillFile,
  inspectSkillMarkdown,
  isRuntimeCacheFile,
  isRuntimeCacheFolder,
  isSkillSlugOfName,
  isUnsafeArchivePath,
  MAX_BYTES,
  quotedSkillMarkdown,
  readSkillArchive,
  withQuotedFrontmatter,
} from "./skill-package";

const { cp, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } = fsPromisesWithoutAsarArchives;
const logger = createOpenBotLogger("skill-marketplace");
const UNCHANGED_LISTED_ICON_MAX_LENGTH = 24_000;
const PNG_DATA_URL = "data:image/png;base64,";
const CATALOG_VERSION_LIFETIME = "10 minutes";
const NEW_AGENT_SKILLS_WAIT = "8 seconds";
const NEW_AGENT_SKILLS_CONCURRENCY = 4;
const SKILL_FOLDER_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
type PublicFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const DISABLED_SKILL_FOLDER = ".openbot/skills-disabled";

export interface CatalogSkillEntry {
  skillId: string;
  versionId?: string;
  slug: string;
  name: string;
  version: number;
  bundleSha256: string;
  receiptId: string;
  files: Record<string, string>;
  enabled?: boolean;
  description?: string;
  folders?: string[];
}
type LockEntry = CatalogSkillEntry;
export interface LostLocalSkill {
  skillId: string;
  slug: string;
  folder: string;
  files: Record<string, string>;
}
interface DamagedLockEntry {
  raw: unknown;
  entry?: LockEntry;
}
interface SkillsLock {
  version: 1;
  skills: Record<string, LockEntry>;
  damaged: Record<string, DamagedLockEntry>;
}

type CheckedCopies = Map<string, Record<string, string>>;
type MoveFolder = (from: string, to: string) => Promise<void>;

export class SkillMarketplaceService {
  readonly #writes = new Map<string, { gate: Semaphore.Semaphore; users: number }>();
  #listedIcons = new Map<string, string>();
  readonly #catalogVersions = Effect.runSync(
    Cache.makeWith((skillId: string) => this.get(skillId).pipe(Effect.map((detail) => detail.version)), {
      capacity: 1_000,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? CATALOG_VERSION_LIFETIME : 0),
    }),
  );

  constructor(
    private readonly auth: Pick<CentralAuthManager, "requestAuthorized" | "downloadAuthorized" | "resolveApiUrl">,
    private readonly listAgents: () => AgentSummary[],
    private readonly skillsChanged: (
      agentId: string,
      source: SkillInstallSource,
    ) => Effect.Effect<void, AgentLifecycleFailed> = () => Effect.void,
    readonly localLibrary?: LocalSkillLibrary,
    private readonly github?: GithubSkillSourceReader,
    private readonly skillLimit: () => number = () => DEFAULT_AGENT_SKILL_LIMIT,
    private readonly fitIcon: (png: Buffer) => Buffer | null = () => null,
    private readonly customAgents: () => readonly { readonly id: string; readonly command: string }[] = () => [],
    readonly newAgentSkills?: NewAgentSkillsStore,
    private readonly providerSkillHome: (agent: AgentSummary) => string | null = () => null,
    private readonly moveToBackup: MoveFolder = rename,
    private readonly publicFetch: PublicFetch = fetch,
  ) {}

  setNewAgentSkill(input: SetNewAgentSkillInput): Effect.Effect<HostNewAgentSkills, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<HostNewAgentSkills, SkillMarketplaceFailure> {
      const store = this.newAgentSkills;
      if (!store)
        return yield* new SkillMarketplaceFailure({
          cause: new Error(sourceText("error.team.newAgentSkillsUnsupported")),
        });
      const others = (skillIds: readonly string[]) =>
        skillIds.filter((skillId) => skillId !== input.skillId && !isOtherGithubCommit(input.skillId, skillId));
      if (input.enabled) {
        if (isLocalSkillId(input.skillId))
          yield* this.requireLocalLibrary().revision(input.skillId).pipe(toSkillMarketplaceFailure);
        const limit = this.skillLimit();
        if (others(store.get().skillIds).length >= limit)
          return yield* new SkillMarketplaceFailure({
            cause: new Error(sourceText("error.skill.tooManySkills", { limit })),
          });
      }
      return yield* store
        .update(({ skillIds }) => ({
          skillIds: input.enabled ? [...others(skillIds), input.skillId] : others(skillIds),
        }))
        .pipe(toSkillMarketplaceFailure);
    });
  }

  installForNewAgent(agentId: string): Effect.Effect<void> {
    const skillIds = this.newAgentSkills?.get().skillIds ?? [];
    if (skillIds.length === 0) return Effect.void;
    const installs = this.lockedSkillIds(agentId).pipe(
      Effect.flatMap((own) =>
        Effect.forEach(
          skillIds.filter((skillId) => !own.includes(skillId)),
          (skillId) =>
            this.install({ agentId, skillId }).pipe(
              Effect.catch((failure) =>
                Effect.sync(() =>
                  logger.warn("A skill for new agents was not installed.", {
                    skillId,
                    cause: failure.cause instanceof Error ? failure.cause.message : String(failure.cause),
                  }),
                ),
              ),
            ),
          { concurrency: NEW_AGENT_SKILLS_CONCURRENCY, discard: true },
        ),
      ),
      Effect.catch((failure) =>
        Effect.sync(() => logger.warn("The skills for new agents were not installed.", { cause: String(failure) })),
      ),
    );
    return Effect.forkDetach(installs, { startImmediately: true }).pipe(
      Effect.flatMap((fiber) =>
        Effect.interruptible(Fiber.await(fiber)).pipe(Effect.timeoutOption(NEW_AGENT_SKILLS_WAIT)),
      ),
      Effect.asVoid,
    );
  }

  readGithub(link: string): Effect.Effect<GithubSkillSource, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<GithubSkillSource, SkillMarketplaceFailure> {
      const github = yield* skillSync(() => this.requireGithub());
      return yield* github.read(link).pipe(toSkillMarketplaceFailure);
    });
  }

  list(query: MarketplaceSkillQuery = {}): Effect.Effect<MarketplaceSkillPage, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<MarketplaceSkillPage, SkillMarketplaceFailure> {
      const params = marketplaceQueryParams(query);
      const page = yield* this.auth
        .requestAuthorized(`/v1/skills/?${params}`, { method: "GET" }, decodeMarketplaceSkillPage)
        .pipe(toSkillMarketplaceFailure);
      return {
        ...page,
        skills: page.skills.map((skill) => ({
          ...skill,
          iconUrl: this.absoluteUrl(skill.iconUrl),
          creatorAvatarUrl: this.absoluteUrl(skill.creatorAvatarUrl ?? null),
        })),
      };
    });
  }

  get(skillId: string): Effect.Effect<MarketplaceSkillDetail, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<MarketplaceSkillDetail, SkillMarketplaceFailure> {
      if (skillId.startsWith("local-skill-"))
        return yield* this.requireLocalLibrary().get(skillId).pipe(toSkillMarketplaceFailure);
      if (isGithubSkillId(skillId))
        return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.notFound")) });
      const detail = yield* this.auth
        .requestAuthorized(`/v1/skills/${encodeURIComponent(skillId)}`, { method: "GET" }, decodeMarketplaceSkillDetail)
        .pipe(toSkillMarketplaceFailure);
      return {
        ...detail,
        iconUrl: this.absoluteUrl(detail.iconUrl),
        creatorAvatarUrl: this.absoluteUrl(detail.creatorAvatarUrl ?? null),
      };
    });
  }

  getBySlug(slug: string): Effect.Effect<MarketplaceSkillDetail, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<MarketplaceSkillDetail, SkillMarketplaceFailure> {
      const detail = yield* this.auth
        .requestAuthorized(
          `/v1/skills/slug/${encodeURIComponent(slug)}`,
          { method: "GET" },
          decodeMarketplaceSkillDetail,
        )
        .pipe(toSkillMarketplaceFailure);
      return {
        ...detail,
        iconUrl: this.absoluteUrl(detail.iconUrl),
        creatorAvatarUrl: this.absoluteUrl(detail.creatorAvatarUrl ?? null),
      };
    });
  }

  listInstalled(agentId: string): Effect.Effect<InstalledSkill[], SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<InstalledSkill[], SkillMarketplaceFailure> {
      const agent = yield* skillSync(() => this.requireAgent(agentId));
      const lock = yield* readLock(agent.workspacePath);
      const installed: InstalledSkill[] = [];
      for (const entry of Object.values(lock.skills)) {
        let availableVersion = entry.version;
        const newest = isGithubSkillId(entry.skillId)
          ? undefined
          : yield* Effect.result(this.#availableVersion(entry.skillId));
        if (newest && Result.isSuccess(newest)) availableVersion = newest.success;
        const state = yield* installedState(agent.workspacePath, entry);
        installed.push(
          toInstalledSkill(
            entry,
            availableVersion,
            state,
            yield* installedSkillDescription(agent.workspacePath, entry),
          ),
        );
      }
      for (const [key, damaged] of Object.entries(lock.damaged))
        installed.push(damagedInstalledSkill(key, damaged, yield* damagedState(agent.workspacePath, damaged)));
      yield* awaitPendingManagedSkillSyncs;
      const providerHomeSkills = yield* providerHomeSkillNames(this.providerSkillHome(agent));
      installed.push(
        ...(yield* listFolderSkills(agent, lockedSlugs(lock), this.#skillFolders(agent), providerHomeSkills)),
      );
      return installed.sort((a, b) => a.name.localeCompare(b.name));
    });
  }

  lockedSkillIds(agentId: string): Effect.Effect<string[], SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<string[], SkillMarketplaceFailure> {
      const agent = yield* skillSync(() => this.requireAgent(agentId));
      const lock = yield* readLock(agent.workspacePath);
      return [...Object.keys(lock.skills), ...Object.keys(lock.damaged)];
    });
  }

  installedRevision(agentId: string, skillId: string): Effect.Effect<number | null, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<number | null, SkillMarketplaceFailure> {
      const agent = yield* skillSync(() => this.requireAgent(agentId));
      const lock = yield* readLock(agent.workspacePath);
      const damaged = lock.damaged[skillId];
      return lock.skills[skillId]?.version ?? (damaged ? (damaged.entry?.version ?? 0) : null);
    });
  }

  #reportInstall(skillId: string, receiptId: string): Effect.Effect<void> {
    if (skillId.startsWith("local-skill-") || isGithubSkillId(skillId)) return Effect.void;
    const url = `/v1/skills/${encodeURIComponent(skillId)}/install`;
    const request = {
      method: "POST",
      body: JSON.stringify({ receiptId }),
      headers: { "Content-Type": "application/json" },
    };
    return this.auth.requestAuthorized(url, request, decodeInstalledReceipt).pipe(Effect.ignore);
  }

  inLocalLibrary(skillId: string): Effect.Effect<boolean> {
    const library = this.localLibrary;
    if (!library || !isLocalSkillId(skillId)) return Effect.succeed(false);
    return library.revisions(skillId).pipe(
      Effect.map((revisions) => revisions.length > 0),
      Effect.orElseSucceed(() => false),
    );
  }

  instructionsFile(agentId: string, skill: InstalledSkill): Effect.Effect<string | undefined> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<string | undefined, SkillMarketplaceFailure> {
      const agent = yield* skillSync(() => this.requireAgent(agentId));
      for (const folder of installedCopyFolders(skill, this.#skillFolders(agent))) {
        const file = `${folder}/SKILL.md`;
        if (yield* pathExists(join(agent.workspacePath, file))) return file;
      }
      return undefined;
    }).pipe(Effect.orElseSucceed(() => undefined));
  }

  lostLocalSkills(agentId: string): Effect.Effect<LostLocalSkill[]> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<LostLocalSkill[], SkillMarketplaceFailure> {
      const library = yield* skillSync(() => this.requireLocalLibrary());
      const agent = yield* skillSync(() => this.requireAgent(agentId));
      const lost: LostLocalSkill[] = [];
      for (const entry of Object.values((yield* readLock(agent.workspacePath)).skills)) {
        const { skillId, slug } = entry;
        if (!isLocalSkillId(skillId) || entry.folders?.length || !(yield* library.isAbsent(skillId))) continue;
        const parent = entry.enabled === false ? DISABLED_SKILL_FOLDER : MANAGED_SKILL_FOLDERS[0];
        lost.push({ skillId, slug, folder: `${parent}/${slug}`, files: entry.files });
      }
      return lost;
    }).pipe(Effect.orElseSucceed(() => []));
  }

  libraryHoldsFiles(skillId: string, files: Record<string, string>): Effect.Effect<boolean> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<boolean, SkillMarketplaceFailure> {
      const library = yield* skillSync(() => this.requireLocalLibrary());
      for (const revision of yield* library.revisions(skillId).pipe(toSkillMarketplaceFailure)) {
        const bundle = yield* library.bundle(skillId, revision).pipe(toSkillMarketplaceFailure);
        const saved = yield* skillSync(() => fileHashes(readSkillArchive(withQuotedFrontmatter(bundle)).files));
        if (isDeepStrictEqual(saved, files)) return true;
      }
      return false;
    }).pipe(Effect.orElseSucceed(() => false));
  }

  staleOwnFolders(
    agentId: string,
    skillId: string,
    revision: number,
  ): Effect.Effect<StaleOwnFolders, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<StaleOwnFolders, SkillMarketplaceFailure> {
      const stale: StaleOwnFolders = { older: [], changed: [] };
      const agent = yield* skillSync(() => this.requireAgent(agentId));
      const lock = yield* readLock(agent.workspacePath);
      if (lock.skills[skillId]) return stale;
      const owned = new Set(Object.values(lock.skills).flatMap(entryFolders));
      const library = yield* skillSync(() => this.requireLocalLibrary());
      const detail = yield* library.get(skillId, revision).pipe(toSkillMarketplaceFailure);
      const bundle = yield* library.bundle(skillId, revision).pipe(toSkillMarketplaceFailure);
      const hashes = yield* skillSync(() => fileHashes(readSkillArchive(withQuotedFrontmatter(bundle)).files));
      const folders = skillFolders(detail.slug, hashes, packChildren(detail.slug, hashes));
      const differing: { path: string; folder: string; target: string; files: Record<string, string> }[] = [];
      for (const [folder, folderHashes] of folders) {
        if (owned.has(folder)) continue;
        for (const root of MANAGED_SKILL_FOLDERS) {
          const target = join(agent.workspacePath, root, folder);
          if (!(yield* pathExists(join(target, "SKILL.md")))) continue;
          if (yield* copyHasAny(target, ownFolderForms(detail.slug, folder, folders))) continue;
          const files = folder === detail.slug ? hashes : folderHashes;
          differing.push({ path: `${root}/${folder}`, folder, target, files });
        }
      }
      if (differing.length === 0) return stale;
      const older = yield* this.savedRevisionHashes(detail, { olderOnly: true });
      for (const { path, folder, target, files } of differing) {
        const olderForms = older.flatMap((saved) => ownFolderForms(detail.slug, folder, saved));
        if (yield* copyHasAny(target, olderForms)) stale.older.push(path);
        else if (!(yield* holdsFiles(target, files))) stale.changed.push(path);
      }
      return stale;
    });
  }

  separateFolders(agentId: string, skillId: string): Effect.Effect<string[], SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<string[], SkillMarketplaceFailure> {
      const agent = yield* skillSync(() => this.requireAgent(agentId));
      return (yield* readLock(agent.workspacePath)).skills[skillId]?.folders ?? [];
    });
  }

  #availableVersion(skillId: string): Effect.Effect<number, SkillMarketplaceFailure> {
    return skillId.startsWith("local-skill-")
      ? Effect.suspend(() => this.requireLocalLibrary().revision(skillId)).pipe(toSkillMarketplaceFailure)
      : Cache.get(this.#catalogVersions, skillId);
  }

  listInstalledForChatTags(
    agentId: string,
    options: { problems?: boolean } = {},
  ): Effect.Effect<InstalledSkill[], SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<InstalledSkill[], SkillMarketplaceFailure> {
      const agent = yield* skillSync(() => this.requireAgent(agentId));
      const lock = yield* readLock(agent.workspacePath);
      const installed: InstalledSkill[] = yield* listManagedSkillsForChat(agent).pipe(toSkillMarketplaceFailure);
      const parents = new Set(Object.values(lock.skills).map((entry) => entry.slug));
      const providerHomeSkills = yield* providerHomeSkillNames(this.providerSkillHome(agent));
      for (const skill of yield* listFolderSkills(agent, parents, this.#skillFolders(agent), providerHomeSkills))
        if (!skill.problem || options.problems) installed.push(skill);
      for (const entry of Object.values(lock.skills)) {
        if (entry.enabled === false) continue;
        installed.push(
          toInstalledSkill(
            entry,
            entry.version,
            yield* installedState(agent.workspacePath, entry),
            yield* installedSkillDescription(agent.workspacePath, entry),
          ),
        );
      }
      const usableSlugs = new Set(
        installed.flatMap((skill) => (skill.problem || skill.state === "needs-repair" ? [] : [skill.slug])),
      );
      const home = yield* listHomeFolderSkills(usableSlugs, Math.max(0, MAX_LISTED_SKILLS - installed.length));
      const homeSlugs = new Set(home.map((skill) => skill.slug));
      return [...installed.filter((skill) => !(skill.problem && homeSlugs.has(skill.slug))), ...home].sort((a, b) =>
        a.name.localeCompare(b.name),
      );
    });
  }

  install(input: InstallSkillInput): Effect.Effect<InstalledSkill, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<InstalledSkill, SkillMarketplaceFailure> {
      const address = parseGithubSkillId(input.skillId);
      if (address) {
        const agent = yield* skillSync(() => this.requireAgent(input.agentId));
        const github = yield* skillSync(() => this.requireGithub());
        const { detail, bundle } = yield* github.download(address).pipe(toSkillMarketplaceFailure);
        return yield* this.installResolved(agent, detail, bundle, input.replaceModified);
      }
      if (isGithubSkillId(input.skillId))
        return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.notFound")) });
      if (input.versionId) {
        if (input.skillId.startsWith("local-skill-"))
          return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.localHasNoVersion")) });
        return yield* this.installVersion({ ...input, versionId: input.versionId });
      }
      const agent = yield* skillSync(() => this.requireAgent(input.agentId));
      const detail = yield* this.get(input.skillId);
      const bundle = input.skillId.startsWith("local-skill-")
        ? yield* this.requireLocalLibrary().bundle(input.skillId, detail.version).pipe(toSkillMarketplaceFailure)
        : yield* this.auth
            .downloadAuthorized(`/v1/skills/${encodeURIComponent(input.skillId)}/content`)
            .pipe(toSkillMarketplaceFailure);
      if (!input.skillId.startsWith("local-skill-"))
        yield* Cache.set(this.#catalogVersions, input.skillId, detail.version);
      return yield* this.installResolved(agent, detail, bundle, input.replaceModified);
    });
  }

  installVersion(input: {
    agentId: string;
    skillId: string;
    versionId: string;
    replaceModified?: boolean;
  }): Effect.Effect<InstalledSkill, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<InstalledSkill, SkillMarketplaceFailure> {
      const agent = yield* skillSync(() => this.requireAgent(input.agentId));
      const detail = yield* this.auth
        .requestAuthorized(
          `/v1/skills/${encodeURIComponent(input.skillId)}/versions/${encodeURIComponent(input.versionId)}`,
          { method: "GET" },
          decodeMarketplaceSkillDetail,
        )
        .pipe(toSkillMarketplaceFailure);
      const bundle = yield* this.auth
        .downloadAuthorized(
          `/v1/skills/${encodeURIComponent(input.skillId)}/versions/${encodeURIComponent(input.versionId)}/content`,
        )
        .pipe(toSkillMarketplaceFailure);
      return yield* this.installResolved(agent, detail, bundle, input.replaceModified);
    });
  }

  installPublicVersion(input: {
    agentId: string;
    skillId: string;
    versionId: string;
  }): Effect.Effect<InstalledSkill, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<InstalledSkill, SkillMarketplaceFailure> {
      const agent = yield* skillSync(() => this.requireAgent(input.agentId));
      const path = `/v1/skills/${encodeURIComponent(input.skillId)}/versions/${encodeURIComponent(input.versionId)}`;
      const detail = yield* this.readPublicCatalogJson(path, decodeMarketplaceSkillDetail);
      const bundle = yield* this.readPublicCatalogBytes(`${path}/content`);
      return yield* this.installResolved(agent, detail, bundle);
    });
  }

  private publicCatalogResponse(path: string): Effect.Effect<Response, SkillMarketplaceFailure> {
    return Effect.tryPromise({
      try: (signal) => {
        const url = new URL(path, OPENBOT_AGENT_TEMPLATE_ORIGIN);
        if (url.origin !== OPENBOT_AGENT_TEMPLATE_ORIGIN) throw new Error("Public catalog URL is invalid.");
        return this.publicFetch(url, {
          headers: { accept: "application/json" },
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        });
      },
      catch: () => publicSkillFailure(),
    });
  }

  private readPublicCatalogJson<T>(
    path: string,
    decode: (value: unknown) => T,
  ): Effect.Effect<T, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* () {
      const response = yield* this.publicCatalogResponse(path);
      if (!response.ok) return yield* publicSkillFailure();
      const value = yield* Effect.tryPromise({ try: () => response.json(), catch: () => publicSkillFailure() });
      return yield* Effect.try({ try: () => decode(value), catch: () => publicSkillFailure() });
    });
  }

  private readPublicCatalogBytes(path: string): Effect.Effect<Uint8Array, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* () {
      const response = yield* this.publicCatalogResponse(path);
      if (!response.ok) return yield* publicSkillFailure();
      const contentLength = Number(response.headers.get("Content-Length"));
      if (Number.isFinite(contentLength) && contentLength > MAX_BYTES) return yield* publicSkillFailure();
      return yield* Effect.tryPromise({
        try: () => readLimitedResponse(response, MAX_BYTES),
        catch: () => publicSkillFailure(),
      });
    });
  }

  listTemplateSkills(agentId: string): Effect.Effect<AgentTemplateSkill[], SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<AgentTemplateSkill[], SkillMarketplaceFailure> {
      const agent = yield* skillSync(() => this.requireAgent(agentId));
      const lock = yield* readLock(agent.workspacePath);
      yield* damagedRecordFailure(lock);
      const result: AgentTemplateSkill[] = [];
      for (const entry of Object.values(lock.skills)) {
        if (entry.enabled === false) continue;
        if (entry.skillId.startsWith("local-skill-") || isGithubSkillId(entry.skillId)) {
          const [directory] = targetDirectories(agent.workspacePath, entry.slug);
          result.push(yield* embeddedSkill(join(directory, "SKILL.md"), entry.name));
        } else result.push({ kind: "marketplace", ...(yield* this.publishedReferenceEffect(agent, entry)) });
      }
      for (const skill of yield* listFolderSkills(agent, lockedSlugs(lock), this.#skillFolders(agent))) {
        if (skill.problem || !skill.location || MANAGED_SKILL_SLUGS.has(skill.slug)) continue;
        result.push(yield* embeddedSkill(join(agent.workspacePath, skill.location, "SKILL.md"), skill.name));
      }
      const slugs = new Set<string>();
      for (const skill of result) {
        if (slugs.has(skill.slug))
          return yield* new SkillMarketplaceFailure({
            cause: new Error(sourceText("error.skill.duplicateSlug", { slug: skill.slug })),
          });
        slugs.add(skill.slug);
      }
      return result.sort((a, b) => a.name.localeCompare(b.name));
    });
  }

  private publishedReferenceEffect(
    agent: AgentSummary,
    entry: LockEntry,
  ): Effect.Effect<MarketplaceAgentSkill, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<MarketplaceAgentSkill, SkillMarketplaceFailure> {
      const state = yield* installedState(agent.workspacePath, entry);
      if (state !== "installed")
        return yield* new SkillMarketplaceFailure({
          cause: new Error(sourceText("error.skill.publishNeedsRepair", { name: entry.name })),
        });
      let versionId = entry.versionId;
      if (!versionId) {
        const detail = yield* this.get(entry.skillId);
        if (detail.version !== entry.version)
          return yield* new SkillMarketplaceFailure({
            cause: new Error(sourceText("error.skill.publishUntracked", { name: entry.name })),
          });
        versionId = detail.versionId;
      }
      return {
        skillId: entry.skillId,
        versionId,
        slug: entry.slug,
        name: entry.name,
        version: entry.version,
      };
    });
  }

  private serialize<A>(
    agentId: string,
    operation: Effect.Effect<A, SkillMarketplaceFailure>,
  ): Effect.Effect<A, SkillMarketplaceFailure> {
    return Effect.suspend(() => {
      const entry = this.#writes.get(agentId) ?? { gate: Semaphore.makeUnsafe(1), users: 0 };
      entry.users += 1;
      this.#writes.set(agentId, entry);
      return entry.gate.withPermit(Effect.uninterruptible(operation)).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            entry.users -= 1;
            if (entry.users === 0) this.#writes.delete(agentId);
          }),
        ),
      );
    });
  }

  private installResolved(
    agent: AgentSummary,
    detail: MarketplaceSkillDetail,
    bundle: Uint8Array,
    replaceModified = false,
    source: SkillInstallSource = "manual",
    pastLimit = false,
  ) {
    return this.serialize(
      agent.id,
      this.writeResolvedEffect(agent, detail, bundle, replaceModified, source, pastLimit),
    );
  }

  localEdits(input: {
    agentId: string;
    skillId: string;
    revision?: number | undefined;
  }): Effect.Effect<LocalSkillEdits, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<LocalSkillEdits, SkillMarketplaceFailure> {
      const agent = yield* skillSync(() => this.requireAgent(input.agentId));
      const lock = yield* readLock(agent.workspacePath);
      const valid = lock.skills[input.skillId];
      const entry = valid ?? lock.damaged[input.skillId]?.entry;
      if (!entry) return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.notFound")) });
      const saved =
        input.revision === undefined
          ? []
          : yield* this.savedRevisionHashes(
              yield* this.requireLocalLibrary().get(input.skillId, input.revision).pipe(toSkillMarketplaceFailure),
              { withOwnRevision: true },
            );
      const files = new Set<string>();
      const stamps: string[] = [];
      for (const [folder, expected] of recordedFolders(entry)) {
        const accepted = saved.flatMap((folders) => {
          const hashes = folders.get(folder);
          return hashes ? [hashes] : [];
        });
        copy: for (const target of copyDirectories(
          agent.workspacePath,
          folder,
          valid ? valid.enabled !== false : null,
        )) {
          if (!(yield* pathExists(target))) continue;
          for (const hashes of accepted) if (yield* copyHas(target, hashes)) continue copy;
          for (const [name, stamp] of yield* editedSkillFiles(target, expected)) {
            files.add(folder === entry.slug ? name : `${folder}/${name}`);
            stamps.push(JSON.stringify([target, name, stamp]));
          }
        }
      }
      return { name: entry.name, files: [...files].sort(), fingerprint: sha256(Buffer.from(stamps.sort().join("\n"))) };
    });
  }

  private savedRevisionHashes(
    detail: MarketplaceSkillDetail,
    options: { withOwnRevision?: boolean; olderOnly?: boolean } = {},
  ): Effect.Effect<Map<string, Record<string, string>>[]> {
    return Effect.gen({ self: this }, function* () {
      const library = this.localLibrary;
      if (!library || !detail.id.startsWith("local-skill-")) return [];
      const revisions = yield* Effect.result(library.revisions(detail.id));
      if (Result.isFailure(revisions)) return [];
      const result: Map<string, Record<string, string>>[] = [];
      for (const revision of revisions.success) {
        if (revision === detail.version && !options.withOwnRevision) continue;
        if (options.olderOnly && revision > detail.version) continue;
        const hashes = yield* Effect.result(
          library.bundle(detail.id, revision).pipe(
            toSkillMarketplaceFailure,
            Effect.flatMap((bundle) => skillSync(() => fileHashes(readSkillArchive(bundle).files))),
          ),
        );
        if (Result.isSuccess(hashes))
          result.push(skillFolders(detail.slug, hashes.success, packChildren(detail.slug, hashes.success)));
      }
      return result;
    });
  }

  private writeResolvedEffect(
    agent: AgentSummary,
    detail: MarketplaceSkillDetail,
    bundle: Uint8Array,
    replaceModified: boolean,
    source: SkillInstallSource,
    pastLimit: boolean,
  ): Effect.Effect<InstalledSkill, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<InstalledSkill, SkillMarketplaceFailure> {
      yield* skillSync(() => this.requireAgent(agent.id));
      if (sha256(bundle) !== detail.bundleSha256)
        return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.bundleMismatch")) });
      const readable = isLocalSkillId(detail.id) ? yield* skillSync(() => withQuotedFrontmatter(bundle)) : bundle;
      const { files, names, executable } = yield* skillSync(() => readSkillArchive(readable));
      const { name } = yield* skillSync(() => inspectSkillFile(files["SKILL.md"], names));
      if (!isSkillSlugOfName(detail.slug, name))
        return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.metadataMismatch")) });
      const children = packChildren(detail.slug, files);
      const folders = skillFolders(detail.slug, files, children);
      const hashes = fileHashes(files);
      const hashFolders = skillFolders(detail.slug, hashes, children);
      const executableFolders = skillFolders(
        detail.slug,
        Object.fromEntries([...executable].map((name) => [name, true])),
        children,
      );
      for (const folder of folders.keys()) yield* assertSkillPaths(agent.workspacePath, folder);
      const lock = yield* readLock(agent.workspacePath);
      const replacedId = githubPredecessor(lock, detail.id);
      const existing = lock.skills[detail.id] ?? (replacedId ? lock.skills[replacedId] : undefined);
      const damaged = existing ? undefined : lock.damaged[detail.id];
      delete lock.damaged[detail.id];
      const previous = existing ?? damaged?.entry;
      const otherFolders = lockedSlugs(lock);
      if (
        Object.values(lock.skills).some(
          (entry) =>
            entry.skillId !== detail.id &&
            entry.skillId !== replacedId &&
            entryFolders(entry).some((folder) => folders.has(folder)),
        )
      )
        return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.folderTaken")) });
      const limit = this.skillLimit();
      if (
        !existing &&
        !damaged &&
        !pastLimit &&
        Object.keys(lock.skills).length + Object.keys(lock.damaged).length >= limit
      ) {
        return yield* new SkillMarketplaceFailure({
          cause: new Error(sourceText("error.skill.tooManySkills", { limit })),
        });
      }
      const checked: CheckedCopies = new Map();
      if (previous && !replaceModified) {
        for (const { directory, files } of yield* existingCopies(agent.workspacePath, previous))
          checked.set(directory, yield* presentFiles(directory, files));
        const state = damaged
          ? yield* damagedState(agent.workspacePath, damaged)
          : yield* installedState(agent.workspacePath, previous);
        if (
          state === "modified" &&
          !(yield* onlyNewFiles(agent.workspacePath, previous, checked, [hashFolders], !damaged)) &&
          !(yield* onlyNewFiles(
            agent.workspacePath,
            previous,
            checked,
            [hashFolders, ...(yield* this.savedRevisionHashes(detail))],
            !damaged,
          ))
        )
          return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.replaceModified")) });
      }
      const owned = new Set(
        [...Object.values(lock.skills), ...(damaged?.entry ? [damaged.entry] : [])].flatMap(entryFolders),
      );
      for (const folder of hashFolders.keys()) {
        if (owned.has(folder)) continue;
        if (MANAGED_SKILL_SLUGS.has(folder))
          return yield* new SkillMarketplaceFailure({
            cause: new Error(sourceText("error.skill.managedSlug", { slug: folder })),
          });
        const ownSkillExists = new SkillMarketplaceFailure({
          cause: new Error(sourceText("error.skill.ownSkillExists", { slug: folder })),
        });
        if (yield* pathExists(disabledDirectory(agent.workspacePath, folder))) return yield* ownSkillExists;
        for (const target of targetDirectories(agent.workspacePath, folder)) {
          if (!(yield* pathExists(target))) continue;
          const ownForm = yield* matchingFiles(target, ownFolderForms(detail.slug, folder, hashFolders));
          if (ownForm) {
            checked.set(target, ownForm);
            continue;
          }
          const older = yield* this.savedRevisionHashes(detail, { olderOnly: true });
          const olderForms = older.flatMap((saved) => ownFolderForms(detail.slug, folder, saved));
          return yield* (yield* copyHasAny(target, olderForms))
            ? new SkillMarketplaceFailure({
                cause: new Error(sourceText("error.skill.ownCopyOlder", { slug: folder })),
              })
            : ownSkillExists;
        }
      }
      const receiptId = previous?.receiptId ?? randomUUID();
      const stayDisabled = previous?.enabled === false;
      const dropped = (previous ? entryFolders(previous) : []).filter(
        (folder) => !folders.has(folder) && (existing || !otherFolders.has(folder)),
      );
      for (const folder of dropped) yield* assertSkillPaths(agent.workspacePath, folder);
      const removals = dropped.flatMap((folder) =>
        copyDirectories(agent.workspacePath, folder, damaged && !stayDisabled ? null : !stayDisabled),
      );
      yield* replaceTargets(
        [...folders].flatMap(([folder, folderFiles]) =>
          (stayDisabled
            ? [disabledDirectory(agent.workspacePath, folder)]
            : targetDirectories(agent.workspacePath, folder)
          ).map((target) => ({
            target,
            files: folderFiles,
            executable: new Set(Object.keys(executableFolders.get(folder) ?? {})),
          })),
        ),
        { moveToBackup: this.moveToBackup, removals, checked: replaceModified ? undefined : checked },
      );
      const entry: LockEntry = {
        skillId: detail.id,
        versionId: detail.versionId,
        slug: detail.slug,
        name: detail.name,
        version: detail.version,
        bundleSha256: detail.bundleSha256,
        receiptId,
        files: hashes,
        description: detail.description,
        ...(stayDisabled ? { enabled: false } : {}),
        ...(children.length > 0 ? { folders: children } : {}),
      };
      if (replacedId) delete lock.skills[replacedId];
      lock.skills[detail.id] = entry;
      yield* writeLock(agent.workspacePath, lock);
      for (const folder of dropped)
        yield* removeSkillFolder(disabledDirectory(agent.workspacePath, folder)).pipe(Effect.ignore);
      yield* this.#reportInstall(detail.id, receiptId);
      yield* this.skillsChanged(agent.id, source).pipe(toSkillMarketplaceFailure);
      return toInstalledSkill(entry, detail.version, "installed", entry.description);
    });
  }

  uninstall(input: UninstallSkillInput): Effect.Effect<void, SkillMarketplaceFailure> {
    return this.serialize(input.agentId, this.removeInstalledEffect(input));
  }
  private removeInstalledEffect(input: UninstallSkillInput): Effect.Effect<void, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<void, SkillMarketplaceFailure> {
      const agent = yield* skillSync(() => this.requireAgent(input.agentId));
      const lock = yield* readLock(agent.workspacePath);
      const valid = lock.skills[input.skillId];
      const damaged = lock.damaged[input.skillId];
      delete lock.damaged[input.skillId];
      const entry = valid ?? damaged?.entry;
      const owned = lockedSlugs(lock);
      const folders = entry ? entryFolders(entry).filter((folder) => valid || !owned.has(folder)) : [];
      for (const folder of folders) yield* assertSkillPaths(agent.workspacePath, folder);
      const state = valid
        ? yield* installedState(agent.workspacePath, valid)
        : damaged
          ? yield* damagedState(agent.workspacePath, damaged)
          : undefined;
      if (!state) return;
      if (state === "modified" && !input.removeModified) {
        return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.removeModified")) });
      }
      for (const folder of folders) yield* removeFolder(agent.workspacePath, folder, entry?.enabled !== false);
      delete lock.skills[input.skillId];
      yield* writeLock(agent.workspacePath, lock);
      yield* this.skillsChanged(input.agentId, "manual").pipe(toSkillMarketplaceFailure);
    });
  }

  listLibrary(): Effect.Effect<LibrarySkill[], SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<LibrarySkill[], SkillMarketplaceFailure> {
      const library = yield* skillSync(() => this.requireLocalLibrary());
      const skills = yield* library.list().pipe(toSkillMarketplaceFailure);
      const holders = yield* this.#libraryHolders();
      const icons = new Map<string, string>();
      for (const { bundleSha256, iconUrl } of skills)
        if (iconUrl) icons.set(bundleSha256, this.#listedIcons.get(bundleSha256) ?? (yield* this.#listedIcon(iconUrl)));
      this.#listedIcons = icons;
      return skills.map((skill) => {
        const iconUrl = icons.get(skill.bundleSha256);
        return {
          id: skill.id,
          name: skill.name,
          description: skill.description,
          agentIds: (holders.get(skill.id) ?? []).filter((agentId) => !isWorkflowBuilderAgentId(agentId)),
          ...(iconUrl ? { iconUrl } : {}),
        };
      });
    });
  }

  #listedIcon(iconUrl: string): Effect.Effect<string> {
    if (iconUrl.length <= UNCHANGED_LISTED_ICON_MAX_LENGTH) return Effect.succeed(iconUrl);
    return Effect.yieldNow.pipe(
      Effect.map(() => {
        const fitted = this.fitIcon(Buffer.from(iconUrl.slice(PNG_DATA_URL.length), "base64"));
        const fittedUrl = fitted && `${PNG_DATA_URL}${fitted.toString("base64")}`;
        return fittedUrl && fittedUrl.length < iconUrl.length ? fittedUrl : iconUrl;
      }),
    );
  }

  deleteLibrarySkills(skillIds: readonly string[]): Effect.Effect<void, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<void, SkillMarketplaceFailure> {
      const library = yield* skillSync(() => this.requireLocalLibrary());
      if (!skillIds.every(isLocalSkillId))
        return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.localNotFound")) });
      const holders = yield* this.#libraryHolders();
      for (const skillId of skillIds) {
        for (const agentId of holders.get(skillId) ?? [])
          yield* this.uninstall({ agentId, skillId, removeModified: true });
        yield* library.delete(skillId).pipe(toSkillMarketplaceFailure);
        if (this.newAgentSkills?.get().skillIds.includes(skillId))
          yield* this.setNewAgentSkill({ skillId, enabled: false });
      }
    });
  }

  #libraryHolders(): Effect.Effect<Map<string, string[]>, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<Map<string, string[]>, SkillMarketplaceFailure> {
      const holders = new Map<string, string[]>();
      for (const agent of this.listAgents()) {
        const lock = yield* Effect.result(readLock(agent.workspacePath));
        if (Result.isFailure(lock)) continue;
        for (const skillId of [...Object.keys(lock.success.skills), ...Object.keys(lock.success.damaged)]) {
          if (!isLocalSkillId(skillId)) continue;
          holders.set(skillId, [...(holders.get(skillId) ?? []), agent.id]);
        }
      }
      return holders;
    });
  }

  setEnabled(input: SetEnabledSkillInput): Effect.Effect<InstalledSkill, SkillMarketplaceFailure> {
    return this.serialize(input.agentId, this.changeEnabledEffect(input));
  }
  private changeEnabledEffect(input: SetEnabledSkillInput): Effect.Effect<InstalledSkill, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<InstalledSkill, SkillMarketplaceFailure> {
      const agent = yield* skillSync(() => this.requireAgent(input.agentId));
      const lock = yield* readLock(agent.workspacePath);
      const entry = lock.skills[input.skillId];
      if (!entry && lock.damaged[input.skillId])
        return yield* new SkillMarketplaceFailure({
          cause: new Error(
            sourceText(input.enabled ? "error.skill.enableNeedsRepair" : "error.skill.disableNeedsRepair"),
          ),
        });
      if (!entry) return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.notFound")) });
      const folders = entryFolders(entry);
      for (const folder of folders) yield* assertSkillPaths(agent.workspacePath, folder);
      const currentlyEnabled = entry.enabled !== false;
      if (currentlyEnabled === input.enabled) {
        return toInstalledSkill(
          entry,
          entry.version,
          yield* installedState(agent.workspacePath, entry),
          yield* installedSkillDescription(agent.workspacePath, entry),
        );
      }
      if (input.enabled) {
        for (const folder of folders) {
          if (!(yield* pathExists(disabledDirectory(agent.workspacePath, folder))))
            return yield* new SkillMarketplaceFailure({
              cause: new Error(sourceText("error.skill.enableNeedsRepair")),
            });
          for (const target of targetDirectories(agent.workspacePath, folder)) {
            if (yield* pathExists(target))
              return yield* new SkillMarketplaceFailure({
                cause: new Error(sourceText("error.skill.providerFolderOccupied")),
              });
          }
        }
        const writes: SkillFolderWrite[] = [];
        for (const folder of folders) {
          const { files, executable } = yield* readSkillFiles(disabledDirectory(agent.workspacePath, folder));
          for (const target of targetDirectories(agent.workspacePath, folder))
            writes.push({ target, files, executable });
        }
        yield* replaceTargets(writes);
        for (const folder of folders)
          yield* skillIO(() => rm(disabledDirectory(agent.workspacePath, folder), { recursive: true, force: true }));
        delete entry.enabled;
        yield* writeLock(agent.workspacePath, lock);
      } else {
        const state = yield* installedState(agent.workspacePath, entry);
        if (state === "needs-repair")
          return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.disableNeedsRepair")) });
        const changedCopies =
          state === "modified" ? yield* changedCopiesToKeep(agent.workspacePath, entry) : new Map<string, string>();
        const moves: Array<{ source: string; stash: string }> = [];
        for (const folder of folders) {
          const [primary, fallback] = targetDirectories(agent.workspacePath, folder);
          const source =
            changedCopies.get(folder) ??
            ((yield* pathExists(primary)) ? primary : (yield* pathExists(fallback)) ? fallback : null);
          const stash = disabledDirectory(agent.workspacePath, folder);
          if (source) moves.push({ source, stash });
          else if (!(yield* pathExists(stash)))
            return yield* new SkillMarketplaceFailure({
              cause: new Error(sourceText("error.skill.disableNeedsRepair")),
            });
        }
        const moved: typeof moves = [];
        const removing = join(removingDirectory(agent.workspacePath), randomUUID());
        const outcome = yield* Effect.result(
          Effect.gen(function* () {
            for (const move of moves) {
              yield* skillIO(() => mkdir(dirname(move.stash), { recursive: true, mode: 0o700 }));
              if (yield* pathExists(move.stash)) yield* skillIO(() => rm(move.stash, { recursive: true, force: true }));
              yield* moveSkillFolder(move.source, move.stash);
              moved.push(move);
            }
            for (const folder of folders)
              for (const target of targetDirectories(agent.workspacePath, folder)) {
                if (!(yield* pathExists(target))) continue;
                const aside = join(removing, String(moved.length));
                yield* skillIO(() => mkdir(removing, { recursive: true, mode: 0o700 }));
                yield* moveSkillFolder(target, aside);
                moved.push({ source: target, stash: aside });
              }
            entry.enabled = false;
            yield* writeLock(agent.workspacePath, lock);
          }),
        );
        if (Result.isFailure(outcome)) {
          delete entry.enabled;
          for (const move of moved.reverse())
            yield* skillIO(() => rename(move.stash, move.source)).pipe(Effect.catch(() => Effect.void));
          return yield* outcome.failure;
        }
        yield* skillIO(() => rm(removing, { recursive: true, force: true })).pipe(Effect.catch(() => Effect.void));
      }
      yield* this.skillsChanged(input.agentId, "manual").pipe(toSkillMarketplaceFailure);
      return toInstalledSkill(
        entry,
        entry.version,
        yield* installedState(agent.workspacePath, entry),
        yield* installedSkillDescription(agent.workspacePath, entry),
      );
    });
  }

  #skillFolders(agent: AgentSummary): readonly [string, ...string[]] {
    return agentSkillFolders(agent, this.customAgents());
  }

  private requireAgent(agentId: string): AgentSummary {
    const agent = this.listAgents().find((candidate) => candidate.id === agentId);
    if (!agent) throw new Error(sourceText("error.skill.chooseLocalAgent"));
    return agent;
  }

  private requireGithub(): GithubSkillSourceReader {
    if (!this.github) throw new Error(sourceText("error.skill.githubUnavailable"));
    return this.github;
  }

  requireLocalLibrary(): LocalSkillLibrary {
    if (!this.localLibrary) throw new Error(sourceText("error.skill.localLibraryUnavailable"));
    return this.localLibrary;
  }

  installLocal(
    input: {
      agentId: string;
      skillId: string;
      revision: number;
      replaceModified?: boolean;
      pastLimit?: boolean;
    },
    source: SkillInstallSource = "manual",
  ): Effect.Effect<InstalledSkill, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<InstalledSkill, SkillMarketplaceFailure> {
      const { detail, bundle } = yield* this.localRevision(input.skillId, input.revision);
      return yield* this.installResolved(
        yield* skillSync(() => this.requireAgent(input.agentId)),
        detail,
        bundle,
        input.replaceModified,
        source,
        input.pastLimit,
      );
    });
  }

  createLocal(input: {
    agentId: string;
    checkCapacity: boolean;
    create: Effect.Effect<MarketplaceSkillDetail, LocalSkillFailure>;
    installs: (skill: MarketplaceSkillDetail) => boolean;
  }): Effect.Effect<
    { skill: MarketplaceSkillDetail; installFailure: SkillMarketplaceFailure | null },
    SkillMarketplaceFailure
  > {
    return this.serialize(
      input.agentId,
      Effect.gen({ self: this }, function* () {
        const agent = yield* skillSync(() => this.requireAgent(input.agentId));
        const limit = this.skillLimit();
        const isFull = this.lockedSkillIds(agent.id).pipe(Effect.map((ids) => ids.length >= limit));
        const tooManySkills = new SkillMarketplaceFailure({
          cause: new Error(sourceText("error.skill.tooManySkills", { limit })),
        });
        if (input.checkCapacity && (yield* isFull)) return yield* tooManySkills;
        const skill = yield* input.create.pipe(toSkillMarketplaceFailure);
        if (!input.installs(skill)) return { skill, installFailure: null };
        if (!input.checkCapacity && (yield* isFull.pipe(Effect.orElseSucceed(() => false)))) {
          const library = yield* skillSync(() => this.requireLocalLibrary());
          yield* library.delete(skill.id).pipe(toSkillMarketplaceFailure);
          return yield* tooManySkills;
        }
        const installed = yield* Effect.result(
          this.localRevision(skill.id, skill.version).pipe(
            Effect.flatMap(({ detail, bundle }) =>
              this.writeResolvedEffect(agent, detail, bundle, false, "manual", false),
            ),
          ),
        );
        return { skill, installFailure: Result.isFailure(installed) ? installed.failure : null };
      }),
    );
  }

  private localRevision(
    skillId: string,
    revision: number,
  ): Effect.Effect<{ detail: MarketplaceSkillDetail; bundle: Uint8Array }, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* () {
      const library = yield* skillSync(() => this.requireLocalLibrary());
      const detail = yield* library.get(skillId, revision).pipe(toSkillMarketplaceFailure);
      const bundle = yield* library.bundle(skillId, revision).pipe(toSkillMarketplaceFailure);
      return { detail, bundle };
    });
  }

  replaceLocal(input: {
    agentId: string;
    previousId: string;
    skillId: string;
    revision: number;
  }): Effect.Effect<void, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* () {
      const { agentId, previousId, skillId, revision } = input;
      const { workspacePath } = yield* skillSync(() => this.requireAgent(agentId));
      const lock = yield* readLock(workspacePath);
      const damaged = lock.damaged[previousId];
      const previous = lock.skills[previousId] ?? damaged?.entry;
      const state = damaged
        ? yield* damagedState(workspacePath, damaged)
        : previous && (yield* installedState(workspacePath, previous));
      if (state === "modified")
        return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.replaceModified")) });
      yield* this.installLocal({ agentId, skillId, revision, pastLimit: true });
      if (previous?.enabled === false) yield* this.setEnabled({ agentId, skillId, enabled: false });
      yield* this.uninstall({ agentId, skillId: previousId });
    });
  }

  restoreCatalogSkill(input: {
    agentId: string;
    entry: CatalogSkillEntry;
    files: Record<string, Uint8Array>;
    executable: ReadonlySet<string>;
  }): Effect.Effect<void, SkillMarketplaceFailure> {
    return this.serialize(input.agentId, this.restoreCatalogSkillEffect(input));
  }

  private restoreCatalogSkillEffect({
    agentId,
    entry,
    files,
    executable,
  }: {
    agentId: string;
    entry: CatalogSkillEntry;
    files: Record<string, Uint8Array>;
    executable: ReadonlySet<string>;
  }): Effect.Effect<void, SkillMarketplaceFailure> {
    return Effect.gen({ self: this }, function* (): Effect.fn.Return<void, SkillMarketplaceFailure> {
      const { workspacePath } = yield* skillSync(() => this.requireAgent(agentId));
      const folders = skillFolders(entry.slug, files, entry.folders ?? []);
      const executableFolders = skillFolders(
        entry.slug,
        Object.fromEntries([...executable].map((name) => [name, true])),
        entry.folders ?? [],
      );
      for (const folder of entryFolders(entry)) yield* assertSkillPaths(workspacePath, folder);
      const lock = yield* readLock(workspacePath);
      const owned = lockedSlugs(lock);
      if (
        lock.skills[entry.skillId] ||
        lock.damaged[entry.skillId] ||
        entryFolders(entry).some((folder) => owned.has(folder))
      )
        return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.folderTaken")) });
      yield* replaceTargets(
        [...folders].flatMap(([folder, folderFiles]) =>
          targetDirectories(workspacePath, folder).map((target) => ({
            target,
            files: folderFiles,
            executable: new Set(Object.keys(executableFolders.get(folder) ?? {})),
          })),
        ),
      );
      lock.skills[entry.skillId] = entry;
      yield* writeLock(workspacePath, lock);
      yield* this.skillsChanged(agentId, "manual").pipe(toSkillMarketplaceFailure);
    });
  }

  private absoluteUrl(value: string | null): string | null {
    return value ? this.auth.resolveApiUrl(value) : null;
  }
}

function installedCopyFolders(skill: InstalledSkill, reads: readonly string[]): string[] {
  if (isFolderSkill(skill)) return skill.location ? [skill.location] : [];
  if (!isSkillEnabled(skill) || skill.problem || skill.state === "needs-repair") return [];
  const managed = new Set<string>(MANAGED_SKILL_FOLDERS);
  const folders = new Set([...reads.filter((folder) => managed.has(folder)), ...managed]);
  return [...folders].map((folder) => `${folder}/${skill.slug}`);
}

function targetDirectories(workspace: string, slug: string): [string, string] {
  const [agents, claude] = MANAGED_SKILL_FOLDERS;
  return [join(workspace, agents, slug), join(workspace, claude, slug)];
}

function disabledDirectory(workspace: string, slug: string): string {
  return join(workspace, ...DISABLED_SKILL_FOLDER.split("/"), slug);
}

function removingDirectory(workspace: string): string {
  return join(workspace, ".openbot", "skills-removing");
}

export function packChildren<T>(slug: string, files: Record<string, T>): string[] {
  return Object.keys(files)
    .flatMap((path) => {
      const child = /^skills\/([^/]+)\/SKILL\.md$/u.exec(path)?.[1];
      return child?.startsWith(`${slug}-`) && SKILL_FOLDER_PATTERN.test(child) ? [child] : [];
    })
    .sort();
}

function skillFolders<T>(slug: string, files: Record<string, T>, children: readonly string[]) {
  const folders = new Map<string, Record<string, T>>([[slug, {}]]);
  for (const [path, value] of Object.entries(files)) {
    const [root, child = "", ...rest] = path.split("/");
    const nested = root === "skills" && children.includes(child);
    const folder = nested ? child : slug;
    const bucket = folders.get(folder) ?? {};
    bucket[nested ? rest.join("/") : path] = value;
    folders.set(folder, bucket);
  }
  return folders;
}

function ownFolderForms(
  slug: string,
  folder: string,
  folders: ReadonlyMap<string, Record<string, string>>,
): Record<string, string>[] {
  const files = folders.get(folder);
  if (!files) return [];
  if (folder !== slug || folders.size === 1) return [files];
  const withChildren = { ...files };
  for (const [child, childFiles] of folders)
    if (child !== slug)
      for (const [name, hash] of Object.entries(childFiles)) withChildren[`skills/${child}/${name}`] = hash;
  return [files, withChildren];
}

function recordedFolders(entry: LockEntry): Map<string, Record<string, string>> {
  const folders = skillFolders(entry.slug, entry.files, entry.folders ?? []);
  for (const folder of entry.folders ?? []) if (!folders.has(folder)) folders.set(folder, {});
  return folders;
}

function copyDirectories(workspace: string, folder: string, enabled: boolean | null): string[] {
  return [
    ...(enabled === false ? [] : targetDirectories(workspace, folder)),
    ...(enabled === true ? [] : [disabledDirectory(workspace, folder)]),
  ];
}

function entryFolders(entry: LockEntry): string[] {
  return [entry.slug, ...(entry.folders ?? [])];
}

const removeFolder = Effect.fn("SkillMarketplace.removeFolder")(function* (
  workspace: string,
  folder: string,
  enabled: boolean,
) {
  for (const target of [...(enabled ? targetDirectories(workspace, folder) : []), disabledDirectory(workspace, folder)])
    yield* skillIO(() => rm(target, { recursive: true, force: true }));
});

function githubPredecessor(lock: SkillsLock, skillId: string): string | undefined {
  return Object.keys(lock.skills).find((key) => isOtherGithubCommit(skillId, key));
}

function toInstalledSkill(
  entry: LockEntry,
  availableVersion: number,
  state: "installed" | "modified" | "needs-repair" | "update-available",
  description?: string,
): InstalledSkill {
  const resolved = state === "installed" && availableVersion > entry.version ? "update-available" : state;
  const resolvedDescription = trimmedSkillDescription(description ?? entry.description);
  return {
    skillId: entry.skillId,
    slug: entry.slug,
    name: entry.name,
    installedVersion: entry.version,
    availableVersion,
    state: resolved,
    enabled: entry.enabled !== false,
    origin: entry.skillId.startsWith("local-skill-") ? "local" : "marketplace",
    ...(resolvedDescription ? { description: resolvedDescription } : {}),
  };
}

const installedSkillDescription = Effect.fn("SkillMarketplace.description")(function* (
  workspace: string,
  entry: LockEntry,
) {
  const stored = trimmedSkillDescription(entry.description);
  if (stored) return stored;
  const roots =
    entry.enabled === false ? [disabledDirectory(workspace, entry.slug)] : targetDirectories(workspace, entry.slug);
  for (const root of roots) {
    const result = yield* Effect.result(
      skillIO(() => readFile(join(root, "SKILL.md"), "utf8")).pipe(
        Effect.flatMap((text) => skillSync(() => parseSkillMarkdownDescription(text))),
      ),
    );
    if (Result.isSuccess(result) && result.success) return result.success;
  }
});

function trimmedSkillDescription(value: unknown): string | undefined {
  if (!isString(value)) return undefined;
  const description = value.trim();
  return description && description.length <= SKILL_DESCRIPTION_MAX_LENGTH ? description : undefined;
}

function parseSkillMarkdownDescription(text: string): string | undefined {
  const match = text.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u);
  if (!match) return undefined;
  const metadata = parseYaml(match[1] ?? "");
  if (!isDynamicRecord(metadata)) return undefined;
  return trimmedSkillDescription(metadata.description);
}

const readSkillFiles = Effect.fn("SkillMarketplace.readFiles")(function* (root: string) {
  const files: Record<string, Uint8Array> = {};
  const executable = new Set<string>();
  const visit = (directory: string): Effect.Effect<void, SkillMarketplaceFailure> =>
    Effect.gen(function* () {
      for (const entry of yield* skillIO(() => readdir(directory, { withFileTypes: true }))) {
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink())
          return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.symlinks")) });
        if (entry.isDirectory()) {
          if (!isRuntimeCacheFolder(entry.name)) yield* visit(path);
        } else if (entry.isFile()) {
          const name = relative(root, path).replaceAll("\\", "/");
          files[name] = new Uint8Array(yield* skillIO(() => readFile(path)));
          if ((yield* skillIO(() => lstat(path))).mode & 0o111) executable.add(name);
        }
      }
    });
  yield* visit(root);
  return { files, executable };
});

const HELD_SKILL_FOLDER_WAITS_MS: readonly number[] = [10, 50, 100, 250, 500, 1000, 1000];

const renameSkillFolder = Effect.fn("SkillMarketplace.renameFolder")(function* (
  from: string,
  to: string,
  move: MoveFolder = rename,
) {
  for (let attempt = 0; ; attempt += 1) {
    const renamed = yield* Effect.result(skillIO(() => move(from, to)));
    if (Result.isSuccess(renamed)) return;
    const wait = HELD_SKILL_FOLDER_WAITS_MS[attempt];
    if (wait === undefined || !isHeldTargetError(renamed.failure.cause)) return yield* renamed.failure;
    yield* Effect.sleep(wait);
  }
});

const copySkillFolder = (from: string, to: string) =>
  skillIO(() => cp(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true }));

const removeSkillFolder = (folder: string) =>
  skillIO(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }));

const moveSkillFolder = Effect.fn("SkillMarketplace.moveFolder")(function* (
  from: string,
  to: string,
  options: { move?: MoveFolder | undefined; beforeRemove?: Effect.Effect<void, SkillMarketplaceFailure> } = {},
) {
  const renamed = yield* Effect.result(renameSkillFolder(from, to, options.move));
  if (Result.isSuccess(renamed)) return;
  if (!isCrossDeviceError(renamed.failure.cause)) return yield* renamed.failure;
  yield* copySkillFolder(from, to).pipe(
    Effect.andThen(options.beforeRemove ?? Effect.void),
    Effect.onError(() => removeSkillFolder(to).pipe(Effect.ignore)),
  );
  yield* removeSkillFolder(from).pipe(
    Effect.onError(() => copySkillFolder(to, from).pipe(Effect.andThen(removeSkillFolder(to)), Effect.ignore)),
  );
});

interface SkillFolderContent {
  files: Record<string, Uint8Array>;
  executable: ReadonlySet<string>;
}

interface SkillFolderWrite extends SkillFolderContent {
  target: string;
}

const overwriteSkillFolder = Effect.fn("SkillMarketplace.overwriteFolder")(function* (
  root: string,
  { files, executable }: SkillFolderContent,
) {
  const paths = Object.keys(files);
  const prune = (directory: string): Effect.Effect<void, SkillMarketplaceFailure> =>
    Effect.gen(function* () {
      for (const entry of yield* skillIO(() => readdir(directory, { withFileTypes: true }))) {
        const path = join(directory, entry.name);
        const name = relative(root, path).replaceAll("\\", "/");
        if (entry.isDirectory()) {
          if (isRuntimeCacheFolder(entry.name)) continue;
          if (paths.some((expectedPath) => expectedPath.startsWith(`${name}/`))) yield* prune(path);
          else yield* skillIO(() => rm(path, { recursive: true, force: true, maxRetries: 5 }));
        } else if (!Object.hasOwn(files, name)) yield* skillIO(() => rm(path, { force: true, maxRetries: 5 }));
      }
    });
  yield* prune(root);
  yield* writeFiles(root, files, executable);
});

const overwriteHeldSkillFolder = Effect.fn("SkillMarketplace.overwriteHeldFolder")(function* (
  target: string,
  next: SkillFolderContent,
  previous: SkillFolderContent,
) {
  const written = yield* Effect.result(overwriteSkillFolder(target, next));
  if (Result.isSuccess(written)) return;
  yield* overwriteSkillFolder(target, previous).pipe(Effect.ignore);
  return yield* written.failure;
});

const replaceTargets = Effect.fn("SkillMarketplace.replaceTargets")(function* (
  writes: ReadonlyArray<SkillFolderWrite>,
  options?: { moveToBackup: MoveFolder; removals: string[]; checked: CheckedCopies | undefined },
) {
  const completed: Array<{
    target: string;
    backup: string | null;
    previous?: SkillFolderContent;
    written?: SkillFolderContent["files"];
  }> = [];
  const verify = Effect.fn("SkillMarketplace.verifyCopy")(function* (target: string, path: string) {
    if (!options?.checked) return;
    const hashes = options.checked.get(target);
    if (!hashes || !(yield* copyHas(path, hashes)))
      return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.replaceModified")) });
  });
  const setAsideFolder = (target: string, backup: string) =>
    moveSkillFolder(target, backup, { move: options?.moveToBackup, beforeRemove: verify(target, target) });
  const outcome = yield* Effect.result(
    Effect.gen(function* () {
      for (const write of writes) {
        const { target, files, executable } = write;
        yield* skillIO(() => mkdir(dirname(target), { recursive: true, mode: 0o700 }));
        const stage = `${target}.openbot-stage-${randomUUID()}`;
        const backup = (yield* pathExists(target)) ? `${target}.openbot-backup-${randomUUID()}` : null;
        const previous = yield* Effect.gen(function* () {
          yield* writeFiles(stage, files, executable);
          if (backup) {
            const setAside = yield* Effect.result(setAsideFolder(target, backup));
            if (Result.isFailure(setAside)) {
              if (!isHeldTargetError(setAside.failure.cause)) return yield* setAside.failure;
              const held = yield* readSkillFiles(target).pipe(Effect.mapError(() => setAside.failure));
              yield* verify(target, target);
              yield* overwriteHeldSkillFolder(target, write, held);
              yield* skillIO(() => rm(stage, { recursive: true, force: true, maxRetries: 5 })).pipe(Effect.ignore);
              return held;
            }
            const verified = yield* Effect.result(verify(target, backup));
            if (Result.isFailure(verified)) {
              yield* renameSkillFolder(backup, target);
              return yield* verified.failure;
            }
          }
          const moved = yield* Effect.result(renameSkillFolder(stage, target));
          if (Result.isSuccess(moved)) return;
          if (isHeldTargetError(moved.failure.cause) && !(yield* pathExists(target))) {
            const written = yield* Effect.result(writeFiles(target, files, executable));
            if (Result.isSuccess(written)) {
              yield* skillIO(() => rm(stage, { recursive: true, force: true, maxRetries: 5 })).pipe(Effect.ignore);
              return;
            }
            yield* skillIO(() => rm(target, { recursive: true, force: true, maxRetries: 5 })).pipe(Effect.ignore);
          }
          if (backup) yield* renameSkillFolder(backup, target);
          return yield* moved.failure;
        }).pipe(
          Effect.onError(() =>
            skillIO(() => rm(stage, { recursive: true, force: true, maxRetries: 5 })).pipe(Effect.ignore),
          ),
        );
        completed.push(
          previous ? { target, backup: null, previous, written: files } : { target, backup, written: files },
        );
      }
      for (const target of options?.removals ?? []) {
        if (!(yield* pathExists(target))) continue;
        const backup = `${target}.openbot-backup-${randomUUID()}`;
        const setAside = yield* Effect.result(setAsideFolder(target, backup));
        if (Result.isFailure(setAside)) {
          if (!isHeldTargetError(setAside.failure.cause)) return yield* setAside.failure;
          const held = yield* readSkillFiles(target).pipe(Effect.mapError(() => setAside.failure));
          yield* verify(target, target);
          completed.push({ target, backup: null, previous: held });
          yield* removeSkillFolder(target);
          continue;
        }
        completed.push({ target, backup });
        yield* verify(target, backup);
      }
    }),
  );
  if (Result.isFailure(outcome)) {
    for (const item of completed.reverse()) {
      const backup = item.backup;
      if (
        options?.checked &&
        item.written &&
        (yield* pathExists(item.target)) &&
        !(yield* copyHas(item.target, fileHashes(item.written)))
      ) {
        if (backup && Result.isSuccess(yield* Effect.result(verify(item.target, backup))))
          yield* removeSkillFolder(backup).pipe(Effect.ignore);
        continue;
      }
      if (item.previous) {
        if (item.written) yield* overwriteSkillFolder(item.target, item.previous).pipe(Effect.ignore);
        else yield* restoreMissingFiles(item.target, item.previous);
        continue;
      }
      if (item.written) yield* skillIO(() => rm(item.target, { recursive: true, force: true }));
      if (backup) yield* renameSkillFolder(backup, item.target).pipe(Effect.catch(() => Effect.void));
    }
    return yield* outcome.failure;
  }
  yield* Effect.forEach(
    completed,
    (item) => {
      const backup = item.backup;
      return backup ? skillIO(() => rm(backup, { recursive: true, force: true })) : Effect.void;
    },
    { concurrency: "unbounded", discard: true },
  );
}, Effect.uninterruptible);

const writeFiles = Effect.fn("SkillMarketplace.writeFiles")(function* (
  root: string,
  files: Record<string, Uint8Array>,
  executable: ReadonlySet<string>,
  flag: "w" | "wx" = "w",
) {
  for (const [name, bytes] of Object.entries(files)) {
    const path = resolve(root, name);
    if (!path.startsWith(`${resolve(root)}/`) && !path.startsWith(`${resolve(root)}\\`))
      return yield* new SkillMarketplaceFailure({ cause: new Error("Unsafe skill path.") });
    yield* skillIO(() => mkdir(dirname(path), { recursive: true, mode: 0o700 }));
    yield* skillIO(() => writeFile(path, bytes, { flag, mode: executable.has(name) ? 0o700 : 0o600 }));
  }
});

const restoreMissingFiles = (root: string, { files, executable }: SkillFolderContent) =>
  Effect.forEach(
    Object.entries(files),
    ([name, bytes]) => writeFiles(root, { [name]: bytes }, executable, "wx").pipe(Effect.ignore),
    { discard: true },
  );

const hasUnexpectedSkillFiles = Effect.fn("SkillMarketplace.checkFiles")(function* (
  root: string,
  expected: Record<string, string>,
) {
  const visit = (directory: string): Effect.Effect<boolean, SkillMarketplaceFailure> =>
    Effect.gen(function* () {
      for (const entry of yield* skillIO(() => readdir(directory, { withFileTypes: true }))) {
        const path = join(directory, entry.name);
        const name = relative(root, path).replaceAll("\\", "/");
        if (entry.isSymbolicLink()) return true;
        if (entry.isDirectory()) {
          if (isRuntimeCacheFolder(entry.name)) continue;
          if (yield* visit(path)) return true;
        } else if (!entry.isFile() || (!Object.hasOwn(expected, name) && entry.name !== FINDER_METADATA_FILE))
          return true;
      }
      return false;
    });
  return yield* visit(root);
});

const editedSkillFiles = Effect.fn("SkillMarketplace.editedFiles")(function* (
  root: string,
  expected: Record<string, string>,
) {
  const edited = new Map<string, string>();
  const visit = (directory: string): Effect.Effect<void, SkillMarketplaceFailure> =>
    Effect.gen(function* () {
      for (const entry of yield* skillIO(() => readdir(directory, { withFileTypes: true }))) {
        const path = join(directory, entry.name);
        const name = relative(root, path).replaceAll("\\", "/");
        if (entry.isDirectory()) {
          if (!isRuntimeCacheFolder(entry.name)) yield* visit(path);
          continue;
        }
        const hash = entry.isFile() ? expected[name] : undefined;
        if (hash === undefined && entry.isFile() && entry.name === FINDER_METADATA_FILE) continue;
        if (hash !== undefined) {
          if (isRuntimeCacheFile(name)) continue;
          if (sha256(new Uint8Array(yield* skillIO(() => readFile(path)))) === hash) continue;
        }
        const { size, mtimeMs } = yield* skillIO(() => lstat(path));
        edited.set(name, `${size}:${mtimeMs}`);
      }
    });
  yield* visit(root);
  return edited;
});

const installedState = Effect.fn("SkillMarketplace.installedState")(function* (
  workspace: string,
  entry: LockEntry,
): Effect.fn.Return<"installed" | "modified" | "needs-repair", SkillMarketplaceFailure> {
  let state: "installed" | "needs-repair" = "installed";
  for (const [folder, files] of skillFolders(entry.slug, entry.files, entry.folders ?? [])) {
    const folderState = yield* installedFolderState(workspace, folder, files, entry.enabled !== false);
    if (folderState === "modified") return folderState;
    if (folderState === "needs-repair") state = folderState;
  }
  return state;
});

const onlyNewFiles = Effect.fn("SkillMarketplace.onlyNewFiles")(function* (
  workspace: string,
  entry: LockEntry,
  checked: CheckedCopies,
  accepted: ReadonlyArray<ReadonlyMap<string, Record<string, string>>>,
  recordValid: boolean,
): Effect.fn.Return<boolean, SkillMarketplaceFailure> {
  const enabled = recordValid ? entry.enabled !== false : null;
  for (const [folder, files] of recordedFolders(entry)) {
    const acceptedHashes = accepted.flatMap((folders) => {
      const hashes = folders.get(folder);
      return hashes ? [hashes] : [];
    });
    for (const target of copyDirectories(workspace, folder, enabled)) {
      if (!(yield* pathExists(target))) continue;
      const matching = yield* matchingFiles(target, [files, ...acceptedHashes]);
      if (!matching) return false;
      checked.set(target, matching);
    }
  }
  return true;
});

function fileHashes(files: Record<string, Uint8Array>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, sha256(bytes)]));
}

const copyHas = Effect.fn("SkillMarketplace.copyHas")(function* (
  target: string,
  files: Record<string, string>,
): Effect.fn.Return<boolean, SkillMarketplaceFailure> {
  const unexpected = yield* Effect.result(hasUnexpectedSkillFiles(target, files));
  if (Result.isFailure(unexpected) || unexpected.success) return false;
  return yield* holdsFiles(target, files);
});

const holdsFiles = Effect.fn("SkillMarketplace.holdsFiles")(function* (
  target: string,
  files: Record<string, string>,
): Effect.fn.Return<boolean, SkillMarketplaceFailure> {
  for (const [name, hash] of Object.entries(files)) {
    if (isRuntimeCacheFile(name)) continue;
    const content = yield* Effect.result(skillIO(() => readFile(join(target, name))));
    if (Result.isFailure(content)) return false;
    const bytes = new Uint8Array(content.success);
    if (sha256(bytes) === hash) continue;
    if (name !== "SKILL.md") return false;
    const quoted = yield* Effect.result(skillSync(() => quotedSkillMarkdown(bytes)));
    if (Result.isFailure(quoted) || !quoted.success || sha256(quoted.success) !== hash) return false;
  }
  return true;
});

const matchingFiles = Effect.fn("SkillMarketplace.matchingFiles")(function* (
  target: string,
  accepted: readonly Record<string, string>[],
): Effect.fn.Return<Record<string, string> | undefined, SkillMarketplaceFailure> {
  for (const files of accepted) if (yield* copyHas(target, files)) return files;
});

const copyHasAny = (target: string, accepted: readonly Record<string, string>[]) =>
  matchingFiles(target, accepted).pipe(Effect.map((files) => files !== undefined));

const presentFiles = Effect.fn("SkillMarketplace.presentFiles")(function* (
  target: string,
  files: Record<string, string>,
) {
  const present: Record<string, string> = {};
  for (const [name, hash] of Object.entries(files)) if (yield* pathExists(join(target, name))) present[name] = hash;
  return present;
});

const installedFolderState = Effect.fn("SkillMarketplace.installedFolderState")(function* (
  workspace: string,
  folder: string,
  files: Record<string, string>,
  enabled: boolean,
): Effect.fn.Return<"installed" | "modified" | "needs-repair", SkillMarketplaceFailure> {
  const roots = enabled ? targetDirectories(workspace, folder) : [disabledDirectory(workspace, folder)];
  let complete = 0;
  let missing = false;
  for (const target of roots) {
    if (!(yield* pathExists(target))) continue;
    complete += 1;
    const state = yield* skillCopyState(target, files);
    if (state === "modified") return state;
    if (state === "missing-files") missing = true;
  }
  const expected = enabled ? 2 : 1;
  return complete === expected && !missing ? "installed" : "needs-repair";
});

const skillCopyState = Effect.fn("SkillMarketplace.skillCopyState")(function* (
  target: string,
  files: Record<string, string>,
): Effect.fn.Return<"installed" | "modified" | "missing-files", SkillMarketplaceFailure> {
  const unexpected = yield* Effect.result(hasUnexpectedSkillFiles(target, files));
  if (Result.isFailure(unexpected) || unexpected.success) return "modified";
  let missing = false;
  for (const [name, hash] of Object.entries(files)) {
    if (isRuntimeCacheFile(name)) continue;
    const content = yield* Effect.result(skillIO(() => readFile(join(target, name))));
    if (Result.isSuccess(content)) {
      if (sha256(new Uint8Array(content.success)) !== hash) return "modified";
    } else {
      const error = content.failure.cause;
      if (!isDynamicRecord(error) || error.code !== "ENOENT") return "modified";
      missing = true;
    }
  }
  return missing ? "missing-files" : "installed";
});

const changedCopiesToKeep = Effect.fn("SkillMarketplace.changedCopiesToKeep")(function* (
  workspace: string,
  entry: LockEntry,
): Effect.fn.Return<Map<string, string>, SkillMarketplaceFailure> {
  const kept = new Map<string, string>();
  for (const [folder, files] of skillFolders(entry.slug, entry.files, entry.folders ?? [])) {
    const copies: Array<{ target: string; state: "installed" | "modified" | "missing-files" }> = [];
    for (const target of targetDirectories(workspace, folder))
      if (yield* pathExists(target)) copies.push({ target, state: yield* skillCopyState(target, files) });
    const [primary, fallback] = copies;
    if (!primary || !fallback || copies.some((copy) => copy.state === "missing-files"))
      return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.disableNeedsRepair")) });
    const [keep = primary, other] = copies.filter((copy) => copy.state === "modified");
    const content = yield* readSkillFiles(keep.target);
    if (!other) {
      kept.set(folder, keep.target);
      continue;
    }
    const otherContent = yield* readSkillFiles(other.target);
    if (!sameSkillContent(content, otherContent))
      return yield* new SkillMarketplaceFailure({
        cause: new Error(sourceText("error.skill.disableDifferentChanges")),
      });
    kept.set(folder, otherContent.executable.size > content.executable.size ? other.target : keep.target);
  }
  return kept;
});

function sameSkillContent(left: SkillFolderContent, right: SkillFolderContent): boolean {
  const names = (content: SkillFolderContent) =>
    Object.keys(content.files)
      .filter((name) => basename(name) !== FINDER_METADATA_FILE)
      .sort();
  const leftNames = names(left);
  if (leftNames.join("\n") !== names(right).join("\n")) return false;
  return leftNames.every((name) => {
    const leftBytes = left.files[name];
    const rightBytes = right.files[name];
    return leftBytes !== undefined && rightBytes !== undefined && Buffer.compare(leftBytes, rightBytes) === 0;
  });
}

const embeddedSkill = Effect.fn("SkillMarketplace.embeddedSkill")(function* (
  path: string,
  label: string,
): Effect.fn.Return<AgentTemplateSkill, SkillMarketplaceFailure> {
  const tooLarge = sourceText("error.skill.templateMarkdownTooLarge", { name: label });
  if ((yield* skillIO(() => stat(path))).size > AGENT_TEMPLATE_LIMITS.skillMarkdown)
    return yield* new SkillMarketplaceFailure({ cause: new Error(tooLarge) });
  const markdown = yield* skillIO(() => readFile(path, "utf8"));
  if (markdown.length > AGENT_TEMPLATE_LIMITS.skillMarkdown)
    return yield* new SkillMarketplaceFailure({ cause: new Error(tooLarge) });
  const info = yield* skillSync(() => inspectSkillMarkdown(markdown)).pipe(
    Effect.mapError(
      ({ cause }) =>
        new SkillMarketplaceFailure({
          cause: new Error(`${label}: ${cause instanceof Error ? cause.message : "SKILL.md is invalid."}`),
        }),
    ),
  );
  return { kind: "embedded", slug: info.slug, name: info.name, markdown };
});

function lockedSlugs(lock: SkillsLock): Set<string> {
  return new Set([...Object.values(lock.skills), ...damagedEntries(lock)].flatMap(entryFolders));
}

function lockPath(workspace: string): string {
  return join(workspace, ".openbot", "skills-lock.json");
}
const readLock = Effect.fn("SkillMarketplace.readLock")(function* (
  workspace: string,
): Effect.fn.Return<SkillsLock, SkillMarketplaceFailure> {
  const content = yield* Effect.result(skillIO(() => readFile(lockPath(workspace), "utf8")));
  if (Result.isFailure(content)) {
    const error = content.failure.cause;
    if (isDynamicRecord(error) && error.code === "ENOENT") return { version: 1, skills: {}, damaged: {} };
    return yield* content.failure;
  }
  const lock = yield* skillSync((): SkillsLock => {
    const value = JSON.parse(content.success);
    if (!isDynamicRecord(value) || value.version !== 1 || !isDynamicRecord(value.skills))
      throw new Error(sourceText("error.skill.lockInvalid"));
    const lock: SkillsLock = { version: 1, skills: {}, damaged: {} };
    for (const [key, entry] of Object.entries(value.skills)) {
      if (isLockEntry(entry)) lock.skills[key] = entry;
      else lock.damaged[key] = damagedLockEntry(key, entry);
    }
    return lock;
  });
  for (const entry of damagedEntries(lock)) {
    const copies = yield* existingCopies(workspace, entry);
    const active = copies.some(({ disabled }) => !disabled);
    if (copies.length > 0) entry.enabled = active;
  }
  return lock;
});

function damagedLockEntry(key: string, raw: unknown): DamagedLockEntry {
  const value = isDynamicRecord(raw) ? raw : {};
  const slug = isString(value.slug) && isSafeSkillFolder(value.slug) ? value.slug : undefined;
  if (!slug) return { raw };
  const files = stringRecord(value.files) ?? {};
  const listedFolders = Array.isArray(value.folders) ? value.folders : [];
  const folders = [...new Set([...listedFolders, ...packChildren(slug, files)])].filter(
    (folder): folder is string => isString(folder) && folder.startsWith(`${slug}-`) && isSafeSkillFolder(folder),
  );
  return {
    raw,
    entry: {
      skillId: key,
      slug,
      name: isString(value.name) && value.name.trim() ? value.name : slug,
      version: isNumber(value.version) ? value.version : 0,
      bundleSha256: isString(value.bundleSha256) ? value.bundleSha256 : "",
      receiptId: isString(value.receiptId) ? value.receiptId : randomUUID(),
      files,
      ...(value.enabled === false ? { enabled: false } : {}),
      ...(folders.length > 0 ? { folders } : {}),
    },
  };
}

function isSafeSkillFolder(folder: string): boolean {
  return SKILL_FOLDER_PATTERN.test(folder) && !MANAGED_SKILL_SLUGS.has(folder);
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isDynamicRecord(value)) return undefined;
  const entries = Object.entries(value).flatMap(([name, hash]) => (isString(hash) ? [[name, hash] as const] : []));
  return entries.length === Object.keys(value).length ? Object.fromEntries(entries) : undefined;
}

const damagedRecordFailure = Effect.fn("SkillMarketplace.damagedRecordFailure")(function* (lock: SkillsLock) {
  const [key, damaged] = Object.entries(lock.damaged)[0] ?? [];
  if (key === undefined) return;
  return yield* new SkillMarketplaceFailure({
    cause: new Error(sourceText("error.skill.publishNeedsRepair", { name: damaged?.entry?.name ?? key })),
  });
});

function damagedEntries(lock: SkillsLock): LockEntry[] {
  return Object.values(lock.damaged).flatMap((damaged) => (damaged.entry ? [damaged.entry] : []));
}

const existingCopies = Effect.fn("SkillMarketplace.existingCopies")(function* (workspace: string, entry: LockEntry) {
  const copies: Array<{ directory: string; files: Record<string, string>; disabled: boolean }> = [];
  for (const [folder, files] of recordedFolders(entry))
    for (const directory of copyDirectories(workspace, folder, null))
      if (yield* pathExists(directory))
        copies.push({ directory, files, disabled: directory === disabledDirectory(workspace, folder) });
  return copies;
});

const damagedState = Effect.fn("SkillMarketplace.damagedState")(function* (
  workspace: string,
  damaged: DamagedLockEntry,
): Effect.fn.Return<"modified" | "needs-repair", SkillMarketplaceFailure> {
  if (!damaged.entry) return "needs-repair";
  for (const { directory, files } of yield* existingCopies(workspace, damaged.entry)) {
    const edited = yield* Effect.result(editedSkillFiles(directory, files));
    if (Result.isFailure(edited) || edited.success.size > 0) return "modified";
  }
  return "needs-repair";
});

function damagedInstalledSkill(
  key: string,
  damaged: DamagedLockEntry,
  state: "modified" | "needs-repair",
): InstalledSkill {
  const version = damaged.entry?.version ?? 0;
  return {
    skillId: key,
    slug: damaged.entry?.slug ?? key,
    name: damaged.entry?.name ?? key,
    installedVersion: version,
    availableVersion: version,
    state,
    enabled: damaged.entry?.enabled !== false,
    origin: isLocalSkillId(key) ? "local" : "marketplace",
    problem: sourceText("error.skill.recordDamaged"),
  };
}
export const readPackFolders = Effect.fn("SkillMarketplace.readPackFolders")(function* (workspace: string) {
  const lock = yield* readLock(workspace);
  return new Map(
    Object.values(lock.skills).flatMap(
      (entry): Array<[string, string[]]> => (entry.folders ? [[entry.slug, entry.folders]] : []),
    ),
  );
});
export const readCatalogSkills = Effect.fn("SkillMarketplace.readCatalogSkills")(function* (workspace: string) {
  return Object.values((yield* readLock(workspace)).skills).filter(isCatalogSkillEntry);
});
const writeLock = Effect.fn("SkillMarketplace.writeLock")((workspace: string, lock: SkillsLock) =>
  writeFileAtomically(lockPath(workspace), `${JSON.stringify(storedLock(lock), null, 2)}\n`, {
    createDirectory: true,
  }).pipe(toSkillMarketplaceFailure),
);
const pathExists = Effect.fn("SkillMarketplace.pathExists")((path: string) =>
  skillIO(() => lstat(path)).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  ),
);

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function decodeInstalledReceipt(value: unknown): { installed: true } {
  if (!isDynamicRecord(value) || value.installed !== true) throw new Error("Invalid install receipt response.");
  return { installed: true };
}

function isLockEntry(value: unknown): value is LockEntry {
  return (
    isDynamicRecord(value) &&
    isString(value.skillId) &&
    (value.versionId === undefined || isString(value.versionId)) &&
    isString(value.slug) &&
    isString(value.name) &&
    isNumber(value.version) &&
    isString(value.bundleSha256) &&
    isString(value.receiptId) &&
    isDynamicRecord(value.files) &&
    Object.values(value.files).every(isString) &&
    (value.enabled === undefined || isBoolean(value.enabled)) &&
    (value.description === undefined || isString(value.description)) &&
    (value.folders === undefined ||
      (Array.isArray(value.folders) &&
        value.folders.every(
          (folder) => isString(folder) && folder.startsWith(`${value.slug}-`) && SKILL_FOLDER_PATTERN.test(folder),
        )))
  );
}

export function isCatalogSkillEntry(value: unknown): value is CatalogSkillEntry {
  return (
    isLockEntry(value) &&
    isIdentifier(value.skillId) &&
    !isLocalSkillId(value.skillId) &&
    !isGithubSkillId(value.skillId) &&
    value.enabled !== false &&
    SKILL_FOLDER_PATTERN.test(value.slug) &&
    !entryFolders(value).some((folder) => MANAGED_SKILL_SLUGS.has(folder)) &&
    !Object.keys(value.files).some(isUnsafeArchivePath)
  );
}

function storedLock(lock: SkillsLock) {
  const damaged = Object.fromEntries(Object.entries(lock.damaged).map(([key, entry]) => [key, entry.raw]));
  return { version: 1, skills: { ...damaged, ...lock.skills } };
}

const linkedPathFailure = (path: string) =>
  new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.installPathLinked", { path })) });

const assertWorkspaceRoot = Effect.fn("SkillMarketplace.checkWorkspaceRoot")(function* (workspace: string) {
  const root = yield* Effect.result(skillIO(() => lstat(workspace)));
  if (Result.isFailure(root)) {
    const error = root.failure.cause;
    if (isDynamicRecord(error) && error.code === "ENOENT") return;
    return yield* root.failure;
  }
  if (!root.success.isSymbolicLink()) return;
  const target = yield* Effect.result(skillIO(() => stat(workspace)));
  if (Result.isFailure(target) || !target.success.isDirectory())
    return yield* new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.agentFolderLinkBroken")) });
});

const assertSkillPaths = Effect.fn("SkillMarketplace.checkPaths")(function* (workspace: string, slug: string) {
  yield* assertWorkspaceRoot(resolve(workspace));
  for (const target of [
    ...targetDirectories(workspace, slug),
    disabledDirectory(workspace, slug),
    removingDirectory(workspace),
    lockPath(workspace),
  ]) {
    let current = resolve(workspace);
    const parts = relative(current, target).split(/[\\/]/u);
    for (const part of parts) {
      current = join(current, part);
      const entry = yield* Effect.result(skillIO(() => lstat(current)));
      if (Result.isFailure(entry)) {
        const error = entry.failure.cause;
        if (isDynamicRecord(error) && error.code === "ENOENT") break;
        return yield* entry.failure;
      }
      if (entry.success.isSymbolicLink()) return yield* linkedPathFailure(relative(resolve(workspace), current));
    }
  }
});

export class SkillMarketplaceFailure extends Schema.TaggedError<SkillMarketplaceFailure>()("SkillMarketplaceFailure", {
  cause: Schema.Defect(),
}) {}

const { io: skillIO, sync: skillSync, rewrap: toSkillMarketplaceFailure } = causeHelpers(SkillMarketplaceFailure);

function publicSkillFailure(): SkillMarketplaceFailure {
  return new SkillMarketplaceFailure({ cause: new Error(sourceText("error.skill.notFound")) });
}

async function readLimitedResponse(response: Response, limit: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > limit) throw new Error("Response is too large.");
    return bytes;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error("Response is too large.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
