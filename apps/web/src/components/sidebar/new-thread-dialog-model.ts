import type { PermissionMode, Project, ProviderKind, ProviderView, RpcParams } from '@tuffcode/contracts';

/** Where the new thread runs: the project folder itself, or an isolated worktree. */
export type WorkspaceChoice = 'folder' | 'worktree';

/**
 * Provider kinds that can serve a project on a remote SSH machine. The CLI kinds run
 * their own tools on the desktop, so the server refuses them for a remote project and
 * the dialog filters them out first.
 */
const REMOTE_SERVING_KINDS: ReadonlyArray<ProviderKind> = ['anthropic', 'openai-compatible'];

/** Whether one provider can serve a remote project. */
export function providerServesRemote(kind: ProviderKind): boolean {
  return REMOTE_SERVING_KINDS.includes(kind);
}

/** The enabled providers that can serve a project on a remote machine. */
export function providersForRemote(providers: readonly ProviderView[]): readonly ProviderView[] {
  return providers.filter((entry) => entry.enabled && providerServesRemote(entry.kind));
}

/**
 * The provider id a remote thread starts with: the default when it serves remote, else
 * the first enabled provider that does. Null when none serves remote, which the dialog
 * reports instead of starting a thread the server would refuse.
 */
export function remoteProviderId(
  providers: readonly ProviderView[],
  defaultProviderId: string | null | undefined,
): string | null {
  const serving = providersForRemote(providers);
  if (serving.length === 0) return null;
  if (
    typeof defaultProviderId === 'string' &&
    serving.some((entry) => entry.id === defaultProviderId)
  ) {
    return defaultProviderId;
  }
  return serving[0]?.id ?? null;
}

/**
 * The workspace options the dialog offers. Folder mode always exists; the isolated
 * worktree only exists while the Worktrees capability is on.
 */
export function workspaceChoices(worktreesEnabled: boolean): readonly WorkspaceChoice[] {
  return worktreesEnabled ? ['folder', 'worktree'] : ['folder'];
}

/**
 * The project the dialog opens on: the caller's project when it still exists, else
 * the most recent one. `projects` arrives most-recent-first from the server.
 */
export function resolveInitialProject(
  projects: readonly Project[],
  preferredProjectId: string | null,
): string | null {
  if (
    preferredProjectId !== null &&
    projects.some((project) => project.id === preferredProjectId)
  ) {
    return preferredProjectId;
  }
  return projects[0]?.id ?? null;
}

/** One short line per option, describing where the thread will run. */
export function workspaceConsequence(workspace: WorkspaceChoice): string {
  return workspace === 'worktree'
    ? 'An isolated checkout on a new tuffcode branch. The project folder stays untouched.'
    : 'Runs in the project folder: edits, terminal, and agent changes land in the checkout.';
}

/**
 * The summary under the options: the concrete path and branch the thread will use.
 * A worktree branch is created with the thread, so it is named by pattern.
 */
export function workspaceSummary(project: Project, workspace: WorkspaceChoice): string {
  return workspace === 'worktree'
    ? `New branch tuffcode/<thread> from ${project.defaultBranch}, outside ${project.path}.`
    : `${project.path} on ${project.defaultBranch}.`;
}

export interface CreateThreadParamsInput {
  projectId: string;
  providerId: string;
  modelId: string;
  permissionMode: PermissionMode;
  workspace: WorkspaceChoice;
}

/** The exact `threads.create` payload for the dialog's Start button. */
export function buildCreateThreadParams(
  input: CreateThreadParamsInput,
): RpcParams<'threads.create'> {
  return {
    projectId: input.projectId,
    providerId: input.providerId,
    modelId: input.modelId,
    executionMode: 'work',
    permissionMode: input.permissionMode,
    workspace: input.workspace,
  };
}
