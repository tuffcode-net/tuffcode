import type { Machine, RpcResult } from '@tuffcode/contracts';
import { Button, Input, Select, Spinner } from '@tuffcode/ui';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { SettingsSectionHeader } from '../../components/settings/settings-section-header';
import { RpcRequestError } from '../../rpc/client';
import { useRpc } from '../../rpc/rpc-context';
import { useAddRemoteProject } from '../../hooks/use-add-remote-project';

/**
 * One SSH machine the server reaches for a remote project. The renderer sees only the
 * shape of the credential (`hasPassword`, `hasKeyText`, `hasPassphrase`) and the trusted
 * host key fingerprint: the password, the key text and the passphrase are sent once and
 * stored in the OS secret store, never returned by a machine view.
 */

type MachineListResult = RpcResult<'machines.list'>;

type AddForm = {
  label: string;
  host: string;
  port: string;
  username: string;
  authMethod: 'password' | 'key';
  password: string;
  keyText: string;
  keyPath: string;
  passphrase: string;
};

const EMPTY_ADD_FORM: AddForm = {
  label: '',
  host: '',
  port: '',
  username: '',
  authMethod: 'password',
  password: '',
  keyText: '',
  keyPath: '',
  passphrase: '',
};

type EditForm = {
  label: string;
  host: string;
  port: string;
  username: string;
  password: string;
  keyText: string;
  keyPath: string;
  passphrase: string;
};

function fingerprintText(machine: Machine): string {
  if (machine.hostKeyFingerprint === null || machine.hostKeyFingerprint.length === 0) {
    return 'not verified yet';
  }
  return machine.hostKeyFingerprint;
}

function requestError(error: unknown): string {
  return error instanceof Error ? error.message : 'The request failed.';
}

