import type { Project, SubagentType, Thread } from '@tuffcode/contracts';
import type { SubagentChild } from '../../store/app-store';
import type { DeviceEntry } from '../../store/device-registry';
import { isLiveSubagentStatus, SUBAGENT_TYPES, SUBAGENT_TYPE_LABEL } from '../subagents/subagent-model';

/** A project plus the threads that belong to it, newest first. */
export interface ProjectThreadGroup {
  project: Project;
  threads: Thread[];
}

/** Groups threads under their project, keeping the caller's project order. */
export function groupThreadsByProject(
  projects: readonly Project[],
  threads: Iterable<Thread>,
): ProjectThreadGroup[] {
  const groups = new Map<string, ProjectThreadGroup>();
  for (const project of projects) {
    groups.set(project.id, { project, threads: [] });
  }

  for (const thread of threads) {
    groups.get(thread.projectId)?.threads.push(thread);
  }

  const result = [...groups.values()];
  for (const group of result) {
    group.threads.sort(compareThreads);
  }
  return result;
}

function compareThreads(a: Thread, b: Thread): number {
  const byUpdated = b.updatedAt.localeCompare(a.updatedAt);
  if (byUpdated !== 0) return byUpdated;
  return a.id.localeCompare(b.id);
}

/**
 * Filters groups by project name or thread title. A project name match keeps
 * every thread in that project; a title match keeps only the matching threads,
 * plus the root thread a matched child nests under.
 */
export function filterGroups(
  groups: readonly ProjectThreadGroup[],
  query: string,
): ProjectThreadGroup[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') return [...groups];

  const filtered: ProjectThreadGroup[] = [];
  for (const group of groups) {
    if (group.project.name.toLowerCase().includes(needle)) {
      filtered.push(group);
      continue;
    }

    const threads = group.threads.filter((thread) => thread.title.toLowerCase().includes(needle));
    if (threads.length === 0) continue;

    const byId = new Map(group.threads.map((thread) => [thread.id, thread]));
    const kept = new Set(threads.map((thread) => thread.id));
    for (const thread of threads) {
      let current = thread;
      const seen = new Set<string>();
      while (current.parentThreadId !== null) {
        if (seen.has(current.id)) break;
        seen.add(current.id);
        const parent = byId.get(current.parentThreadId);
        if (parent === undefined) break;
        if (!kept.has(parent.id)) {
          kept.add(parent.id);
          threads.push(parent);
        }
        current = parent;
      }
    }
    threads.sort(compareThreads);
    filtered.push({ project: group.project, threads });
  }
  return filtered;
}

/** A device plus its project groups, in registry order. */
export interface DeviceThreadGroup {
  device: DeviceEntry;
  groups: ProjectThreadGroup[];
}

/** Groups every device's threads under its projects; a peer needs no extra shape. */
export function groupThreadsByDevice(devices: readonly DeviceEntry[]): DeviceThreadGroup[] {
  return devices.map((device) => ({
    device,
    groups: groupThreadsByProject(device.projects, Object.values(device.threads)),
  }));
}

/** Root threads a device shows, for its header count. */
export function countRootThreads(groups: readonly ProjectThreadGroup[]): number {
  let count = 0;
  for (const group of groups) {
    for (const thread of group.threads) {
      if (thread.parentThreadId === null) count += 1;
    }
  }
  return count;
}

/**
 * The sidebar's top level: one row per device when there is more than one, then the
 * selected device's projects and chats. A single device emits exactly the project
 * rows `buildSidebarItems` emits, so today's sidebar does not change.
 *
 * Only the selected device expands. The others stay one row with their count, which
 * is what makes switching change the visible chats.
 */
export function buildDeviceSidebarItems(
  deviceGroups: readonly DeviceThreadGroup[],
  activeDeviceId: string | null,
  isCollapsed: (deviceId: string, projectId: string) => boolean,
  subagents: readonly SubagentChild[] = [],
  activeThreadId: string | null = null,
): SidebarItem[] {
  const showDeviceRows = deviceGroups.length > 1;
  const selected = activeDeviceId ?? deviceGroups[0]?.device.id ?? null;
  const items: SidebarItem[] = [];
  for (const entry of deviceGroups) {
    const active = entry.device.id === selected;
    if (showDeviceRows) {
      items.push({
        kind: 'device',
        device: entry.device,
        threadCount: countRootThreads(entry.groups),
        active,
      });
      if (!active) continue;
    }
    if (entry.groups.length === 0) {
      // A device with no chats keeps its row and says so instead of vanishing. A
      // lone device stays empty here so the sidebar renders today's spacer.
      if (showDeviceRows) items.push({ kind: 'device-empty', deviceId: entry.device.id });
      continue;
    }
    items.push(
      ...buildSidebarItems(
        entry.groups,
        (projectId) => isCollapsed(entry.device.id, projectId),
        subagents,
        activeThreadId,
      ),
    );
  }
  return items;
}

