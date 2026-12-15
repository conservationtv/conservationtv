import { useMutation, useMutationState } from '@tanstack/react-query';
import { invoke, type InvokeArgs } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';
import type { Cleanup, IrCutFilter, Pose, Quality, StreamProfile, Surroundings, Up } from './view.ts';

// The app's commands (src-tauri/src/main.rs), run as mutations. Each that changes the app makes it say the view has
// `changed`, which is what asks for the view again (view.ts): no command has to.
//
// Each command's arguments are a type alias rather than an interface, so that it is the `Record<string, unknown>` that
// `invoke` takes.

type ImportPathsArgs = {
  paths: string[];
};

type CameraArgs = {
  id: number;
};

type CameraEnabledArgs = {
  id: number;
  enabled: boolean;
};

type ShareArgs = {
  share: boolean;
};

type QualityArgs = {
  quality: Quality;
};

type LightArgs = {
  id: number;
  light: number;
};

type IrCutFilterArgs = {
  id: number;
  filter: IrCutFilter;
};

/** A camera's switch: its IR light, or its highlight boost. */
type SwitchArgs = {
  id: number;
  on: boolean;
};

type AudioArgs = {
  id: number;
  audio: string | null;
};

/** A camera's video, as the video editor saves it. */
export interface VideoSettings {
  width: number;
  height: number;
  fps: number;
  threads: number;
  quality: Quality | null;
  profiles: StreamProfile[];
}

type SaveVideoArgs = {
  id: number;
  video: VideoSettings;
};

/** The output the default profiles are for. */
type OutputArgs = {
  width: number;
  height: number;
  fps: number;
};

type SaveCameraModelArgs = {
  id: number;
  modelId: string;
  scope: 'model' | 'camera';
  /** The model as edited: the app validates it. */
  draft: unknown;
  asNew: boolean;
};

type ModelArgs = {
  modelId: string;
};

type ScanArgs = {
  dir: string;
};

type RenameScanArgs = {
  dir: string;
  name: string;
};

type ScanUpArgs = {
  up: Up;
};

/** A camera to make in the open scan, or (`camera`) to move there. */
export interface CameraRequest {
  camera: number | null;
  name: string;
  pose: Pose;
  surroundings: Surroundings;
  cleanup: Cleanup;
  faceSize: number;
}

type MakeCameraArgs = {
  request: CameraRequest;
};

/** Each command: what it takes, and what it answers. */
export interface Commands {
  dismiss_notice: [void, void];
  import_paths: [ImportPathsArgs, void];
  remove_camera: [CameraArgs, void];
  set_camera_enabled: [CameraEnabledArgs, void];
  set_share: [ShareArgs, void];
  set_quality: [QualityArgs, void];
  set_light: [LightArgs, void];
  set_ir_cut_filter: [IrCutFilterArgs, void];
  set_ir_light: [SwitchArgs, void];
  set_highlights: [SwitchArgs, void];
  set_audio: [AudioArgs, void];
  save_video: [SaveVideoArgs, void];
  default_profiles: [OutputArgs, StreamProfile[]];
  save_camera_model: [SaveCameraModelArgs, void];
  /** Answers the model its cameras went back to. */
  remove_model: [ModelArgs, string];
  open_scan: [ScanArgs, void];
  close_scan: [void, void];
  rename_scan: [RenameScanArgs, void];
  set_scan_up: [ScanUpArgs, void];
  make_camera: [MakeCameraArgs, void];
  remove_scan: [ScanArgs, void];
}

export type Command = keyof Commands;
export type Args<C extends Command> = Commands[C][0];
type Answer<C extends Command> = Commands[C][1];

/**
 * A command that failed. The app refuses one with its reason as a string (a Rust `Err(String)`), and that string is
 * the message; anything else that went wrong in asking is given as it would be printed.
 */
export class CommandFailure extends Error {
  constructor(cause: unknown) {
    super(String(cause), { cause });
    this.name = 'CommandFailure';
  }
}

/** What `ask` answers, its failure turned into a `CommandFailure`: how every command is asked. */
const asking = async <T>(ask: () => Promise<T>): Promise<T> => {
  try {
    return await ask();
  } catch (cause) {
    // A command asked inside another failure's asking has been turned already.
    throw cause instanceof CommandFailure ? cause : new CommandFailure(cause);
  }
};

const call = <C extends Command>(command: C, args: Args<C>): Promise<Answer<C>> =>
  asking(() => invoke<Answer<C>>(command, args ?? undefined));

/** Options for `useCommand`. */
interface CommandOptions {
  /** The failure is shown where the command was asked for, so the window's notice leaves it alone. */
  inline?: boolean;
}

/** One command as a mutation, for where its progress, answer or failure is shown. */
export const useCommand = <C extends Command>(command: C, { inline = false }: CommandOptions = {}) =>
  useMutation<Answer<C>, CommandFailure, Args<C>>({
    mutationKey: [command],
    mutationFn: args => call(command, args),
    meta: { inline }
  });

/** A command to run, as `useRun` hands it to its mutation. */
interface Run {
  command: Command;
  args: InvokeArgs | undefined;
}

/** Runs any command and moves on: the view shows what came of it, and the window's notice a failure. */
export const useRun = () => {
  const { mutate } = useMutation<unknown, CommandFailure, Run>({
    mutationFn: ({ command, args }) => asking(() => invoke(command, args))
  });
  return <C extends Command>(command: C, ...args: Args<C> extends void ? [] : [Args<C>]) =>
    mutate({ command, args: args[0] ?? undefined });
};

/** Scene folders, chosen from a picker. */
export const useImportFolder = () =>
  useMutation<void, CommandFailure>({
    mutationFn: () =>
      asking(async () => {
        const folder = await open({ directory: true, title: 'Import scene folders' });
        if (folder !== null) await call('import_paths', { paths: [folder] });
      })
  });

/** A splat scan, chosen from a picker. */
export const useImportScan = () =>
  useMutation<void, CommandFailure>({
    mutationFn: () =>
      asking(async () => {
        const file = await open({
          title: 'Import a scan',
          filters: [{ name: 'Gaussian splat scans', extensions: ['ply', 'spz'] }]
        });
        if (file !== null) await call('import_paths', { paths: [file] });
      })
  });

/** An audio file for a camera to loop, chosen from a picker. */
export const useChooseAudio = () =>
  useMutation<void, CommandFailure, number>({
    mutationFn: id =>
      asking(async () => {
        const file = await open({
          title: 'Choose audio to loop',
          filters: [{ name: 'AAC audio', extensions: ['aac'] }]
        });
        if (file !== null) await call('set_audio', { id, audio: file });
      })
  });

/** A command's failure, for the window's notice: its message, and when it was asked. */
export interface Failure {
  text: string;
  at: number;
}

/** The latest command to fail without somewhere of its own to say so. */
export const useFailure = (): Failure | null => {
  const failures = useMutationState({
    filters: { status: 'error', predicate: mutation => mutation.meta?.inline !== true },
    select: (mutation): Failure => ({ text: mutation.state.error?.message ?? '', at: mutation.state.submittedAt })
  });
  return failures.reduce<Failure | null>(
    (latest, failure) => (latest === null || failure.at > latest.at ? failure : latest),
    null
  );
};
