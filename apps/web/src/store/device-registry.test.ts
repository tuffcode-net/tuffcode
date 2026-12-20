import type { Project, Thread } from '@tuffcode/contracts';
import { describe, expect, it } from 'vitest';
import type { BootstrapInfo } from '../types';
import {
  LOCAL_DEVICE_FALLBACK_ID,
  deviceForThread,
  emptyLocalDevice,
  localDevice,
  localDeviceId,
  mostRecentlyUpdatedThread,
  resolveActiveDevice,
  selectActiveThread,
  selectProjects,
  selectThread,
  selectThreads,
  withLocalDevice,
  type DeviceEntry,
  type DeviceState,
} from './device-registry';

const bootstrap: BootstrapInfo = {
  port: 4310,
  version: '0.0.0',
  platform: 'linux',
  deviceId: 'dev-local',
};

const alpha: Project = {
  id: 'p1',
  name: 'Alpha',
  path: '/work/alpha',
  defaultBranch: 'main',
  createdAt: '2026-01-01T00:00:00.000Z',
  lastOpenedAt: null,
  machineId: null,
};

const beta: Project = {
  ...alpha,
  id: 'p9',
  name: 'Beta',
  path: '/work/beta',
};

function thread(id: string, projectId: string, updatedAt = '2026-01-01T00:00:00.000Z'): Thread {
  return {
    id,
    projectId,
    parentThreadId: null,
    title: id,
    providerId: 'provider-1',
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

function device(input: {
  id: string;
  label?: string;
  connected?: boolean;
  projects?: Project[];
  threads?: Thread[];
}): DeviceEntry {
  return {
    id: input.id,
    label: input.label ?? input.id,
    platform: 'linux',
    connected: input.connected ?? true,
    projects: input.projects ?? [],
    threads: Object.fromEntries((input.threads ?? []).map((entry) => [entry.id, entry])),
  };
}

function state(overrides: Partial<DeviceState> = {}): DeviceState {
  return { bootstrap: null, devices: [], activeDeviceId: null, ...overrides };
}

describe('device registry seeding', () => {
  it('seeds the local device from the bootstrap id and platform', () => {
    const seeded = withLocalDevice(state({ bootstrap }), (entry) => ({
      ...entry,
      projects: [alpha],
    }));

    expect(seeded.devices).toEqual([
      {
        id: 'dev-local',
        label: 'This device',
        platform: 'linux',
        connected: true,
        projects: [alpha],
        threads: {},
      },
    ]);
    expect(seeded.activeDeviceId).toBe('dev-local');
  });

  it('falls back to a stable id when the preload has none', () => {
    expect(localDeviceId(state())).toBe(LOCAL_DEVICE_FALLBACK_ID);
    expect(localDevice(state()).id).toBe(LOCAL_DEVICE_FALLBACK_ID);
    expect(emptyLocalDevice(LOCAL_DEVICE_FALLBACK_ID, null).platform).toBe('unknown');
  });

  it('patches the existing local entry without moving it', () => {
    const peer = device({ id: 'peer' });
    const before = state({ bootstrap, devices: [peer], activeDeviceId: 'peer' });
    const after = withLocalDevice(before, (entry) => ({ ...entry, projects: [alpha] }));

    expect(after.devices.map((entry) => entry.id)).toEqual(['dev-local', 'peer']);
    expect(after.devices[0]?.projects).toEqual([alpha]);
    expect(after.activeDeviceId).toBe('peer');
  });

  it('accepts a peer entry with the same shape as the local one', () => {
    const devices = [
      device({ id: 'dev-local', projects: [alpha], threads: [thread('t1', 'p1')] }),
      device({
        id: 'peer',
        label: 'Studio',
        connected: false,
        projects: [beta],
        threads: [thread('t9', 'p9')],
      }),
    ];
    const current = state({ bootstrap, devices, activeDeviceId: 'peer' });

    expect(resolveActiveDevice(devices, 'peer')?.id).toBe('peer');
    expect(selectProjects(current)).toEqual([beta]);
    expect(selectThreads(current)).toEqual({ t9: thread('t9', 'p9') });
    expect(selectActiveThread({ ...current, activeThreadId: 't9' })?.id).toBe('t9');
  });
});

describe('device registry resolution', () => {
  const devices = [
    device({ id: 'dev-local', projects: [alpha], threads: [thread('t1', 'p1', '2026-01-02T00:00:00.000Z')] }),
    device({
      id: 'peer',
      projects: [beta],
      threads: [thread('t9', 'p9', '2026-01-09T00:00:00.000Z')],
    }),
  ];

  it('falls back to the first device when the selected id is stale', () => {
    expect(resolveActiveDevice(devices, 'gone')?.id).toBe('dev-local');
    expect(resolveActiveDevice(devices, null)?.id).toBe('dev-local');
    expect(resolveActiveDevice([], 'gone')).toBeUndefined();
  });

  it('qualifies the active thread inside the selected device', () => {
    const current = state({ devices, activeDeviceId: 'dev-local' });

    expect(selectActiveThread({ ...current, activeThreadId: 't1' })?.id).toBe('t1');
    expect(selectActiveThread({ ...current, activeThreadId: 't9' })).toBeUndefined();
    expect(selectActiveThread({ ...current, activeThreadId: null })).toBeUndefined();
  });

  it('finds a thread owned by another device so a route can switch', () => {
    const current = state({ devices, activeDeviceId: 'dev-local' });

    expect(selectThread(current, 't1')?.id).toBe('t1');
    expect(selectThread(current, 't9')?.id).toBe('t9');
    expect(selectThread(current, 'missing')).toBeUndefined();
    expect(deviceForThread(devices, 't9')?.id).toBe('peer');
  });

  it('returns stable empty collections before bootstrap lands', () => {
    const empty = state();

    expect(selectProjects(empty)).toEqual([]);
    expect(selectThreads(empty)).toEqual({});
    expect(selectProjects(empty)).toBe(selectProjects(empty));
  });

  it('picks the newest thread for a device fallback', () => {
    expect(
      mostRecentlyUpdatedThread({
        old: thread('old', 'p1', '2026-01-01T00:00:00.000Z'),
        recent: thread('recent', 'p1', '2026-02-01T00:00:00.000Z'),
      })?.id,
    ).toBe('recent');
    expect(mostRecentlyUpdatedThread({})).toBeUndefined();
  });
});
