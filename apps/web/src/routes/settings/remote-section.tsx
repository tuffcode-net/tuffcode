import type {
  BindCandidate,
  BindInterfaceClass,
  PairCreateResult,
  RemoteSessionView,
  RemoteSettings,
  RemoteTunnelStatus,
} from '@tuffcode/contracts';
import { Button, Input } from '@tuffcode/ui';
import { useEffect, useState } from 'react';
import { SettingsRow } from '../../components/settings/settings-row';
import { SaveBar } from '../../components/settings/save-bar';
import { SettingsSectionHeader } from '../../components/settings/settings-section-header';
import { useSettingsDraft } from '../../components/settings/use-settings-draft';
import { useRpc } from '../../rpc/rpc-context';
import { useAppStore } from '../../store/app-store';
import { PairingCard } from './pairing-card';
import {
  livePairing,
  oneClickPairingSettings,
  pairingBudgetAfterCreate,
  pairingCreateWaitMs,
  pairingErrorMessage,
  pairingListenLine,
  RemoteRequestError,
  type PairingBudget,
} from './pairing-view';

const KEYS = ['remote'] as const;

const CLASS_LABEL: Readonly<Record<BindInterfaceClass, string>> = {
  lan: 'LAN',
  loopback: 'Loopback',
  tailscale: 'Tailscale',
  virtual: 'Virtual',
};

/**
 * The base the server would put in a pairing link, mirrored so the section can show it
 * before a code is created. The server's `resolvePairingBase` stays authoritative: the
 * configured public address wins, then a concrete bind address.
 */
function pairingBase(remote: RemoteSettings): string | undefined {
  const publicUrl = remote.publicUrl.trim().replace(/\/+$/, '');
  if (publicUrl.length > 0) return publicUrl;
  const bind = remote.bindHost.trim();
  const loopback =
    bind === 'localhost' || bind === '::1' || bind === '[::1]' || bind.startsWith('127.');
  const wildcard = bind === '0.0.0.0' || bind === '::' || bind === '[::]';
  if (bind.length === 0 || loopback || wildcard) return undefined;
  const host = bind.includes(':') && !bind.startsWith('[') ? `[${bind}]` : bind;
  return `http://${host}:${remote.port}`;
}

interface SessionList {
  sessions: RemoteSessionView[];
}

/**
 * Remote access is a desktop-owned setting: the file bearer token stays in the
 * preload bridge, and a browser only ever receives a paired session cookie.
 */
