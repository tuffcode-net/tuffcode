import type { AdapterEvent, Message, Project, Thread, ThreadEventRow } from '@tuffcode/contracts';
import { describe, expect, it } from 'vitest';
import { selectActiveThread, selectThreads, type DeviceEntry } from './device-registry';
import {
  MAX_EVENTS_PER_SUBAGENT,
  MAX_EVENTS_PER_THREAD,
  coalesceStreamDelta,
  createAppStore,
  isTrimSummaryRow,
  mergeSubagentView,
  trimThreadEvents,
  trimSummaryText,
  type SubagentChild,
} from './app-store';

function message(id: string, threadId = 'thread-1'): Message {
  return {
    id,
    threadId,
    turnId: null,
    role: 'user',
    content: id,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function textEvent(seq: number, threadId = 'thread-1'): ThreadEventRow {
  return {
    id: seq + 1,
    threadId,
    seq,
    type: 'text.delta',
    payload: { type: 'text.delta', turnId: 'turn-1', text: `chunk ${seq}` },
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function seqs(store: ReturnType<typeof createAppStore>, threadId = 'thread-1'): number[] {
  return (store.getState().events[threadId] ?? []).map((event) => event.seq);
}

const AT = (second: number): string => `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`;

function eventRow(seq: number, payload: AdapterEvent, createdAt = AT(0)): ThreadEventRow {
  return { id: seq + 1, threadId: 'thread-1', seq, type: payload.type, payload, createdAt };
}

function delta(seq: number, text: string, turnId = 'turn-1', createdAt = AT(0)): ThreadEventRow {
  return eventRow(seq, { type: 'text.delta', turnId, text }, createdAt);
}

function toolStarted(seq: number, toolCallId: string, turnId = 'turn-1'): ThreadEventRow {
  return eventRow(seq, { type: 'tool.started', turnId, toolCallId, name: 'bash', input: {} });
}

function toolFinished(seq: number, toolCallId: string, turnId = 'turn-1'): ThreadEventRow {
  return eventRow(seq, {
    type: 'tool.finished',
    turnId,
    toolCallId,
    output: 'ok',
    isError: false,
  });
}

describe('app store appendEvent', () => {
  it('keeps events ordered and ignores seq values at or below the last event', () => {
    const store = createAppStore();

    store.getState().appendEvent('thread-1', textEvent(1));
    store.getState().appendEvent('thread-1', textEvent(3));
    store.getState().appendEvent('thread-1', textEvent(2));
    store.getState().appendEvent('thread-1', textEvent(3));

    expect(seqs(store)).toEqual([1, 3]);
  });

  it('dedupes by seq within a thread and keeps threads separate', () => {
    const store = createAppStore();

    store.getState().appendEvent('thread-1', textEvent(1));
    store.getState().appendEvent('thread-1', textEvent(1));
    store.getState().appendEvent('thread-2', textEvent(1, 'thread-2'));

    expect(seqs(store, 'thread-1')).toEqual([1]);
    expect(seqs(store, 'thread-2')).toEqual([1]);
  });

  it('coalesces contiguous deltas into one row with the first timestamp and newest seq', () => {
    const store = createAppStore();

    store.getState().appendEvent('thread-1', delta(1, 'Hel', 'turn-1', AT(1)));
    store.getState().appendEvent('thread-1', delta(2, 'lo', 'turn-1', AT(2)));
    store.getState().appendEvent('thread-1', delta(3, ' there', 'turn-1', AT(3)));

    const rows = store.getState().events['thread-1'] ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.seq).toBe(3);
    expect(rows[0]?.createdAt).toBe(AT(1));
    expect(rows[0]?.payload).toEqual({ type: 'text.delta', turnId: 'turn-1', text: 'Hello there' });
  });

  it('keeps deltas separate across a tool event and across turns', () => {
    const store = createAppStore();

    store.getState().appendEvent('thread-1', delta(1, 'a'));
    store.getState().appendEvent(
      'thread-1',
      eventRow(2, {
        type: 'tool.started',
        turnId: 'turn-1',
        toolCallId: 'call_1',
        name: 'bash',
        input: {},
      }),
    );
    store.getState().appendEvent('thread-1', delta(3, 'b'));
    store.getState().appendEvent('thread-1', delta(4, 'c'));

    const rows = store.getState().events['thread-1'] ?? [];
    expect(rows.map((entry) => entry.type)).toEqual(['text.delta', 'tool.started', 'text.delta']);
    expect(rows.map((entry) => entry.seq)).toEqual([1, 2, 4]);

    const turnStore = createAppStore();
    turnStore.getState().appendEvent('thread-1', delta(1, 'x', 'turn-1'));
    turnStore.getState().appendEvent('thread-1', delta(2, 'y', 'turn-2'));
    expect(turnStore.getState().events['thread-1']).toHaveLength(2);
  });

  it('bounds a thread with 20,000 tool calls at the cap and summarises the dropped range', () => {
    const store = createAppStore();
    const calls = 20_000;
    const rows: ThreadEventRow[] = [];
    let seq = 0;
    for (let call = 0; call < calls; call += 1) {
      const toolCallId = `call_${call}`;
      rows.push(toolStarted(++seq, toolCallId));
      rows.push(toolFinished(++seq, toolCallId));
    }
    // Seed the replay the way a thread open does, then append a live row: that is
    // the path the cap runs on.
    store.getState().setEvents('thread-1', rows);
    store.getState().appendEvent('thread-1', delta(++seq, 'tail'));

    const trimmed = store.getState().events['thread-1'] ?? [];
    expect(trimmed).toHaveLength(MAX_EVENTS_PER_THREAD);
    const summary = trimmed[0];
    expect(isTrimSummaryRow(summary)).toBe(true);
    if (summary?.payload.type !== 'notice') throw new Error('expected the trim summary notice');
    expect(summary.payload.trimmed).toBeDefined();
    expect(summary.payload.trimmed?.events).toBe(rows.length + 2 - trimmed.length);
    // Whole calls only: every dropped row belongs to a call that lost both halves.
    expect(summary.payload.trimmed?.events).toBe((summary.payload.trimmed?.toolCalls ?? 0) * 2);
    expect(summary.payload.message).toBe(trimSummaryText(summary.payload.trimmed!));

    const kept = new Map<string, { started: boolean; finished: boolean }>();
    for (const row of trimmed.slice(1)) {
      const payload = row.payload;
      if (payload.type !== 'tool.started' && payload.type !== 'tool.finished') continue;
      const call = kept.get(payload.toolCallId) ?? { started: false, finished: false };
      if (payload.type === 'tool.started') call.started = true;
      else call.finished = true;
      kept.set(payload.toolCallId, call);
    }
    expect(kept.size).toBeGreaterThan(0);
    for (const call of kept.values()) expect(call).toEqual({ started: true, finished: true });

    // A later trim extends the same summary row instead of adding another.
    const before = summary.payload.trimmed!;
    store.getState().appendEvent('thread-1', delta(++seq, 'next'));
    store.getState().appendEvent('thread-1', toolStarted(++seq, 'call_tail'));
    store.getState().appendEvent('thread-1', toolFinished(++seq, 'call_tail'));
    const again = store.getState().events['thread-1'] ?? [];
    expect(again.length).toBeLessThanOrEqual(MAX_EVENTS_PER_THREAD);
    expect(again.filter(isTrimSummaryRow)).toHaveLength(1);
    if (again[0]?.payload.type !== 'notice') throw new Error('expected the trim summary notice');
    expect(again[0].payload.trimmed?.events).toBeGreaterThan(before.events);
    expect(again[0].payload.trimmed?.toolCalls).toBeGreaterThan(before.toolCalls);
  });

  it('drops the oldest deltas first and reports the range it dropped', () => {
    const events = [
      delta(1, 'old'),
      toolStarted(2, 'call_1'),
      delta(3, 'mid'),
      eventRow(4, { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }),
    ];
    const trimmed = trimThreadEvents(events, 3);
    expect(trimmed).toHaveLength(3);
    expect(isTrimSummaryRow(trimmed[0])).toBe(true);
    expect(trimmed.slice(1).map((entry) => entry.seq)).toEqual([2, 4]);

    // Turn boundaries are no longer exempt: with nothing else to drop, the oldest
    // turn goes as a pair.
    const turns = [
      eventRow(1, { type: 'turn.started', turnId: 'turn-1' }),
      eventRow(2, { type: 'turn.finished', turnId: 'turn-1', reason: 'complete' }),
      eventRow(3, { type: 'turn.started', turnId: 'turn-2' }),
    ];
    const bounded = trimThreadEvents(turns, 2);
    expect(bounded).toHaveLength(2);
    expect(isTrimSummaryRow(bounded[0])).toBe(true);
    expect(bounded[1]?.seq).toBe(3);
  });

  it('leaves a thread under the cap untouched', () => {
    const events = [delta(1, 'a'), toolStarted(2, 'call_1'), toolFinished(3, 'call_1')];
    expect(trimThreadEvents(events)).toBe(events);
    expect(trimThreadEvents(events, 3)).toBe(events);
  });

  it('reports no merge for a delta that does not extend the previous row', () => {
    const previous = delta(1, 'a');
    expect(coalesceStreamDelta(previous, delta(3, 'b'))).toBeNull();
    expect(coalesceStreamDelta(previous, eventRow(2, { type: 'usage', turnId: 'turn-1' }))).toBeNull();
    expect(coalesceStreamDelta(undefined, delta(1, 'a'))).toBeNull();
  });
});

describe('app store messages', () => {
  it('stores persisted rows per thread and replaces them on reload', () => {
    const store = createAppStore();

    store.getState().setMessages('thread-1', [message('msg_turn-1_user')]);
    store.getState().setMessages('thread-2', [message('msg_turn-2_user', 'thread-2')]);

    expect(store.getState().messages['thread-1']?.map((row) => row.id)).toEqual([
      'msg_turn-1_user',
    ]);
    expect(store.getState().messages['thread-2']?.map((row) => row.id)).toEqual([
      'msg_turn-2_user',
    ]);

    store.getState().setMessages('thread-1', [message('msg_turn-3_user')]);
    expect(store.getState().messages['thread-1']?.map((row) => row.id)).toEqual([
      'msg_turn-3_user',
    ]);
  });

  it('drops messages with the thread', () => {
    const store = createAppStore();

    store.getState().upsertThread({
      id: 'thread-1',
      projectId: 'project-1',
      parentThreadId: null,
      title: 'Thread',
      providerId: 'provider-1',
      modelId: 'model-1',
      executionMode: 'work',
      permissionMode: 'ask',
      status: 'idle',
      worktreePath: 'C:/worktree',
      branch: 'tuffcode/thread-1',
      baseBranch: 'main',
      prUrl: null,
      reasoningEffort: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      lastSeq: 0,
    });
    store.getState().setMessages('thread-1', [message('msg_turn-1_user')]);

    store.getState().removeThread('thread-1');

    expect(store.getState().messages['thread-1']).toBeUndefined();
  });
});

function childEvent(seq: number, text = `chunk ${seq}`): AdapterEvent {
  return { type: 'text.delta', turnId: 'turn-child', text };
}

function startChild(
  store: ReturnType<typeof createAppStore>,
  childId = 'child-1',
  threadId = 'thread-1',
): void {
  store.getState().subagentStarted({ childId, threadId, type: 'explorer', model: 'mock-model' });
}

describe('app store subagents', () => {
  it('keys children by id and appends their events with a per-child cursor', () => {
    const store = createAppStore();
    startChild(store, 'child-1');
    startChild(store, 'child-2');

    store
      .getState()
      .subagentEvent({ childId: 'child-1', threadId: 'thread-1', event: childEvent(0) });
    store
      .getState()
      .subagentEvent({ childId: 'child-2', threadId: 'thread-1', event: childEvent(0) });
    store
      .getState()
      .subagentEvent({ childId: 'child-1', threadId: 'thread-1', event: childEvent(1) });

    const first = store.getState().subagents['child-1'];
    const second = store.getState().subagents['child-2'];
    expect(first?.events.map((row) => row.seq)).toEqual([0, 1]);
    expect(second?.events.map((row) => row.seq)).toEqual([0]);
    expect(first?.nextSeq).toBe(2);
    expect(first?.type).toBe('explorer');
    expect(first?.model).toBe('mock-model');
    expect(first?.status).toBe('running');
  });

  it('caps each child at 2000 events and keeps the newest', () => {
    const store = createAppStore();
    startChild(store);

    for (let seq = 0; seq <= MAX_EVENTS_PER_SUBAGENT; seq += 1) {
      store
        .getState()
        .subagentEvent({ childId: 'child-1', threadId: 'thread-1', event: childEvent(seq) });
    }

    const events = store.getState().subagents['child-1']?.events ?? [];
    expect(events).toHaveLength(MAX_EVENTS_PER_SUBAGENT);
    expect(events[0]?.seq).toBe(1);
    expect(events.at(-1)?.seq).toBe(MAX_EVENTS_PER_SUBAGENT);
  });

  it('settles once: finished sets status, summary and time, and a late start cannot revive it', () => {
    const store = createAppStore();
    startChild(store);

    store.getState().subagentFinished({
      childId: 'child-1',
      threadId: 'thread-1',
      status: 'done',
      summary: 'mapped the project',
    });
    const settled = store.getState().subagents['child-1'];
    expect(settled?.status).toBe('done');
    expect(settled?.summary).toBe('mapped the project');
    expect(settled?.finishedAt).not.toBeNull();

    store.getState().subagentStarted({
      childId: 'child-1',
      threadId: 'thread-1',
      type: 'explorer',
      model: 'mock-model',
    });
    expect(store.getState().subagents['child-1']?.status).toBe('done');
  });

  it('creates a child when a finished frame arrives before its started frame', () => {
    const store = createAppStore();

    store.getState().subagentFinished({
      childId: 'child-1',
      threadId: 'thread-1',
      status: 'failed',
    });

    const child = store.getState().subagents['child-1'];
    expect(child?.status).toBe('failed');
    expect(child?.threadId).toBe('thread-1');
  });

  it('merges list rows into live children without reverting a settled status', () => {
    const store = createAppStore();
    startChild(store);
    store.getState().subagentFinished({ childId: 'child-1', threadId: 'thread-1', status: 'done' });
    expect(store.getState().subagents['child-1']?.childThreadId).toBeNull();

    store.getState().mergeSubagentViews('thread-1', [
      {
        childId: 'child-1',
        threadId: 'thread-1',
        childThreadId: 'child-thread-1',
        type: 'explorer',
        model: 'mock-model',
        providerId: 'provider-1',
        status: 'running',
        task: 'map the project',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:05.000Z',
      },
    ]);

    const child = store.getState().subagents['child-1'];
    expect(child?.status).toBe('done');
    expect(child?.task).toBe('map the project');
    expect(child?.childThreadId).toBe('child-thread-1');
  });

  it('drops list rows from another thread', () => {
    const store = createAppStore();

    store.getState().mergeSubagentViews('thread-1', [
      {
        childId: 'child-9',
        threadId: 'thread-2',
        childThreadId: 'child-thread-9',
        type: 'worker',
        model: 'mock-model',
        providerId: 'provider-1',
        status: 'queued',
        task: 'other',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    expect(store.getState().subagents['child-9']).toBeUndefined();
  });

  it('opens, selects and closes the pane while remembering the selected tab', () => {
    const store = createAppStore();
    startChild(store, 'child-1');
    startChild(store, 'child-2');

    store.getState().openSubagent('child-1');
    expect(store.getState().subagentPane).toEqual({ open: true, activeChildId: 'child-1' });

    store.getState().selectSubagent('child-2');
    expect(store.getState().subagentPane).toEqual({ open: true, activeChildId: 'child-2' });

    store.getState().closeSubagentPane();
    expect(store.getState().subagentPane).toEqual({ open: false, activeChildId: 'child-2' });

    store.getState().openSubagent('missing');
    expect(store.getState().subagentPane).toEqual({ open: false, activeChildId: 'child-2' });
  });

  it('prunes children and the pane selection with their thread', () => {
    const store = createAppStore();
    startChild(store, 'child-1');
    store.getState().openSubagent('child-1');

    store.getState().removeThread('thread-1');

    expect(store.getState().subagents['child-1']).toBeUndefined();
    expect(store.getState().subagentPane).toEqual({ open: false, activeChildId: null });
  });

  it('seeds questions from a reload without clobbering one that arrived by event', () => {
    const store = createAppStore();
    store.getState().subagentQuestion({
      childId: 'child-1',
      threadId: 'thread-1',
      questionId: 'sq_live',
      text: 'Which file should I change?',
    });
    const live = store.getState().questions['sq_live'];

    store.getState().mergeSubagentQuestions([
      {
        questionId: 'sq_live',
        childId: 'child-1',
        threadId: 'thread-1',
        text: 'stale copy from the server',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      {
        questionId: 'sq_seeded',
        childId: 'child-2',
        threadId: 'thread-1',
        text: 'Seeded after reload',
        createdAt: '2026-01-01T00:00:01.000Z',
      },
    ]);

    expect(store.getState().questions['sq_live']).toBe(live);
    expect(store.getState().questions['sq_live']?.text).toBe('Which file should I change?');
    expect(store.getState().questions['sq_seeded']?.childId).toBe('child-2');
    expect(store.getState().questions['sq_seeded']?.text).toBe('Seeded after reload');
  });
});

describe('mergeSubagentView', () => {
  const view = {
    childId: 'child-1',
    threadId: 'thread-1',
    childThreadId: 'child-thread-1',
    type: 'reviewer' as const,
    model: 'other-model',
    providerId: 'provider-1',
    status: 'done' as const,
    task: 'review the diff',
    summary: 'one blocker',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:09.000Z',
  };

  it('creates a settled child from a list row alone', () => {
    const child: SubagentChild = mergeSubagentView(undefined, view);
    expect(child.status).toBe('done');
    expect(child.summary).toBe('one blocker');
    expect(child.childThreadId).toBe('child-thread-1');
    expect(child.finishedAt).toBe('2026-01-01T00:00:09.000Z');
    expect(child.events).toEqual([]);
  });

  it('keeps a known child thread when a stale row has not seen one yet', () => {
    const live = mergeSubagentView(undefined, view);
    const stale = mergeSubagentView(live, { ...view, childThreadId: null });
    expect(stale.childThreadId).toBe('child-thread-1');
  });
});

describe('diagnostics', () => {
  it('stores per-file counts for one thread and replaces them on update', () => {
    const store = createAppStore();
    store.getState().setDiagnostics('thread-1', [
      { path: 'src/a.ts', errors: 2, warnings: 1, sources: ['typescript'] },
    ]);
    expect(store.getState().diagnostics['thread-1']).toEqual([
      { path: 'src/a.ts', errors: 2, warnings: 1, sources: ['typescript'] },
    ]);
    expect(store.getState().diagnostics['thread-2']).toBeUndefined();

    store.getState().setDiagnostics('thread-1', []);
    expect(store.getState().diagnostics['thread-1']).toEqual([]);
  });
});

/** A thread fixture for the device tests, shared by both registry and store cases. */
function deviceThread(id: string, projectId: string, updatedAt: string): Thread {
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

describe('device switching', () => {
  const bootstrap = {
    port: 4310,
    version: '0.0.0',
    platform: 'linux',
    deviceId: 'dev-local',
  };

  const localProject: Project = {
    id: 'p-local',
    name: 'Local',
    path: '/work/local',
    defaultBranch: 'main',
    createdAt: '2026-01-01T00:00:00.000Z',
    lastOpenedAt: null,
    machineId: null,
  };

  const peerProject: Project = {
    ...localProject,
    id: 'p-peer',
    name: 'Peer',
    path: '/work/peer',
  };

  const localThread = deviceThread('t-local', 'p-local', '2026-01-02T00:00:00.000Z');
  const peerThread = deviceThread('t-peer', 'p-peer', '2026-01-09T00:00:00.000Z');

  function seeded(): ReturnType<typeof createAppStore> {
    const store = createAppStore();
    store.getState().setBootstrap(bootstrap);
    store.getState().upsertProject(localProject);
    store.getState().upsertThread(localThread);
    const peer: DeviceEntry = {
      id: 'peer',
      label: 'Studio',
      platform: 'win32',
      connected: false,
      projects: [peerProject],
      threads: { 't-peer': peerThread },
    };
    store.setState((state) => ({ devices: [...state.devices, peer] }));
    return store;
  }

  it('seeds one local device from bootstrap', () => {
    const store = createAppStore();
    store.getState().setBootstrap(bootstrap);

    expect(store.getState().devices).toEqual([
      {
        id: 'dev-local',
        label: 'This device',
        platform: 'linux',
        connected: true,
        projects: [],
        threads: {},
      },
    ]);
    expect(store.getState().activeDeviceId).toBe('dev-local');
  });

  it('shows the selected device chats and resolves its active thread', () => {
    const store = seeded();

    store.getState().setActiveDevice('peer');

    expect(store.getState().activeDeviceId).toBe('peer');
    expect(store.getState().activeThreadId).toBe('t-peer');
    expect(selectThreads(store.getState())).toEqual({ 't-peer': peerThread });
    expect(selectActiveThread(store.getState())?.id).toBe('t-peer');

    store.getState().setActiveDevice('dev-local');

    expect(store.getState().activeThreadId).toBe('t-local');
    expect(selectActiveThread(store.getState())?.id).toBe('t-local');
  });

  it('qualifies setActiveThread by the device that owns the thread', () => {
    const store = seeded();

    store.getState().setActiveThread('t-peer');

    expect(store.getState().activeDeviceId).toBe('peer');
    expect(selectActiveThread(store.getState())?.id).toBe('t-peer');
  });

  it('keeps local mutations on the local device while a peer is selected', () => {
    const store = seeded();
    store.getState().setActiveDevice('peer');
    const created = deviceThread('t-new', 'p-local', '2026-01-10T00:00:00.000Z');

    store.getState().upsertThread(created);

    const devices = store.getState().devices;
    expect(devices.find((entry) => entry.id === 'dev-local')?.threads['t-new']).toEqual(created);
    expect(devices.find((entry) => entry.id === 'peer')?.threads['t-new']).toBeUndefined();
  });

  it('advances the local thread cursor in the registry', () => {
    const store = seeded();

    store.getState().appendEvent('t-local', textEvent(1));

    const entry = store.getState().devices.find((device) => device.id === 'dev-local');
    expect(entry?.threads['t-local']?.lastSeq).toBe(1);
  });
});
