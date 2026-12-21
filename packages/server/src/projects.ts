import { existsSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { Project } from '@tuffcode/contracts';
import { newId, worktreesRoot } from '@tuffcode/shared';
import type { Repos } from './db/repos/index.js';
import { badRequest, conflict, notFound } from './errors.js';
import { detectDefaultBranch, removeWorktree, repoRoot, samePath } from './git/worktree.js';

/** The last segment of a POSIX path, for a remote directory the desktop cannot read. */
function posixBasename(path: string): string {
  const parts = path.split('/').filter((part) => part.length > 0);
  const name = parts[parts.length - 1];
  if (name === undefined || name.length === 0) throw badRequest('remote directory is required');
  return name;
}

/**
 * Adds the repository containing `path`. The stored path is the repository root, so
 * adding a subdirectory and adding the root resolve to the same project.
 */
export async function addProject(repos: Repos, path: string): Promise<Project> {
  const requested = resolve(path);
  if (!existsSync(requested)) throw badRequest('project path does not exist');
  const root = await repoRoot(requested);
  if (root === null) throw badRequest('project path is not a git repository');
  if (repos.projects.findByPath(root) !== undefined) {
    throw conflict('project is already added');
  }
  return repos.projects.add({
    id: newId('prj'),
    name: basename(root),
    path: root,
    defaultBranch: await detectDefaultBranch(root),
    createdAt: new Date().toISOString(),
  });
}

/**
 * Adds a project that lives on a remote SSH machine. The desktop cannot read the
 * directory, so the local `existsSync` and git checks are skipped and the name comes
 * from the last path segment. The agent discovers the real default branch through its
 * bash tool; the row starts on `main`.
 */
export async function addRemoteProject(
  repos: Repos,
  path: string,
  machineId: string,
): Promise<Project> {
  const machine = repos.sshMachines.get(machineId);
  if (machine === undefined) throw notFound('machine not found');
  const trimmed = path.trim();
  if (trimmed.length === 0) throw badRequest('remote directory is required');
  if (!trimmed.startsWith('/')) throw badRequest('remote directory must be an absolute POSIX path');
  if (repos.projects.findByPath(trimmed) !== undefined) {
    throw conflict('project is already added');
  }
  return repos.projects.add({
    id: newId('prj'),
    name: posixBasename(trimmed),
    path: trimmed,
    defaultBranch: 'main',
    createdAt: new Date().toISOString(),
    machineId: machine.id,
  });
}

export function listProjects(repos: Repos): Project[] {
  return repos.projects.list();
}

/**
 * Removes a project row (threads cascade). With `deleteWorktrees` every thread
 * worktree is removed from git and disk first, including the project's worktree
 * directory under the configured root. Folder-backed threads have no worktree of
 * their own, so the project checkout is never a removal target.
 */
export async function removeProject(
  repos: Repos,
  id: string,
  deleteWorktrees: boolean,
): Promise<void> {
  const project = repos.projects.get(id);
  if (project === undefined) throw notFound('project not found');
  if (deleteWorktrees) {
    const root = repos.settings.get().worktreeRoot ?? worktreesRoot();
    for (const thread of repos.threads.listByProject(id)) {
      // A null branch means the thread ran in the checkout; there is nothing to remove.
      if (thread.branch === null || thread.worktreePath === null) continue;
      if (samePath(thread.worktreePath, project.path)) continue;
      await removeWorktree(project.path, thread.worktreePath, { worktreesRoot: root });
    }
    rmSync(join(root, id), { recursive: true, force: true });
  }
  repos.projects.remove(id);
}

/** Re-validates the project path and refreshes its name, default branch and opened time. */
export async function refreshProject(repos: Repos, id: string): Promise<Project> {
  const project = repos.projects.get(id);
  if (project === undefined) throw notFound('project not found');
  const root = await repoRoot(project.path);
  if (root === null) throw badRequest('project path is not a git repository');
  repos.projects.updateMeta(
    id,
    { name: basename(root), defaultBranch: await detectDefaultBranch(root) },
    new Date().toISOString(),
  );
  const refreshed = repos.projects.get(id);
  if (refreshed === undefined) throw notFound('project not found');
  return refreshed;
}
