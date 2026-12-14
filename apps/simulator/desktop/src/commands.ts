import { useMutation, useMutationState } from '@tanstack/react-query';
import { invoke, type InvokeArgs } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import type { Cleanup, IrCutFilter, Pose, Quality, StreamProfile, Surroundings, Up } from './view.ts';

// The app's commands (src-tauri/src/main.rs), run as mutations. Each that changes the app makes it say the view has
// `changed`, which is what asks for the view again (view.ts): no command has to.

/** Each command: what it takes, and what it answers. */
interface Commands {
  dismiss_notice: [void, void];
  import_paths: [{ paths: string[] }, void];
  remove_camera: [{ id: number }, void];
  set_camera_enabled: [{ id: number; enabled: boolean }, void];
  set_share: [{ share: boolean }, void];
  set_quality: [{ quality: Quality }, void];
  set_light: [{ id: number; light: number }, void];
  set_ir_cut_filter: [{ id: number; filter: IrCutFilter }, void];
  set_ir_light: [{ id: number; on: boolean }, void];
  set_highlights: [{ id: number; on: boolean }, void];
  set_audio: [{ id: number; audio: string | null }, void];
  save_video: [
    {
      id: number;
      video: {
        width: number;
        height: number;
        fps: number;
        threads: number;
        quality: Quality | null;
        profiles: StreamProfile[];
      };
    },
    void
  ];
  default_profiles: [{ width: number; height: number; fps: number }, StreamProfile[]];
  save_camera_model: [{ id: number; modelId: string; scope: 'model' | 'camera'; draft: unknown; asNew: boolean }, void];
  /** Answers the model its cameras went back to. */
  remove_model: [{ modelId: string }, string];
  open_scan: [{ dir: string }, void];
  close_scan: [void, void];
  rename_scan: [{ dir: string; name: string }, void];
  set_scan_up: [{ up: Up }, void];
  make_camera: [
    {
      request: {
        camera: number | null;
        name: string;
        pose: Pose;
        surroundings: Surroundings;
        cleanup: Cleanup;
        faceSize: number;
      };
    },
    void
  ];
  remove_scan: [{ dir: string }, void];
}

type Command = keyof Commands;
type Args<C extends Command> = Commands[C][0];
type Answer<C extends Command> = Commands[C][1];

const call = <C extends Command>(command: C, args: Args<C>): Promise<Answer<C>> =>
  invoke<Answer<C>>(command, args ?? undefined);

/** The message of a command's failure. */
export const message = (error: unknown): string => (typeof error === 'string' ? error : String(error));

/**
 * One command as a mutation, for where its progress, answer or failure is shown. `inline` says the failure is shown
 * there, so the window's notice leaves it alone.
 */
export const useCommand = <C extends Command>(command: C, { inline = false }: { inline?: boolean } = {}) =>
  useMutation<Answer<C>, unknown, Args<C>>({
    mutationKey: [command],
    mutationFn: args => call(command, args),
    meta: { inline }
  });

/** Runs any command and moves on: the view shows what came of it, and the window's notice a failure. */
export const useRun = () => {
  const { mutate } = useMutation({
    mutationFn: ({ command, args }: { command: Command; args: InvokeArgs | undefined }) => invoke(command, args)
  });
  return <C extends Command>(command: C, ...args: Args<C> extends void ? [] : [Args<C>]) =>
    mutate({ command, args: args[0] ?? undefined });
};

/** Scene folders, chosen from a picker. */
export const useImportFolder = () =>
  useMutation({
    mutationFn: async () => {
      const folder = await open({ directory: true, title: 'Import scene folders' });
      if (folder !== null) await call('import_paths', { paths: [folder] });
    }
  });

/** A splat scan, chosen from a picker. */
export const useImportScan = () =>
  useMutation({
    mutationFn: async () => {
      const file = await open({
        title: 'Import a scan',
        filters: [{ name: 'Gaussian splat scans', extensions: ['ply', 'spz'] }]
      });
      if (file !== null) await call('import_paths', { paths: [file] });
    }
  });

/** An audio file for a camera to loop, chosen from a picker. */
export const useChooseAudio = () =>
  useMutation({
    mutationFn: async (id: number) => {
      const file = await open({ title: 'Choose audio to loop', filters: [{ name: 'AAC audio', extensions: ['aac'] }] });
      if (file !== null) await call('set_audio', { id, audio: file });
    }
  });

/** The latest command to fail without somewhere of its own to say so: its message, and when it was asked. */
export const useFailure = (): { text: string; at: number } | null => {
  const failures = useMutationState({
    filters: { status: 'error', predicate: mutation => mutation.meta?.inline !== true },
    select: mutation => ({ text: message(mutation.state.error), at: mutation.state.submittedAt })
  });
  return failures.reduce<{ text: string; at: number } | null>(
    (latest, failure) => (latest === null || failure.at > latest.at ? failure : latest),
    null
  );
};
