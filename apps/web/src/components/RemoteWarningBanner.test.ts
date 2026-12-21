import { describe, expect, it } from 'vitest';
import {
  applyRemoteSettingsChange,
  clearRemoteWarningOnOpen,
  dismissRemoteWarning,
  getRemoteWarningState,
  INITIAL_REMOTE_WARNING_STATE,
  publishRemoteWarning,
  reduceRemoteWarning,
  shouldShowRemoteWarning,
  type RemoteWarningState,
} from './RemoteWarningBanner';

function withWarning(code: string, message: string, instance?: string): RemoteWarningState {
  return reduceRemoteWarning(INITIAL_REMOTE_WARNING_STATE, {
    type: 'warning',
    payload: { code, message, ...(instance === undefined ? {} : { instance }) },
  });
}

describe('remote warning reducer', () => {
  it('keeps a bind failure with its address, port and errno', () => {
    const state = withWarning(
      'remote-bind-failed',
      'Remote access could not listen on 0.0.0.0:4310 (EADDRINUSE). The desktop stays on loopback.',
    );
    expect(state.warning?.code).toBe('remote-bind-failed');
    expect(state.warning?.message).toContain('0.0.0.0');
    expect(state.warning?.message).toContain('4310');
    expect(state.warning?.message).toContain('EADDRINUSE');
    expect(state.dismissed).toBe(false);
  });

  it('keeps a reconfigure failure with its address, port and errno', () => {
    const state = withWarning(
      'remote-reconfigure-failed',
      'Remote access could not be reconfigured for 192.168.1.20:4310 (EACCES). Permission denied.',
    );
    expect(state.warning?.code).toBe('remote-reconfigure-failed');
    expect(state.warning?.message).toContain('192.168.1.20');
    expect(state.warning?.message).toContain('4310');
    expect(state.warning?.message).toContain('EACCES');
  });

  it('shows a dismissed warning again when a later failure arrives', () => {
    const first = withWarning(
      'remote-bind-failed',
      'Remote access could not listen on 0.0.0.0:4310 (EADDRINUSE).',
    );
    const dismissed = reduceRemoteWarning(first, { type: 'dismiss' });
    expect(dismissed.dismissed).toBe(true);
    expect(dismissed.warning).toEqual(first.warning);

    const again = reduceRemoteWarning(dismissed, {
      type: 'warning',
      payload: {
        code: 'remote-reconfigure-failed',
        message: 'Remote access could not be reconfigured for 0.0.0.0:4311 (EADDRNOTAVAIL).',
      },
    });
    expect(again.dismissed).toBe(false);
    expect(again.warning?.code).toBe('remote-reconfigure-failed');
    expect(again.warning?.id).not.toBe(first.warning?.id);
  });

  it('keeps the firewall hint as an informational remote warning', () => {
    const state = withWarning(
      'remote-firewall-hint',
      'Remote access is listening on 0.0.0.0:4310, but box.ts.net is not an address of this machine.',
    );
    expect(state.warning?.code).toBe('remote-firewall-hint');
    expect(state.dismissed).toBe(false);
  });

  it('ignores warning codes owned by other features', () => {
    const state = withWarning('commands', 'Skipped a command file with bad frontmatter.');
    expect(state).toBe(INITIAL_REMOTE_WARNING_STATE);
  });
});