/** A device row, a project row, a thread row, a nested child row, or a placeholder. */
export type SidebarItem =
  | { kind: 'device'; device: DeviceEntry; threadCount: number; active: boolean }
  | { kind: 'project'; project: Project; threadCount: number; collapsed: boolean }
  | { kind: 'thread'; thread: Thread }
  | { kind: 'child'; thread: Thread; parentId: string; depth: number }
  | { kind: 'subagent-group'; parentId: string; children: readonly SubagentChild[] }
  | { kind: 'empty'; projectId: string }
  | { kind: 'device-empty'; deviceId: string };

/** Rows stop indenting after three levels; deeper descendants keep the last step. */
export const MAX_CHILD_DEPTH = 3;

/**
 * The sidebar lists root threads only; a child thread renders directly under the
 * thread it belongs to, and a child of a child nests one level deeper, so a
 * project never shows a child at its own level.
 */
export function buildSidebarItems(
  groups: readonly ProjectThreadGroup[],
  isCollapsed: (projectId: string) => boolean,
  subagents: readonly SubagentChild[] = [],
  activeThreadId: string | null = null,
): SidebarItem[] {
  const items: SidebarItem[] = [];
  for (const group of groups) {
    const roots = group.threads.filter((thread) => thread.parentThreadId === null);
    const childrenByParent = new Map<string, Thread[]>();
    for (const thread of group.threads) {
      if (thread.parentThreadId === null) continue;
      const siblings = childrenByParent.get(thread.parentThreadId);
      if (siblings === undefined) childrenByParent.set(thread.parentThreadId, [thread]);
      else siblings.push(thread);
    }

    const collapsed = isCollapsed(group.project.id);
    items.push({
      kind: 'project',
      project: group.project,
      threadCount: roots.length,
      collapsed,
    });
    if (collapsed) continue;

    if (roots.length === 0) {
      items.push({ kind: 'empty', projectId: group.project.id });
      continue;
    }

    for (const thread of roots) {
      items.push({ kind: 'thread', thread });
      appendChildItems(items, childrenByParent, thread.id, 1, subagents, activeThreadId);
    }
  }
  return items;
}

/** Depth-first walk of one thread's descendants, capped at `MAX_CHILD_DEPTH`. */
function appendChildItems(
  items: SidebarItem[],
  childrenByParent: ReadonlyMap<string, readonly Thread[]>,
  parentId: string,
  depth: number,
  subagents: readonly SubagentChild[],
  activeThreadId: string | null,
): void {
  const children = childrenByParent.get(parentId);
  if (children === undefined) return;
  const nested = Math.min(depth, MAX_CHILD_DEPTH);
  const subagentsByChildThreadId = new Map(
    subagents
      .filter((child) => child.childThreadId !== null)
      .map((child) => [child.childThreadId as string, child]),
  );
  const subagentChildren = subagents.filter(
    (child) => child.threadId === parentId && child.childThreadId !== null,
  );
  let subagentGroupAdded = false;
  for (const child of children.toSorted(compareChildren)) {
    const subagent = subagentsByChildThreadId.get(child.id);
    if (subagent !== undefined) {
      if (parentId === activeThreadId) {
        if (!subagentGroupAdded) {
          items.push({
            kind: 'subagent-group',
            parentId,
            children: subagentChildren,
          });
          subagentGroupAdded = true;
        }
      } else if (isLiveSubagentStatus(subagent.status)) {
        items.push({ kind: 'child', thread: child, parentId, depth: nested });
      }
    } else {
      items.push({ kind: 'child', thread: child, parentId, depth: nested });
    }
    appendChildItems(items, childrenByParent, child.id, depth + 1, subagents, activeThreadId);
  }
}

/** Children keep spawn order: oldest first, ties broken by id. */
function compareChildren(a: Thread, b: Thread): number {
  const byCreated = a.createdAt.localeCompare(b.createdAt);
  if (byCreated !== 0) return byCreated;
  return a.id.localeCompare(b.id);
}

export function sidebarItemKey(item: SidebarItem): string {
  switch (item.kind) {
    case 'device':
      return `device:${item.device.id}`;
    case 'project':
      return `project:${item.project.id}`;
    case 'thread':
      return `thread:${item.thread.id}`;
    case 'child':
      return `child:${item.thread.id}`;
    case 'subagent-group':
      return `subagent-group:${item.parentId}`;
    case 'empty':
      return `empty:${item.projectId}`;
    case 'device-empty':
      return `device-empty:${item.deviceId}`;
  }
}

/** Row heights from D38: a 48px thread row, a 44px child, 32px for the rest. */
export const SIDEBAR_ITEM_HEIGHT: Record<SidebarItem['kind'], number> = {
  device: 32,
  project: 32,
  thread: 48,
  child: 44,
  'subagent-group': 32,
  empty: 32,
  'device-empty': 32,
};

