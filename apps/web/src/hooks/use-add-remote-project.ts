import { useCallback, useState } from 'react';
import { toast } from 'sonner';
import { useRpc } from '../rpc/rpc-context';
import { useAppStore } from '../store/app-store';

/**
 * Adds a project that lives on a remote SSH machine. The user types a remote directory;
 * the local folder picker hook stays as it is, because a remote path has no desktop
 * folder to pick.
 */
export function useAddRemoteProject() {
  const rpc = useRpc();
  const upsertProject = useAppStore((state) => state.upsertProject);
  const [adding, setAdding] = useState(false);

  const addRemoteProject = useCallback(
    async (machineId: string, path: string): Promise<boolean> => {
      const directory = path.trim();
      if (directory.length === 0) return false;
      setAdding(true);
      try {
        const project = await rpc.request('projects.add', { path: directory, machineId });
        upsertProject(project);
        toast.success(`Added ${project.name} on the machine`);
        return true;
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : 'Could not add the project on the machine.',
        );
        return false;
      } finally {
        setAdding(false);
      }
    },
    [rpc, upsertProject],
  );

  return { addRemoteProject, adding };
}