describe('replayed warnings and clearing', () => {
  const BIND = 'Remote access could not listen on 0.0.0.0:4310 (EADDRINUSE).';

  it('keeps a dismissed banner dismissed when the same instance replays it', () => {
    const dismissed = reduceRemoteWarning(
      withWarning('remote-bind-failed', BIND, 'instance-1'),
      { type: 'dismiss' },
    );

    const replayed = reduceRemoteWarning(dismissed, {
      type: 'warning',
      payload: {
        code: 'remote-bind-failed',
        message: BIND,
        replayed: true,
        instance: 'instance-1',
      },
    });

    expect(replayed).toBe(dismissed);
    expect(replayed.dismissed).toBe(true);
  });

  it('re-arms a dismissed banner when a replay comes from a different instance', () => {
    const dismissed = reduceRemoteWarning(
      withWarning('remote-bind-failed', BIND, 'instance-1'),
      { type: 'dismiss' },
    );

    const replayed = reduceRemoteWarning(dismissed, {
      type: 'warning',
      payload: {
        code: 'remote-bind-failed',
        message: BIND,
        replayed: true,
        instance: 'instance-2',
      },
    });

    expect(replayed.dismissed).toBe(false);
    expect(replayed.warning?.instance).toBe('instance-2');
  });

  it('keeps the pre-instance rule for a frame without an instance', () => {
    const dismissed = reduceRemoteWarning(
      withWarning('remote-bind-failed', BIND, 'instance-1'),
      { type: 'dismiss' },
    );

    const replayed = reduceRemoteWarning(dismissed, {
      type: 'warning',
      payload: { code: 'remote-bind-failed', message: BIND, replayed: true },
    });

    expect(replayed).toBe(dismissed);
    expect(replayed.dismissed).toBe(true);
  });

  it('re-arms a dismissed banner when a different warning arrives', () => {
    const dismissed = reduceRemoteWarning(withWarning('remote-bind-failed', BIND), {
      type: 'dismiss',
    });

    const again = reduceRemoteWarning(dismissed, {
      type: 'warning',
      payload: {
        code: 'remote-bind-failed',
        message: 'Remote access could not listen on 0.0.0.0:4311 (EADDRNOTAVAIL).',
        replayed: true,
      },
    });

    expect(again.dismissed).toBe(false);
    expect(again.warning?.message).toContain('4311');
  });

  it('re-arms a dismissed banner when the same warning happens live', () => {
    const dismissed = reduceRemoteWarning(withWarning('remote-bind-failed', BIND), {
      type: 'dismiss',
    });

    const live = reduceRemoteWarning(dismissed, {
      type: 'warning',
      payload: { code: 'remote-bind-failed', message: BIND },
    });

    expect(live.dismissed).toBe(false);
    expect(live.warning?.message).toBe(BIND);
    expect(live.warning?.id).not.toBe(dismissed.warning?.id);
  });

  it('shows the banner again when the same failure happens after a clean reconnect', () => {
    // The sequence: publish X, dismiss it, the server restarts and binds cleanly so the
    // reconnect sees an empty ring, then the next restart fails with the same X.
    publishRemoteWarning({ code: 'remote-bind-failed', message: BIND });
    dismissRemoteWarning();
    clearRemoteWarningOnOpen();
    expect(getRemoteWarningState().dismissed).toBe(true);

    publishRemoteWarning({ code: 'remote-bind-failed', message: BIND });

    expect(getRemoteWarningState().warning).not.toBeNull();
    expect(getRemoteWarningState().dismissed).toBe(false);
  });

  it('shows the banner when a new server instance fails with the same warning', () => {
    // Publish, dismiss, a clean restart leaves the store dismissed, then the next
    // process fails to bind with the identical text. The new instance must re-arm it.
    publishRemoteWarning({
      code: 'remote-bind-failed',
      message: BIND,
      instance: 'instance-1',
    });
    dismissRemoteWarning();
    clearRemoteWarningOnOpen();
    expect(getRemoteWarningState().dismissed).toBe(true);

    publishRemoteWarning({
      code: 'remote-bind-failed',
      message: BIND,
      replayed: true,
      instance: 'instance-2',
    });

    expect(getRemoteWarningState().warning).not.toBeNull();
    expect(getRemoteWarningState().dismissed).toBe(false);
  });

  it('clears on a clear action and stays a no-op when already clear', () => {
    const state = withWarning('remote-bind-failed', BIND);
    expect(reduceRemoteWarning(state, { type: 'clear' })).toEqual(INITIAL_REMOTE_WARNING_STATE);
    expect(reduceRemoteWarning(INITIAL_REMOTE_WARNING_STATE, { type: 'clear' })).toBe(
      INITIAL_REMOTE_WARNING_STATE,
    );
  });

  const BASE = {
    enabled: true,
    bindHost: '0.0.0.0',
    port: 4310,
    publicUrl: '',
    allowedOrigins: [],
    allowInsecureLan: false,
    tunnelConsent: false,
    tunnelRoute: '',
  };

  it('does not clear a live bind failure when a non-listener field changes', () => {
    publishRemoteWarning({ code: 'remote-bind-failed', message: BIND });

    applyRemoteSettingsChange(BASE, { ...BASE, publicUrl: 'https://box.ts.net' });
    expect(getRemoteWarningState().warning).not.toBeNull();

    applyRemoteSettingsChange(BASE, { ...BASE, allowedOrigins: ['http://192.168.1.20:4310'] });
    expect(getRemoteWarningState().warning).not.toBeNull();

    applyRemoteSettingsChange(BASE, { ...BASE, allowInsecureLan: true });
    expect(getRemoteWarningState().warning).not.toBeNull();
  });

  it('clears a live bind failure when the listener rebinds', () => {
    publishRemoteWarning({ code: 'remote-bind-failed', message: BIND });
    applyRemoteSettingsChange(BASE, { ...BASE, port: 4311 });
    expect(getRemoteWarningState().warning).toBeNull();

    publishRemoteWarning({ code: 'remote-bind-failed', message: BIND });
    applyRemoteSettingsChange(BASE, { ...BASE, enabled: false });
    expect(getRemoteWarningState().warning).toBeNull();
  });

  it('clears a firewall hint when publicUrl changes, and nothing else', () => {
    publishRemoteWarning({ code: 'remote-firewall-hint', message: 'hint' });

    applyRemoteSettingsChange(BASE, { ...BASE, allowInsecureLan: true });
    expect(getRemoteWarningState().warning?.code).toBe('remote-firewall-hint');

    applyRemoteSettingsChange(BASE, { ...BASE, publicUrl: 'https://box.ts.net' });
    expect(getRemoteWarningState().warning).toBeNull();
  });

  it('clears a non-dismissed warning on socket open and leaves a dismissed one', () => {
    publishRemoteWarning({ code: 'remote-bind-failed', message: BIND });
    clearRemoteWarningOnOpen();
    expect(getRemoteWarningState().warning).toBeNull();

    publishRemoteWarning({ code: 'remote-bind-failed', message: BIND });
    dismissRemoteWarning();
    clearRemoteWarningOnOpen();
    expect(getRemoteWarningState().warning).not.toBeNull();
    expect(getRemoteWarningState().dismissed).toBe(true);
  });

  it('hides the banner on a paired phone but keeps it on the desktop', () => {
    const state = withWarning('remote-firewall-hint', 'Remote access is listening on 0.0.0.0:4310');
    expect(shouldShowRemoteWarning(true, state)).toBe(false);
    expect(shouldShowRemoteWarning(false, state)).toBe(true);
    expect(shouldShowRemoteWarning(false, reduceRemoteWarning(state, { type: 'dismiss' }))).toBe(
      false,
    );
  });
});