export function RemoteSection() {
  const controller = useSettingsDraft(KEYS);
  const rpc = useRpc();
  const bootstrap = useAppStore((state) => state.bootstrap);
  const [pairing, setPairing] = useState<PairCreateResult | null>(null);
  const [budget, setBudget] = useState<PairingBudget | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [sessions, setSessions] = useState<RemoteSessionView[]>([]);
  const [candidates, setCandidates] = useState<BindCandidate[]>([]);
  const [candidatesError, setCandidatesError] = useState<string | null>(null);
  const [candidatesLoaded, setCandidatesLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [tunnel, setTunnel] = useState<RemoteTunnelStatus | null>(null);
  const [confirmingTunnel, setConfirmingTunnel] = useState(false);
  const [pairingMode, setPairingMode] = useState<'tunnel' | 'lan' | null>(null);
  const remote = controller.draft?.remote;
  const token = bootstrap?.token;

  async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
    if (bootstrap === null) throw new Error('The server is not ready.');
    const response = await fetch(`http://127.0.0.1:${bootstrap.port}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token ?? ''}`,
        'content-type': 'application/json',
        ...init.headers,
      },
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => null)) as {
        error?: string;
        message?: string;
      } | null;
      throw new RemoteRequestError(
        response.status,
        detail?.error ?? `http-${response.status}`,
        detail?.message ?? detail?.error ?? `${path} answered HTTP ${response.status}`,
      );
    }
    return (await response.json()) as T;
  }

  async function loadSessions(): Promise<void> {
    if (token === undefined) return;
    try {
      const result = await api<SessionList>('/remote/sessions');
      setSessions(result.sessions);
      setActionError(null);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not list devices.');
    }
  }

  useEffect(() => {
    void loadSessions();
    // The device list carries a live `connected` flag, so it refreshes while the
    // section is open instead of only when the user presses Refresh.
    const timer = setInterval(() => void loadSessions(), 5_000);
    return () => clearInterval(timer);
    // The token is stable for this window; reloading sessions on every render would loop.
  }, [token]); // oxlint-disable-line react-hooks/exhaustive-deps

  // The code dies at `expiresAt` and the countdown has to move, so one tick drives
  // both. It also runs while the server limiter is still holding the Refresh button.
  const live = livePairing(pairing, now);
  const refreshWaitMs = pairingCreateWaitMs(budget, now);
  const ticking = live !== null || refreshWaitMs > 0;

  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      setPairing((previous) => livePairing(previous, current));
    }, 1_000);
    return () => clearInterval(timer);
  }, [ticking]);

  useEffect(() => {
    let active = true;
    void rpc
      .request('remote.interfaces', {})
      .then((result) => {
        if (!active) return;
        setCandidates(result.candidates);
        setCandidatesError(null);
        setCandidatesLoaded(true);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setCandidatesError(
          error instanceof Error ? error.message : 'Could not list the addresses of this machine.',
        );
        setCandidatesLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [rpc]);

  // The tunnel state drives the setup line and the error text, so it is read on section
  // open and polled while the relay is connecting.
  useEffect(() => {
    let active = true;
    void rpc
      .request('remote.tunnel', {})
      .then((status) => {
        if (active) setTunnel(status);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [rpc]);

  const tunnelConnecting = tunnel?.state === 'connecting';
  useEffect(() => {
    if (!tunnelConnecting) return;
    let active = true;
    const timer = setInterval(() => {
      void rpc
        .request('remote.tunnel', {})
        .then((status) => {
          if (active) setTunnel(status);
        })
        .catch(() => undefined);
    }, 1_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [tunnelConnecting, rpc]);

  async function createPairing(body?: { tunnel: boolean }): Promise<void> {
    setBusy(true);
    setActionError(null);
    try {
      const created = await api<PairCreateResult>('/pair/create', {
        method: 'POST',
        // An absent body keeps today's LAN pairing path on the server.
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const issuedAt = Date.now();
      // Replace the previous code outright; a stale QR must never sit beside a new one.
      setNow(issuedAt);
      setPairing(created);
      setPairingMode(body?.tunnel === true ? 'tunnel' : 'lan');
      setBudget((previous) => pairingBudgetAfterCreate(previous, issuedAt));
    } catch (error) {
      setActionError(pairingErrorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  /**
   * Reads the tunnel state once, then on a one second cadence while the relay is
   * connecting, the poll-until-ready shape of the LAN card's refresh wait. Returns the
   * settled status, or null when a read failed.
   */
  async function waitForTunnel(): Promise<RemoteTunnelStatus | null> {
    for (;;) {
      try {
        const status = await rpc.request('remote.tunnel', {});
        setTunnel(status);
        if (status.state !== 'connecting') return status;
      } catch {
        return null;
      }
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }

  async function startPairing(): Promise<void> {
    if (remote === undefined || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const next = oneClickPairingSettings(remote);
      // Update the draft before saving: shouldReseedDraft will not re-seed a draft that
      // differs from the saved settings, so the Save bar would stay dirty otherwise.
      controller.update({ remote: next });
      await controller.save({ remote: next });
      await createPairing();
    } finally {
      setBusy(false);
    }
  }

  /** The tunnel click. The consent gate shows the panel before the first exposure. */
  async function startTunnelPairing(): Promise<void> {
    if (remote === undefined || busy || token === undefined) return;
    if (remote.tunnelConsent !== true) {
      setConfirmingTunnel(true);
      return;
    }
    await runTunnelPairing();
  }

  /** Accepting the consent continues in the same gesture: save, poll, then pair. */
  async function acceptTunnelConsent(): Promise<void> {
    if (remote === undefined || busy) return;
    await runTunnelPairing();
  }

  async function runTunnelPairing(): Promise<void> {
    if (remote === undefined || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const next = { ...remote, enabled: true, tunnelConsent: true };
      controller.update({ remote: next });
      await controller.save({ remote: next });
      setConfirmingTunnel(false);
      // The save starts the tunnel on the server; the pairing waits for the URL.
      const status = await waitForTunnel();
      if (status === null || status.state !== 'ready') return;
      await createPairing({ tunnel: true });
    } finally {
      setBusy(false);
    }
  }

  async function revoke(id: string): Promise<void> {
    setBusy(true);
    setActionError(null);
    try {
      await api('/remote/sessions/revoke', { method: 'POST', body: JSON.stringify({ id }) });
      await loadSessions();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not revoke that device.');
    } finally {
      setBusy(false);
    }
  }

  if (remote === undefined) return null;

  const chosen = candidates.find((candidate) => candidate.address === remote.bindHost);
  const linkBase = pairingBase(remote);

  return (
    <form
      className="flex min-h-full flex-col gap-6"
      onSubmit={(event) => {
        event.preventDefault();
        void controller.submit();
      }}
    >
      <SettingsSectionHeader
        title="Remote access"
        description="Serve the same Tuffcode workspace to a phone or another browser. Pairing is a one-time code; every device gets its own revocable session."
      />

      <div className="divide-y divide-border rounded-lg border border-border">
        <SettingsRow
          label="Enable remote access"
          description="Off keeps the server on loopback and closes the remote listener at once. On opens the address below to paired devices."
        >
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input
              type="checkbox"
              checked={remote.enabled}
              onChange={(event) =>
                controller.update({ remote: { ...remote, enabled: event.target.checked } })
              }
            />
            Allow phones and other browsers on the configured address
          </label>
        </SettingsRow>
        <SettingsRow
          label="Bind address"
          description="127.0.0.1 is local only. 0.0.0.0 listens on every interface; use a trusted LAN or Tailscale."
          htmlFor="remote-bind-host"
        >
          <Input
            id="remote-bind-host"
            value={remote.bindHost}
            onChange={(event) =>
              controller.update({ remote: { ...remote, bindHost: event.target.value } })
            }
            placeholder="127.0.0.1"
          />
          {candidates.length > 0 ? (
            <fieldset className="flex flex-col gap-1">
              <legend className="text-xs font-medium text-muted-foreground">
                Detected addresses
              </legend>
              {candidates.map((candidate) => (
                <label
                  key={`${candidate.name}-${candidate.address}`}
                  className="flex flex-wrap items-center gap-2 text-xs text-foreground"
                >
                  <input
                    type="radio"
                    name="remote-bind-candidate"
                    checked={remote.bindHost === candidate.address}
                    onChange={() =>
                      controller.update({ remote: { ...remote, bindHost: candidate.address } })
                    }
                  />
                  <span className="font-mono">{candidate.address}</span>
                  <span className="text-muted-foreground">
                    {candidate.name} / {candidate.family} / {CLASS_LABEL[candidate.class]}
                  </span>
                </label>
              ))}
            </fieldset>
          ) : candidatesLoaded ? (
            <p
              className={
                candidatesError === null
                  ? 'text-xs leading-5 text-muted-foreground'
                  : 'text-xs leading-5 text-error'
              }
            >
              {candidatesError ?? 'No bindable address was found; type one above.'}
            </p>
          ) : null}
          {chosen !== undefined && chosen.class === 'virtual' ? (
            <p className="rounded-sm bg-warning-surface px-2 py-1.5 text-2xs leading-4 text-warning-foreground">
              {chosen.name} is a virtual interface. A phone on the network cannot reach{' '}
              {chosen.address}; choose a LAN or Tailscale address instead.
            </p>
          ) : null}
        </SettingsRow>
        <SettingsRow
          label="Port"
          description="The port a phone opens. 4310 is the default."
          htmlFor="remote-port"
        >
          <Input
            id="remote-port"
            type="number"
            min={1}
            max={65535}
            value={remote.port}
            onChange={(event) =>
              controller.update({ remote: { ...remote, port: Number(event.target.value) } })
            }
          />
        </SettingsRow>
        <SettingsRow
          label="Address phones use"
          description="Optional. A LAN address or a Tailscale HTTPS URL, so the pairing link is usable from another device."
          htmlFor="remote-public-url"
        >
          <Input
            id="remote-public-url"
            value={remote.publicUrl}
            onChange={(event) =>
              controller.update({ remote: { ...remote, publicUrl: event.target.value } })
            }
            placeholder="https://my-machine.tailnet.ts.net"
          />
        </SettingsRow>
        <SettingsRow
          label="Allow plain HTTP on a network address"
          description="Off by default. When on, the session cookie crosses the network unencrypted and anyone on that network can read the traffic, including shell output and prompts. Prefer an HTTPS address such as Tailscale Serve."
        >
          <label className="flex items-center gap-2 text-sm text-foreground">
            <input
              type="checkbox"
              checked={remote.allowInsecureLan}
              onChange={(event) =>
                controller.update({
                  remote: { ...remote, allowInsecureLan: event.target.checked },
                })
              }
            />
            I accept that this traffic is readable on this network
          </label>
        </SettingsRow>
        <SettingsRow
          label="Extra allowed origins"
          description="Comma separated browser origins, only needed when a proxy changes the origin."
          htmlFor="remote-origins"
        >
          <Input
            id="remote-origins"
            value={remote.allowedOrigins.join(', ')}
            onChange={(event) =>
              controller.update({
                remote: {
                  ...remote,
                  allowedOrigins: event.target.value
                    .split(',')
                    .map((origin) => origin.trim())
                    .filter((origin) => origin.length > 0),
                },
              })
            }
            placeholder="http://192.168.1.20:4310"
          />
        </SettingsRow>
      </div>

      <div className="flex flex-col gap-3 rounded-lg border border-border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">Pair a device</h3>
            <p className="text-xs leading-5 text-muted-foreground">
              Connect a phone, tablet, or another computer from anywhere through an end to end
              encrypted tunnel. The code expires in five minutes and works once; the phone keeps a
              session cookie, never the desktop token.
            </p>
          </div>
          {pairingMode === 'tunnel' && live !== null ? null : (
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={busy || token === undefined || refreshWaitMs > 0}
              onClick={() => void startTunnelPairing()}
            >
              Pair device
            </Button>
          )}
        </div>
        {confirmingTunnel ? (
          <div
            data-testid="tunnel-consent"
            className="flex flex-col gap-2 rounded-sm bg-warning-surface px-3 py-2 text-xs leading-5 text-warning-foreground"
          >
            <p>
              This will expose your Tuffcode server to the internet through the opentunnel.xyz
              relay. Traffic is end to end encrypted, and access requires a pairing code. To pair
              on your local network instead, use Pair on this network below.
            </p>
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={busy || token === undefined}
                onClick={() => void acceptTunnelConsent()}
              >
                Expose to the internet
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmingTunnel(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
        {tunnel?.state === 'connecting' ? (
          <p data-testid="tunnel-setup" className="text-xs leading-5 text-muted-foreground">
            Setting up remote access, this can take a minute.
          </p>
        ) : null}
        {tunnel?.state === 'error' && tunnel.error === undefined ? (
          <p data-testid="tunnel-error" className="text-xs leading-5 text-error">
            Setting up the tunnel failed. Press Pair device to try again.
          </p>
        ) : null}
        {tunnel?.state === 'error' && tunnel.error !== undefined ? (
          <p data-testid="tunnel-error" className="text-xs leading-5 text-error">
            {tunnel.error}
          </p>
        ) : null}
        {pairingMode === 'tunnel' && live !== null ? (
          <PairingCard
            pairing={live}
            now={now}
            busy={busy}
            refreshWaitMs={refreshWaitMs}
            onRefresh={() => void createPairing({ tunnel: true })}
          />
        ) : null}
      </div>

      <div className="flex flex-col gap-3 rounded-lg border border-border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">Pair on this network</h3>
            <p className="text-xs leading-5 text-muted-foreground">
              Pair a device that is on the same network as this machine, using the configured
              address instead of the relay.
            </p>
          </div>
          {pairingMode === 'lan' && live !== null ? null : (
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={busy || token === undefined || refreshWaitMs > 0}
              onClick={() => void startPairing()}
            >
              Pair on this network
            </Button>
          )}
        </div>
        {token === undefined ? (
          <p className="text-xs leading-5 text-muted-foreground">
            Pairing links are created from the desktop app. Open Settings there, or run the desktop
            build against this server.
          </p>
        ) : (
          <p className="text-xs leading-5 text-muted-foreground">
            {linkBase === undefined ? (
              'Set a bind address phones can reach, or the address phones use, before creating a link.'
            ) : (
              <>
                The pairing link will use{' '}
                <span className="font-mono text-foreground">{linkBase}</span>.
              </>
            )}
          </p>
        )}
        {pairingListenLine(remote) === null ? null : (
          <p
            data-testid="remote-listen-line"
            className="text-xs leading-5 text-muted-foreground"
          >
            {pairingListenLine(remote)}
          </p>
        )}
        {pairingMode === 'lan' && live !== null ? (
          <PairingCard
            pairing={live}
            now={now}
            busy={busy}
            refreshWaitMs={refreshWaitMs}
            onRefresh={() => void createPairing()}
          />
        ) : null}
        {actionError === null ? null : (
          <p role="alert" className="text-xs leading-5 text-error">
            {actionError}
          </p>
        )}
      </div>

      <div className="flex flex-col gap-2 rounded-lg border border-border p-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">Paired devices</h3>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={token === undefined}
            onClick={() => void loadSessions()}
          >
            Refresh
          </Button>
        </div>
        {sessions.length === 0 ? (
          <p className="text-xs leading-5 text-muted-foreground">No device has paired yet.</p>
        ) : (
          <ul className="divide-y divide-border text-xs">
            {sessions.map((session) => (
              <li key={session.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="flex flex-col">
                  <span className="flex items-center gap-2 font-medium text-foreground">
                    {session.deviceName}
                    <span
                      className={
                        session.connected
                          ? 'rounded-full bg-success/15 px-2 py-0.5 text-2xs text-success'
                          : 'rounded-full bg-muted px-2 py-0.5 text-2xs text-muted-foreground'
                      }
                    >
                      {session.revokedAt !== null
                        ? 'Revoked'
                        : session.connected
                          ? 'Connected now'
                          : 'Paired'}
                    </span>
                  </span>
                  <span className="text-muted-foreground">
                    Last seen {new Date(session.lastSeenAt).toLocaleString()}
                  </span>
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy || session.revokedAt !== null}
                  onClick={() => void revoke(session.id)}
                >
                  {session.revokedAt === null ? 'Revoke' : 'Revoked'}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <p className="text-xs leading-5 text-muted-foreground">
        Plain HTTP on a LAN is not encrypted. Use an HTTPS address such as Tailscale Serve, or turn on
        the plain HTTP option above and accept that the traffic is readable on that network.
      </p>

      <SaveBar
        dirty={controller.dirty}
        saving={controller.saving}
        error={controller.error}
        onReset={controller.reset}
      />
    </form>
  );
}