export function MachinesSection() {
  const rpc = useRpc();
  const [machines, setMachines] = useState<Machine[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [addForm, setAddForm] = useState<AddForm>(EMPTY_ADD_FORM);
  const [editing, setEditing] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<EditForm | null>(null);
  const [trustChanges, setTrustChanges] = useState<
    Record<string, { stored: string; seen: string }>
  >({});
  const [remoteProject, setRemoteProject] = useState<{
    machineId: string;
    directory: string;
  } | null>(null);
  const { addRemoteProject, adding } = useAddRemoteProject();

  useEffect(() => {
    let live = true;
    setLoading(true);
    void rpc
      .request('machines.list', {})
      .then((result: MachineListResult) => {
        if (live) setMachines(result.machines);
      })
      .catch((next: unknown) => {
        if (live) setError(requestError(next));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [rpc]);

  async function refresh(): Promise<void> {
    try {
      const result = await rpc.request('machines.list', {});
      setMachines(result.machines);
    } catch (next) {
      setError(requestError(next));
    }
  }

  async function run(machineId: string, action: string, fn: () => Promise<void>): Promise<void> {
    setBusy(`${machineId}:${action}`);
    setError(null);
    try {
      await fn();
    } catch (next) {
      setError(requestError(next));
    } finally {
      setBusy(null);
    }
  }

  async function addMachine(): Promise<void> {
    setBusy('add');
    setError(null);
    try {
      const machine = await rpc.request('machines.add', {
        label: addForm.label.trim(),
        host: addForm.host.trim(),
        ...(addForm.port.trim().length > 0
          ? { port: Number.parseInt(addForm.port.trim(), 10) }
          : {}),
        username: addForm.username.trim(),
        authMethod: addForm.authMethod,
        ...(addForm.authMethod === 'password'
          ? { password: addForm.password }
          : {
              ...(addForm.keyText.trim().length > 0
                ? { keyText: addForm.keyText }
                : { keyPath: addForm.keyPath.trim() }),
              ...(addForm.passphrase.length > 0 ? { passphrase: addForm.passphrase } : {}),
            }),
      });
      setMachines((current) => [...current, machine]);
      setAddForm(EMPTY_ADD_FORM);
      setShowAdd(false);
      toast.success(`Added ${machine.label}`);
    } catch (next) {
      setError(requestError(next));
    } finally {
      setBusy(null);
    }
  }

  async function saveEdit(id: string): Promise<void> {
    if (editForm === null) return;
    await run(id, 'save', async () => {
      const machine = await rpc.request('machines.update', {
        id,
        label: editForm.label.trim(),
        ...(editForm.host.trim().length > 0 ? { host: editForm.host.trim() } : {}),
        ...(editForm.port.trim().length > 0
          ? { port: Number.parseInt(editForm.port.trim(), 10) }
          : {}),
        ...(editForm.username.trim().length > 0
          ? { username: editForm.username.trim() }
          : {}),
        // An empty string clears the stored value; a non-empty one replaces it.
        ...(editForm.password.length > 0 ? { password: editForm.password } : {}),
        ...(editForm.keyText.length > 0 ? { keyText: editForm.keyText } : {}),
        ...(editForm.keyPath.length > 0 ? { keyPath: editForm.keyPath.trim() } : {}),
        ...(editForm.passphrase.length > 0 ? { passphrase: editForm.passphrase } : {}),
      });
      setMachines((current) => current.map((entry) => (entry.id === id ? machine : entry)));
      setEditing(null);
      setEditForm(null);
    });
  }

  async function removeMachine(id: string): Promise<void> {
    await run(id, 'remove', async () => {
      await rpc.request('machines.remove', { id });
      setMachines((current) => current.filter((entry) => entry.id !== id));
    });
  }

  async function testMachine(id: string): Promise<void> {
    await run(id, 'test', async () => {
      try {
        await rpc.request('machines.test', { id });
      } catch (next) {
        // A changed host key carries the stored and seen fingerprints; the re-trust
        // action is the deliberate way back.
        if (next instanceof RpcRequestError && next.code === 'host-key-changed') {
          const details = (next.details ?? {}) as { stored?: unknown; seen?: unknown };
          setTrustChanges((current) => ({
            ...current,
            [id]: {
              stored: typeof details.stored === 'string' ? details.stored : '',
              seen: typeof details.seen === 'string' ? details.seen : '',
            },
          }));
          return;
        }
        throw next;
      }
      setTrustChanges((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      await refresh();
      toast.success('The machine is reachable.');
    });
  }

  async function retrust(id: string): Promise<void> {
    await run(id, 'retrust', async () => {
      await rpc.request('machines.retrust', { id, confirm: true });
      setTrustChanges((current) => {
        const next = { ...current };
        delete next[id];
        return next;
      });
      await refresh();
      toast.success('The host key was cleared; the next connect re-trusts.');
    });
  }

  function startEdit(machine: Machine): void {
    setEditing(machine.id);
    setEditForm({
      label: machine.label,
      host: machine.host,
      port: String(machine.port),
      username: machine.username,
      password: '',
      keyText: '',
      keyPath: machine.keyPath ?? '',
      passphrase: '',
    });
  }

  return (
    <div className="flex flex-col gap-8" data-testid="machines-section">
      <SettingsSectionHeader
        title="Machines"
        description="Connect to a machine over SSH and run agent code there. The password, key and passphrase go into the OS secret store and are never shown again."
        actions={
          <Button variant="secondary" size="sm" onClick={() => setShowAdd((value) => !value)}>
            {showAdd ? 'Cancel' : 'Add machine'}
          </Button>
        }
      />

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}

      {showAdd ? (
        <div className="flex flex-col gap-3 rounded-lg border border-border p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              aria-label="Label"
              placeholder="Label"
              value={addForm.label}
              onChange={(event) => setAddForm({ ...addForm, label: event.target.value })}
            />
            <Input
              aria-label="Host"
              placeholder="Host or IP"
              value={addForm.host}
              onChange={(event) => setAddForm({ ...addForm, host: event.target.value })}
            />
            <Input
              aria-label="Port"
              placeholder="Port (22)"
              inputMode="numeric"
              value={addForm.port}
              onChange={(event) => setAddForm({ ...addForm, port: event.target.value })}
            />
            <Input
              aria-label="Username"
              placeholder="SSH user"
              value={addForm.username}
              onChange={(event) => setAddForm({ ...addForm, username: event.target.value })}
            />
          </div>
          <Select
            aria-label="Authentication"
            value={addForm.authMethod}
            onValueChange={(value) =>
              setAddForm({ ...addForm, authMethod: value === 'key' ? 'key' : 'password' })
            }
            options={[
              { value: 'password', label: 'Password' },
              { value: 'key', label: 'Key' },
            ]}
          />
          {addForm.authMethod === 'password' ? (
            <Input
              aria-label="Password"
              type="password"
              placeholder="SSH password"
              value={addForm.password}
              onChange={(event) => setAddForm({ ...addForm, password: event.target.value })}
            />
          ) : (
            <div className="flex flex-col gap-3">
              <Input
                aria-label="Key path"
                placeholder="Private key path (optional if key text is set)"
                value={addForm.keyPath}
                onChange={(event) => setAddForm({ ...addForm, keyPath: event.target.value })}
              />
              <Input
                aria-label="Key text"
                type="password"
                placeholder="Private key text (stored in the OS secret store)"
                value={addForm.keyText}
                onChange={(event) => setAddForm({ ...addForm, keyText: event.target.value })}
              />
              <Input
                aria-label="Key passphrase"
                type="password"
                placeholder="Key passphrase (optional)"
                value={addForm.passphrase}
                onChange={(event) => setAddForm({ ...addForm, passphrase: event.target.value })}
              />
            </div>
          )}
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              onClick={() => void addMachine()}
              disabled={
                busy === 'add' ||
                addForm.label.trim().length === 0 ||
                addForm.host.trim().length === 0 ||
                addForm.username.trim().length === 0
              }
            >
              {busy === 'add' ? <Spinner size="sm" /> : null}
              Connect and save
            </Button>
            <span className="text-xs text-muted-foreground">
              The machine is connected once to verify auth and record its host key.
            </span>
          </div>
        </div>
      ) : null}

      {loading ? (
        <Spinner size="sm" />
      ) : machines.length === 0 ? (
        <p className="text-sm text-muted-foreground">No machines yet.</p>
      ) : (
        <ul className="flex flex-col gap-4">
          {machines.map((machine) => {
            const trust = trustChanges[machine.id];
            return (
              <li
                key={machine.id}
                className="flex flex-col gap-3 rounded-lg border border-border p-4"
                data-testid="machine-card"
              >
                {editing === machine.id && editForm !== null ? (
                  <div className="flex flex-col gap-3">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Input
                        aria-label="Label"
                        value={editForm.label}
                        onChange={(event) => setEditForm({ ...editForm, label: event.target.value })}
                      />
                      <Input
                        aria-label="Host"
                        value={editForm.host}
                        onChange={(event) => setEditForm({ ...editForm, host: event.target.value })}
                      />
                      <Input
                        aria-label="Port"
                        inputMode="numeric"
                        value={editForm.port}
                        onChange={(event) => setEditForm({ ...editForm, port: event.target.value })}
                      />
                      <Input
                        aria-label="Username"
                        value={editForm.username}
                        onChange={(event) =>
                          setEditForm({ ...editForm, username: event.target.value })
                        }
                      />
                    </div>
                    {machine.authMethod === 'password' ? (
                      <Input
                        aria-label="New password"
                        type="password"
                        placeholder="New password (leave empty to keep)"
                        value={editForm.password}
                        onChange={(event) =>
                          setEditForm({ ...editForm, password: event.target.value })
                        }
                      />
                    ) : (
                      <div className="flex flex-col gap-3">
                        <Input
                          aria-label="New key text"
                          type="password"
                          placeholder="New key text (leave empty to keep)"
                          value={editForm.keyText}
                          onChange={(event) =>
                            setEditForm({ ...editForm, keyText: event.target.value })
                          }
                        />
                        <Input
                          aria-label="Key path"
                          placeholder="Private key path"
                          value={editForm.keyPath}
                          onChange={(event) =>
                            setEditForm({ ...editForm, keyPath: event.target.value })
                          }
                        />
                      </div>
                    )}
                    <Input
                      aria-label="New passphrase"
                      type="password"
                      placeholder="New key passphrase (leave empty to keep)"
                      value={editForm.passphrase}
                      onChange={(event) =>
                        setEditForm({ ...editForm, passphrase: event.target.value })
                      }
                    />
                    <div className="flex items-center gap-2">
                      <Button size="sm" onClick={() => void saveEdit(machine.id)} disabled={busy !== null}>
                        {busy === `${machine.id}:save` ? <Spinner size="sm" /> : null}
                        Save
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setEditing(null);
                          setEditForm(null);
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="text-sm font-semibold text-foreground">{machine.label}</span>
                      <span className="text-xs text-muted-foreground">
                        {machine.username}@{machine.host}:{machine.port} ({machine.authMethod})
                        {machine.platform === null ? '' : `, ${machine.platform}`}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground" data-testid="machine-shape">
                      {machine.hasPassword ? 'password stored' : 'no password'}
                      {' / '}
                      {machine.hasKeyText ? 'key text stored' : machine.keySource === 'file' ? 'key file' : 'no key text'}
                      {machine.hasPassphrase ? ' / passphrase stored' : ''}
                      {' / host key '}
                      <span className="font-mono">{fingerprintText(machine)}</span>
                    </p>
                    {trust ? (
                      <div className="flex flex-col gap-2 rounded-md border border-destructive/50 p-3">
                        <p className="text-xs text-destructive">
                          The host key changed since the last connect. Stored:{' '}
                          <span className="font-mono">{trust.stored}</span> Seen:{' '}
                          <span className="font-mono">{trust.seen}</span>
                        </p>
                        <div>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => void retrust(machine.id)}
                            disabled={busy !== null}
                          >
                            {busy === `${machine.id}:retrust` ? <Spinner size="sm" /> : null}
                            Re-trust this host key
                          </Button>
                        </div>
                      </div>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void testMachine(machine.id)}
                        disabled={busy !== null}
                      >
                        {busy === `${machine.id}:test` ? <Spinner size="sm" /> : null}
                        Test
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => startEdit(machine)}
                        disabled={busy !== null}
                      >
                        Edit
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void removeMachine(machine.id)}
                        disabled={busy !== null}
                      >
                        {busy === `${machine.id}:remove` ? <Spinner size="sm" /> : null}
                        Remove
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          setRemoteProject(
                            remoteProject?.machineId === machine.id ? null : { machineId: machine.id, directory: '' },
                          )
                        }
                        disabled={busy !== null}
                      >
                        Add project on machine
                      </Button>
                    </div>
                    {remoteProject?.machineId === machine.id ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <Input
                          aria-label="Remote directory"
                          placeholder="/srv/app"
                          value={remoteProject.directory}
                          onChange={(event) =>
                            setRemoteProject({ ...remoteProject, directory: event.target.value })
                          }
                          className="max-w-xs"
                        />
                        <Button
                          size="sm"
                          disabled={adding || remoteProject.directory.trim().length === 0}
                          onClick={() => {
                            void addRemoteProject(machine.id, remoteProject.directory);
                          }}
                        >
                          {adding ? <Spinner size="sm" /> : null}
                          Add project
                        </Button>
                      </div>
                    ) : null}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
