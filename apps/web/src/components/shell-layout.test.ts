import { describe, expect, it } from 'vitest';
import {
  isSettingsPath,
  resolveRootView,
  shellVisibility,
  windowControlsInset,
  windowControlsInsetStyle,
} from './shell-layout';
import type { Project, Thread } from '@tuffcode/contracts';
import type { DeviceEntry } from '../store/device-registry';

function device(id: string, projects: Project[], threads: Thread[]): DeviceEntry {
  return {
    id,
    label: id,
    platform: 'linux',
    connected: true,
    projects,
    threads: Object.fromEntries(threads.map((entry) => [entry.id, entry])),
  };
}

function project(id: string, lastOpenedAt: string | null = null): Project {
  return {
    id,
    name: id,
    path: `C:/repos/${id}`,
    defaultBranch: 'main',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastOpenedAt,
    machineId: null,
  };
}

function thread(id: string, projectId: string, updatedAt: string): Thread {
  return {
    id,
    projectId,
    parentThreadId: null,
    title: id,
    providerId: 'prov_1',
    modelId: 'model-1',
    executionMode: 'work',
    permissionMode: 'ask',
    status: 'idle',
    worktreePath: null,
    branch: null,
    baseBranch: null,
    prUrl: null,
    reasoningEffort: null,
    lastSeq: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt,
  };
}

describe('resolveRootView', () => {
  it('shows the workspace empty state when no project is open', () => {
    expect(resolveRootView({ devices: [], activeDeviceId: null, activeThreadId: null })).toEqual({
      kind: 'empty-workspace',
    });
  });

  it('redirects to the active thread', () => {
    expect(
      resolveRootView({
        devices: [
          device('local', [project('proj_1')], [
            thread('thr_a', 'proj_1', '2026-01-02T00:00:00.000Z'),
            thread('thr_b', 'proj_1', '2026-01-03T00:00:00.000Z'),
          ]),
        ],
        activeDeviceId: 'local',
        activeThreadId: 'thr_a',
      }),
    ).toEqual({ kind: 'redirect', projectId: 'proj_1', threadId: 'thr_a' });
  });

  it('falls back to the most recently updated thread', () => {
    expect(
      resolveRootView({
        devices: [
          device('local', [project('proj_1')], [
            thread('thr_a', 'proj_1', '2026-01-02T00:00:00.000Z'),
            thread('thr_b', 'proj_1', '2026-01-05T00:00:00.000Z'),
          ]),
        ],
        activeDeviceId: 'local',
        activeThreadId: null,
      }),
    ).toEqual({ kind: 'redirect', projectId: 'proj_1', threadId: 'thr_b' });
  });

  it('ignores the active thread when its project is gone', () => {
    expect(
      resolveRootView({
        devices: [
          device('local', [project('proj_1')], [
            thread('stale', 'proj_removed', '2026-01-09T00:00:00.000Z'),
            thread('live', 'proj_1', '2026-01-02T00:00:00.000Z'),
          ]),
        ],
        activeDeviceId: 'local',
        activeThreadId: 'stale',
      }),
    ).toEqual({ kind: 'redirect', projectId: 'proj_1', threadId: 'live' });
  });

  it('asks for a thread when the project has none', () => {
    expect(
      resolveRootView({
        devices: [device('local', [project('proj_1')], [])],
        activeDeviceId: 'local',
        activeThreadId: null,
      }),
    ).toEqual({ kind: 'no-threads' });
  });

  it('resolves the active thread inside the selected device only', () => {
    const local = device('local', [project('proj_local')], [
      thread('thr_local', 'proj_local', '2026-01-09T00:00:00.000Z'),
    ]);
    const peer = device('peer', [project('proj_peer')], [
      thread('thr_peer', 'proj_peer', '2026-01-02T00:00:00.000Z'),
    ]);

    // The local thread is newer, but it is not on the selected device.
    expect(
      resolveRootView({
        devices: [local, peer],
        activeDeviceId: 'peer',
        activeThreadId: 'thr_local',
      }),
    ).toEqual({ kind: 'redirect', projectId: 'proj_peer', threadId: 'thr_peer' });
  });
});

describe('windowControlsInset', () => {
  it('reserves the strip the overlay leaves for native caption buttons', () => {
    expect(windowControlsInset({ x: 0, width: 987, height: 52 }, 1100)).toBe(113);
  });

  it('ignores the zero-sized rect Chromium reports before the overlay is laid out', () => {
    expect(windowControlsInset({ x: 0, width: 0, height: 0 }, 1100)).toBe(0);
    expect(windowControlsInset({ x: 0, width: 0, height: 52 }, 1100)).toBe(0);
    expect(windowControlsInset({ x: 0, width: 987, height: 0 }, 1100)).toBe(0);
    expect(windowControlsInsetStyle({ x: 0, width: 0, height: 0 }, 1100)).toBeNull();
  });

  it('reserves nothing without an overlay or when the area fills the window', () => {
    expect(windowControlsInset(undefined, 1100)).toBe(0);
    expect(windowControlsInset(null, 1100)).toBe(0);
    expect(windowControlsInset({ x: 0, width: 1100, height: 52 }, 1100)).toBe(0);
  });

  it('accounts for a left inset in the titlebar area', () => {
    expect(windowControlsInset({ x: 80, width: 900, height: 52 }, 1100)).toBe(120);
  });

  it('clamps bad geometry to half the viewport and at most 480px', () => {
    expect(windowControlsInset({ x: 0, width: 1, height: 52 }, 1100)).toBe(480);
    expect(windowControlsInset({ x: 0, width: 1, height: 52 }, 600)).toBe(300);
  });

  it('rounds fractional geometry and ignores an over-wide area', () => {
    expect(windowControlsInset({ x: 0, width: 987.4, height: 52 }, 1100)).toBe(113);
    expect(windowControlsInset({ x: 0, width: 1200, height: 52 }, 1100)).toBe(0);
  });

  it('formats the CSS value and clears it for a zero inset', () => {
    expect(windowControlsInsetStyle({ x: 0, width: 987, height: 52 }, 1100)).toBe('113px');
    expect(windowControlsInsetStyle(null, 1100)).toBeNull();
  });
});

describe('settings route visibility', () => {
  it('hides the sidebar and inspector under /settings', () => {
    expect(shellVisibility('/settings')).toEqual({
      sidebar: false,
      inspector: false,
      backToWorkspace: true,
    });
    expect(shellVisibility('/settings/providers')).toEqual({
      sidebar: false,
      inspector: false,
      backToWorkspace: true,
    });
  });

  it('keeps both panels on workspace routes', () => {
    expect(shellVisibility('/')).toEqual({
      sidebar: true,
      inspector: true,
      backToWorkspace: false,
    });
    expect(shellVisibility('/project/proj_1/thread/thr_a')).toEqual({
      sidebar: true,
      inspector: true,
      backToWorkspace: false,
    });
  });

  it('does not treat lookalike paths as settings', () => {
    expect(isSettingsPath('/settingsfoo')).toBe(false);
    expect(shellVisibility('/settingsfoo').sidebar).toBe(true);
  });
});