/** The 2px gap between sidebar rows, kept out of the measured row height. */
export const SIDEBAR_ROW_GAP = 2;

export function sidebarItemHeight(item: SidebarItem): number {
  return SIDEBAR_ITEM_HEIGHT[item.kind];
}

/** What a nested child thread is: a subagent, a council stage, or a plain child. */
export type ChildThreadKind = 'subagent' | 'council' | 'plan' | 'review' | 'thread';

const SUBAGENT_TITLE = /^Subagent\s+(\S+)/i;
const CHILD_TITLE_PREFIXES: ReadonlyArray<readonly [string, ChildThreadKind]> = [
  ['Council', 'council'],
  ['Review', 'review'],
  ['Plan', 'plan'],
];

function isSubagentType(value: string): value is SubagentType {
  return SUBAGENT_TYPES.some((type) => type === value);
}

/** The subagent type a `Subagent <type> <id>` title names, or null. */
export function childSubagentType(thread: Thread): SubagentType | null {
  const match = SUBAGENT_TITLE.exec(thread.title.trim());
  const candidate = match?.[1]?.toLowerCase();
  if (candidate === undefined || !isSubagentType(candidate)) return null;
  return candidate;
}

export function childThreadKind(thread: Thread): ChildThreadKind {
  if (childSubagentType(thread) !== null) return 'subagent';
  const title = thread.title.trim();
  for (const [prefix, kind] of CHILD_TITLE_PREFIXES) {
    if (title.startsWith(`${prefix}:`)) return kind;
  }
  return 'thread';
}

/** Council work spawns planner, reviewer and worker threads under the goal. */
export function isCouncilChild(thread: Thread): boolean {
  const kind = childThreadKind(thread);
  return kind === 'council' || kind === 'plan' || kind === 'review';
}

/**
 * A short label for a child row: the subagent type alone, "Council X" style for
 * a council stage, and the plain title otherwise.
 */
export function childThreadLabel(thread: Thread): string {
  const type = childSubagentType(thread);
  if (type !== null) return SUBAGENT_TYPE_LABEL[type];

  const title = thread.title.trim();
  for (const [prefix] of CHILD_TITLE_PREFIXES) {
    if (!title.startsWith(`${prefix}:`)) continue;
    const rest = title.slice(prefix.length + 1).trim();
    return rest === '' ? prefix : `${prefix} ${rest}`;
  }
  return title === '' ? 'Untitled thread' : title;
}

/** Virtualize once the grouped thread list would mount more than 100 rows. */
export const VIRTUALIZE_AFTER = 100;

export function needsVirtualization(groups: readonly ProjectThreadGroup[]): boolean {
  let rows = 0;
  for (const group of groups) {
    rows += group.threads.length;
    if (rows > VIRTUALIZE_AFTER) return true;
  }
  return false;
}

/** Only the selected device's chats mount, so its thread count decides. */
export function needsDeviceVirtualization(
  deviceGroups: readonly DeviceThreadGroup[],
  activeDeviceId: string | null,
): boolean {
  const selected = activeDeviceId ?? deviceGroups[0]?.device.id ?? null;
  const entry =
    deviceGroups.find((group) => group.device.id === selected) ?? deviceGroups[0];
  return entry === undefined ? false : needsVirtualization(entry.groups);
}

/** Storage key for the projects whose threads are collapsed in the sidebar. */
export const SIDEBAR_COLLAPSED_KEY = 'tuffcode.sidebar.collapsed-projects';

/** The slice of `Storage` the sidebar needs; tests pass a plain map. */
export type CollapseStore = Pick<Storage, 'getItem' | 'setItem'>;

/** Reads the remembered collapsed project ids; defaults to none collapsed. */
export function readCollapsedProjects(storage: CollapseStore | null): ReadonlySet<string> {
  if (!storage) return new Set();
  try {
    const raw = storage.getItem(SIDEBAR_COLLAPSED_KEY);
    if (raw === null) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((value): value is string => typeof value === 'string'));
  } catch {
    return new Set();
  }
}

/** Remembers collapsed projects for the next launch. */
export function writeCollapsedProjects(
  storage: CollapseStore | null,
  collapsed: ReadonlySet<string>,
): void {
  if (!storage) return;
  try {
    storage.setItem(SIDEBAR_COLLAPSED_KEY, JSON.stringify([...collapsed]));
  } catch {
    // A disabled or full storage just forgets the preference.
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * A compact relative timestamp for a thread row: "now", "5m", "3h", "2d", then
 * the calendar date once it is older than a week. Invalid input renders empty.
 */
export function formatRelativeTime(iso: string, now: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '';

  const elapsed = Math.max(0, now - then);
  if (elapsed < MINUTE) return 'now';
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h`;
  if (elapsed < 7 * DAY) return `${Math.floor(elapsed / DAY)}d`;

  const date = new Date(then);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}
