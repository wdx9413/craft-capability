export type ProjectAnchorKind = "repository" | "workspace" | "ephemeral";

export interface ProjectAnchor {
  readonly kind: ProjectAnchorKind;
  readonly slug: string;
  readonly name: string;
  readonly anchorPath: string;
  readonly primaryRoot: string;
  readonly worktreeRoot: string;
  readonly wtHash: string;
  readonly parentWorkspaceSlug: string | null;
  readonly dataRoot: string;
  readonly projectDir: string;
  readonly knowledgeDir: string;
  readonly envFile: string;
  readonly projectMetaFile: string;
  readonly worktreeDir: string;
  readonly worktreeTmpDir: string;
  readonly codeIndexDb: string;
  readonly slimDir: string;
  readonly ephemeralDir: string;
}

export interface ProjectAnchorOptions {
  dataDir?: string;
  deferCreate?: boolean;
  homeDir?: string;
  anchor?: ProjectAnchor;
}

export interface EnvProfile {
  schema?: string;
  java?: {
    version?: string;
    javaHome?: string;
    source?: string;
  };
  maven?: {
    extraArgs?: string[];
    offline?: boolean;
    learnedReason?: string;
    verifiedAt?: string;
  };
  updatedAt?: string;
}

export function resolveCraftDataRoot(options?: ProjectAnchorOptions): string;
export function resolveProjectAnchor(cwd?: string, options?: ProjectAnchorOptions): ProjectAnchor;
export function ensureProjectMeta(anchor: ProjectAnchor): Record<string, unknown> | null;
export function readEnvProfile(cwd?: string, options?: ProjectAnchorOptions): { anchor: ProjectAnchor; env: EnvProfile | null };
export function writeEnvProfile(cwd?: string, patch?: Partial<EnvProfile>, options?: ProjectAnchorOptions): { anchor: ProjectAnchor; env: EnvProfile };
export function resetEnvProfile(cwd?: string, options?: ProjectAnchorOptions): { anchor: ProjectAnchor; removed: boolean };
export function cleanupWorktreeSlot(repoRoot: string, worktreePath: string, options?: ProjectAnchorOptions): boolean;
export function pruneExpiredRuntime(dataRoot: string, ttlMs?: number, nowMs?: number): number;
