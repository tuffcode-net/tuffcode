import type { Thread } from '@tuffcode/contracts';
import type { Repos } from './db/repos/index.js';
import { conflict, notFound } from './errors.js';

/**
 * The refusal guard for every surface that needs a local checkout. A thread whose
 * project lives on a remote SSH machine cannot serve git, the file explorer, a
 * terminal, a subagent or the browser: the desktop has no checkout to touch. The
 * refusal names the machine and points at the bash tool the agent can run instead.
 */

export function remoteThreadRefusal(label: string): string {
  return (
    `this thread runs on the remote machine ${label}; ` +
    'this surface works on a local checkout only. The agent can run git itself through its bash tool.'
  );
}

/**
 * The project of one thread, or undefined when the thread's project is gone. A remote
 * project carries a machine id; every local project keeps null.
 */
export function threadProject(repos: Repos, thread: Thread) {
  return repos.projects.get(thread.projectId);
}

/**
 * Throws with the remote refusal when the thread's project lives on an SSH machine.
 * Returns the project otherwise, so the caller keeps its lookup.
 */
export function requireLocalThread(repos: Repos, thread: Thread) {
  const project = threadProject(repos, thread);
  if (project !== undefined && project.machineId !== null) {
    throw conflict(remoteThreadRefusal(project.name));
  }
  return project;
}

/**
 * The machine a thread's project runs on, or null for a local thread. Used by the
 * runner and the prompt to fill `ctx.remote` and the environment section.
 */
export function remoteMachineOf(repos: Repos, threadId: string) {
  const thread = repos.threads.get(threadId);
  if (thread === undefined) throw notFound('thread not found');
  const project = threadProject(repos, thread);
  if (project === undefined || project.machineId === null) return null;
  return {
    thread: thread,
    project: project,
    machine: repos.sshMachines.get(project.machineId),
  };
}
