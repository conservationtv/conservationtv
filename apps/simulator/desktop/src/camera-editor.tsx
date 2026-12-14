import { Fragment, useState, type FC, type ReactNode } from 'react';
import { keepPreviousData, queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { invoke } from '@tauri-apps/api/core';
import { Button } from '@conservationtv/ui/components/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@conservationtv/ui/components/dialog';
import { Input } from '@conservationtv/ui/components/input';
import { Switch } from '@conservationtv/ui/components/switch';
import { cn } from '@conservationtv/ui/lib/utils';
import { message, useCommand } from './commands.ts';
import { Disclosure } from './disclosure.tsx';
import { Segmented } from './segmented.tsx';
import { NumberField } from './video-editor.tsx';
import type { CameraView } from './view.ts';

// The camera editor: which model a camera is and, under Customise, editing that model (for every camera using it) or
// overriding fields for this camera alone. Fields are JSON paths into the model, so reading, writing, comparing and overriding all come
// from one table. The app validates and keeps what is saved (src-tauri/src/editor.rs).

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Group = 'lens' | 'pan' | 'tilt' | 'travel' | 'home';
type Scope = 'model' | 'camera';

interface Field {
  path: string;
  label: string;
  unit: string;
  group: Group;
}

const FIELDS: Field[] = [
  { path: '/lens/wide_fov_degrees', label: 'Widest view', unit: '°', group: 'lens' },
  { path: '/lens/tele_fov_degrees', label: 'Narrowest view', unit: '°', group: 'lens' },
  { path: '/lens/min_focus_m', label: 'Nearest focus', unit: 'm', group: 'lens' },
  { path: '/lens/max_focus_m', label: 'Farthest focus', unit: 'm', group: 'lens' },
  { path: '/lens/defocus_scale', label: 'Depth-of-field blur', unit: '×', group: 'lens' },
  { path: '/pan/min_degrees', label: 'Leftmost', unit: '°', group: 'pan' },
  { path: '/pan/max_degrees', label: 'Rightmost', unit: '°', group: 'pan' },
  { path: '/pan/max_speed_dps', label: 'Top speed', unit: '°/s', group: 'pan' },
  { path: '/tilt/min_degrees', label: 'Lowest', unit: '°', group: 'tilt' },
  { path: '/tilt/max_degrees', label: 'Highest', unit: '°', group: 'tilt' },
  { path: '/tilt/max_speed_dps', label: 'Top speed', unit: '°/s', group: 'tilt' },
  { path: '/zoom_seconds', label: 'Zoom, wide to tele', unit: 's', group: 'travel' },
  { path: '/focus_seconds', label: 'Focus, near to far', unit: 's', group: 'travel' },
  { path: '/home/pan', label: 'Pan', unit: '°', group: 'home' },
  { path: '/home/tilt', label: 'Tilt', unit: '°', group: 'home' },
  { path: '/home/zoom', label: 'Zoom', unit: '1–9999', group: 'home' }
];

const GROUP_NAMES: Record<Group, string> = {
  lens: 'Lens',
  pan: 'Pan',
  tilt: 'Tilt',
  travel: 'Travel',
  home: 'Home'
};

interface ModelChoice {
  id: string;
  name: string;
  builtIn: boolean;
  userFile: boolean;
  cameras: number;
}

interface Opening {
  models: ModelChoice[];
  modelId: string;
  scope: Scope;
  sceneOptics: { [key: string]: Json };
}

const keys = (path: string) => path.split('/').slice(1);

const pointer = (value: Json, path: string): Json => {
  let at: Json = value;
  for (const key of keys(path)) {
    if (at === null || typeof at !== 'object' || Array.isArray(at)) return null;
    at = at[key] ?? null;
  }
  return at;
};

const setAt = (value: Json, [key, ...rest]: string[], next: Json): Json => {
  if (key === undefined) return next;
  const object = value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return { ...object, [key]: setAt(object[key] ?? null, rest, next) };
};

/** `value` with `path` set; the objects on the way are copied. */
const setPointer = (value: Json, path: string, next: Json): Json => setAt(value, keys(path), next);

/** A number as a person would type it: no float noise, no trailing zeros. */
const format = (value: Json): string =>
  typeof value === 'number' ? Math.fround(value).toFixed(3).replace(/0+$/, '').replace(/\.$/, '') : '';

/** Whether `value` changes anything from `base`; numbers compare at the model's own precision (f32). */
const differs = (value: Json, base: Json): boolean => {
  if (typeof value === 'number' && typeof base === 'number') return Math.fround(value) !== Math.fround(base);
  if (value !== null && base !== null && typeof value === 'object' && typeof base === 'object') {
    if (Array.isArray(value) || Array.isArray(base)) return JSON.stringify(value) !== JSON.stringify(base);
    return Object.keys(value).some(key => !(key in base) || differs(value[key], base[key]));
  }
  return value !== base;
};

/** What the editor opens on: the models there are, and which the camera is on. Asked for afresh each time. */
const openingQueryOptions = (id: number) =>
  queryOptions({
    queryKey: ['camera-editor', id] as const,
    queryFn: () => invoke<Opening>('camera_editor', { id }),
    staleTime: 0,
    gcTime: 0
  });

/** A model as it stands and as the camera has it, to edit in `scope`. */
const draftQueryOptions = (id: number, modelId: string | undefined, scope: Scope | undefined) =>
  queryOptions({
    queryKey: ['camera-editor', id, 'draft', modelId, scope] as const,
    queryFn: async () => ({
      modelId,
      scope,
      ...(await invoke<{ base: Json; draft: Json }>('model_draft', { id, modelId, scope }))
    }),
    enabled: modelId !== undefined && scope !== undefined,
    staleTime: 0,
    gcTime: 0,
    // Choosing another model keeps the one showing until the other arrives.
    placeholderData: keepPreviousData
  });

interface CameraEditorProps {
  camera: CameraView;
  onClose: () => void;
}

export const CameraEditor: FC<CameraEditorProps> = ({ camera, onClose }) => {
  const opening = useQuery(openingQueryOptions(camera.id));
  /** The model and scope chosen here; until one is, those the camera has. */
  const [chosen, setChosen] = useState<{ modelId: string; scope: Scope } | null>(null);
  const [customising, setCustomising] = useState<boolean | null>(null);
  const draft = useQuery(
    draftQueryOptions(camera.id, chosen?.modelId ?? opening.data?.modelId, chosen?.scope ?? opening.data?.scope)
  );
  if (opening.data === undefined || draft.data === undefined) return null;
  const { modelId, scope, base } = draft.data;
  if (modelId === undefined || scope === undefined) return null;
  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="flex h-[min(640px,90vh)] flex-col sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle>Camera for {camera.title}</DialogTitle>
        </DialogHeader>
        {/* What is typed belongs to the model and scope it was typed for: another of either starts afresh. */}
        <ModelForm
          key={`${modelId} ${scope} ${draft.dataUpdatedAt}`}
          camera={camera}
          opening={opening.data}
          modelId={modelId}
          scope={scope}
          base={base}
          initial={draft.data.draft}
          // A camera with values of its own opens on them.
          customising={customising ?? opening.data.scope === 'camera'}
          setCustomising={setCustomising}
          onChoose={(nextModel, nextScope) => setChosen({ modelId: nextModel, scope: nextScope })}
          onClose={onClose}
        />
      </DialogContent>
    </Dialog>
  );
};

interface ModelFormProps {
  camera: CameraView;
  opening: Opening;
  modelId: string;
  scope: Scope;
  /** The model as it stands. */
  base: Json;
  /** The model as the camera has it in this scope: what the fields start on. */
  initial: Json;
  customising: boolean;
  setCustomising: (customising: boolean) => void;
  onChoose: (modelId: string, scope: Scope) => void;
  onClose: () => void;
}

/** The editor's body and footer for one model in one scope. */
const ModelForm: FC<ModelFormProps> = ({
  camera,
  opening,
  modelId,
  scope,
  base,
  initial,
  customising,
  setCustomising,
  onChoose,
  onClose
}) => {
  const optics = opening.sceneOptics;
  const sceneLens = (value: Json) => pointer(value, '/lens') === null;
  const shown = (value: Json, field: Field, optics: Opening['sceneOptics']) =>
    field.group === 'lens' && sceneLens(value)
      ? format(pointer(optics, field.path.replace('/lens', '')))
      : format(pointer(value, field.path));

  const [draft, setDraft] = useState<Json>(initial);
  const [texts, setTexts] = useState<string[]>(() => FIELDS.map(field => shown(initial, field, optics)));
  const [name, setName] = useState(String(pointer(initial, '/name') ?? ''));
  const [description, setDescription] = useState(String(pointer(initial, '/description') ?? ''));
  /** Why what is typed can't be saved; a save or removal the app refuses says so itself. */
  const [invalid, setInvalid] = useState<string | null>(null);
  const client = useQueryClient();
  const saveModel = useCommand('save_camera_model', { inline: true });
  const removeModel = useCommand('remove_model', { inline: true });
  const refused = saveModel.isError ? saveModel.error : removeModel.isError ? removeModel.error : null;
  const error = invalid ?? (refused === null ? null : message(refused));

  /** Shows `next` as the draft: its numbers in the fields. */
  const showDraft = (next: Json) => {
    setDraft(next);
    setTexts(FIELDS.map(field => shown(next, field, optics)));
    setName(String(pointer(next, '/name') ?? ''));
    setDescription(String(pointer(next, '/description') ?? ''));
    setInvalid(null);
    saveModel.reset();
    removeModel.reset();
  };

  /** The draft with every number field read from its text, or why one isn't a number. */
  const collect = (): Json | string => {
    let value: Json = draft;
    for (const [i, field] of FIELDS.entries()) {
      if (field.group === 'lens' && sceneLens(draft)) continue;
      const n = Number(texts[i].trim());
      if (texts[i].trim() === '' || !Number.isFinite(n))
        return `${GROUP_NAMES[field.group]}: ${field.label} needs a number`;
      value = setPointer(value, field.path, n);
    }
    if (scope === 'model') {
      value = setPointer(value, '/name', name.trim());
      value = setPointer(value, '/description', description.trim());
    }
    return value;
  };

  const collected = collect();
  const overridden = (path: string) =>
    scope === 'camera' &&
    typeof collected !== 'string' &&
    (differs(pointer(collected, path), pointer(base, path)) ||
      (path.startsWith('/lens/') && sceneLens(collected) !== sceneLens(base)));

  const toggle = (path: string, fallback: boolean) =>
    setDraft(setPointer(draft, path, !(pointer(draft, path) ?? fallback)));
  const toggleSceneLens = () => {
    const next = setPointer(draft, '/lens', sceneLens(draft) ? optics : null);
    setDraft(next);
    setTexts(FIELDS.map((field, i) => (field.group === 'lens' ? shown(next, field, optics) : texts[i])));
  };

  const save = (asNew: boolean) => {
    if (typeof collected === 'string') {
      setInvalid(collected);
      setCustomising(true);
      return;
    }
    setInvalid(null);
    saveModel.mutate({ id: camera.id, modelId, scope, draft: collected, asNew }, { onSuccess: onClose });
  };

  /** Removes the model (or its edits): the list of models is asked for again, on the model its cameras went back to. */
  const remove = () =>
    removeModel.mutate(
      { modelId },
      {
        onSuccess: async next => {
          await client.invalidateQueries({ queryKey: openingQueryOptions(camera.id).queryKey, exact: true });
          onChoose(next, scope);
        }
      }
    );

  const ptz = pointer(draft, '/ptz') !== false;
  const continuous = pointer(draft, '/pan/continuous') !== false;
  const entry = opening.models.find(model => model.id === modelId);
  // The other cameras on the model: this one counts among its users only while it is on it.
  const users = (entry?.cameras ?? 0) - (opening.modelId === modelId ? 1 : 0);
  const hint =
    scope === 'model'
      ? users <= 0
        ? `Changes ${entry?.name ?? 'the model'} itself. No other camera uses it.`
        : `Changes ${entry?.name ?? 'the model'} itself, for this camera and ${users} other${users === 1 ? '' : 's'}.`
      : `Changes only ${camera.title}; ${entry?.name ?? 'the model'} stays as it is. Values that differ from the model are marked •.`;

  const text = (path: string) => texts[FIELDS.findIndex(field => field.path === path)];
  /** The model in a few lines, for choosing between them. */
  const specs: [string, string][] = [
    ['Lens', `${text('/lens/wide_fov_degrees')}° wide to ${text('/lens/tele_fov_degrees')}° zoomed in`],
    ...(ptz
      ? ([
          [
            'Pan',
            `${continuous ? 'All the way round' : `${text('/pan/min_degrees')}° to ${text('/pan/max_degrees')}°`}, up to ${text('/pan/max_speed_dps')}°/s`
          ],
          [
            'Tilt',
            `${text('/tilt/min_degrees')}° to ${text('/tilt/max_degrees')}°, up to ${text('/tilt/max_speed_dps')}°/s`
          ]
        ] as [string, string][])
      : ([['Movement', 'Fixed: it does not pan, tilt or zoom']] as [string, string][]))
  ];

  const grid = (group: Group, enabled: boolean) => (
    <div className="flex flex-wrap gap-3">
      {FIELDS.map((field, i) =>
        field.group !== group ? null : (
          <div key={field.path} className="w-36">
            <NumberField
              label={`${overridden(field.path) ? '• ' : ''}${field.label}`}
              unit={field.unit}
              value={texts[i]}
              disabled={!enabled || (group === 'pan' && field.path !== '/pan/max_speed_dps' && continuous)}
              onChange={text => setTexts(texts.map((t, j) => (j === i ? text : t)))}
            />
          </div>
        )
      )}
    </div>
  );

  return (
    <>
      <div className="flex min-h-0 flex-1 gap-4">
        <nav className="flex w-56 shrink-0 flex-col gap-1 overflow-y-auto">
          <p className="px-2 text-xs font-medium text-muted-foreground">Camera model</p>
          {opening.models.map(model => {
            const kind = model.builtIn ? (model.userFile ? 'Built in, edited' : 'Built in') : 'Yours';
            return (
              <button
                key={model.id}
                type="button"
                className={cn(
                  'flex flex-col rounded-md px-2.5 py-1.5 text-left hover:bg-interaction-hover',
                  model.id === modelId && 'bg-muted'
                )}
                onClick={() => onChoose(model.id, scope)}
              >
                <span className="truncate text-xs font-medium">{model.name}</span>
                <span className="text-xs text-muted-foreground">
                  {model.cameras === 0 ? kind : `${kind} · ${model.cameras} camera${model.cameras === 1 ? '' : 's'}`}
                </span>
              </button>
            );
          })}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto px-0.5 pr-1.5">
          <div className="flex flex-col gap-1">
            <h3 className="text-sm font-medium">{entry?.name ?? 'Camera model'}</h3>
            {description !== '' && <p className="text-xs text-muted-foreground">{description}</p>}
          </div>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
            {specs.map(([term, value]) => (
              <Fragment key={term}>
                <dt className="text-muted-foreground">{term}</dt>
                <dd className="tabular-nums">{value}</dd>
              </Fragment>
            ))}
          </dl>
          <Disclosure
            title="Customise"
            summary="Change this model's numbers, or override them for this camera alone"
            open={customising}
            onOpenChange={setCustomising}
            className="border-t border-border pt-1"
          >
            <div className="flex flex-col gap-5 pt-2 pb-1">
              <div className="flex flex-col gap-2">
                <Segmented
                  label="What to change"
                  options={[
                    { value: 'model', label: 'Model' },
                    { value: 'camera', label: 'This camera' }
                  ]}
                  value={scope}
                  onChange={next => onChoose(modelId, next)}
                />
                <p className="text-xs text-muted-foreground">{hint}</p>
              </div>
              {scope === 'model' && (
                <div className="flex gap-3">
                  <label className="flex w-56 flex-col gap-1">
                    <span className="text-xs text-muted-foreground">Name</span>
                    <Input value={name} onChange={event => setName(event.target.value)} />
                  </label>
                  <label className="flex flex-1 flex-col gap-1">
                    <span className="text-xs text-muted-foreground">Description</span>
                    <Input value={description} onChange={event => setDescription(event.target.value)} />
                  </label>
                </div>
              )}
              <Section
                title="Movement"
                toggle={
                  <Toggle
                    label="Pans, tilts and zooms"
                    on={ptz}
                    marked={overridden('/ptz')}
                    onChange={() => toggle('/ptz', true)}
                  />
                }
              />
              <Section
                title="Lens"
                toggle={
                  <Toggle
                    label="Use the scene's lens"
                    on={sceneLens(draft)}
                    marked={overridden('/lens')}
                    onChange={toggleSceneLens}
                  />
                }
              >
                {grid('lens', !sceneLens(draft))}
              </Section>
              <Section
                title="Pan"
                toggle={
                  <Toggle
                    label="Turns all the way round"
                    on={continuous}
                    marked={overridden('/pan/continuous')}
                    onChange={() => toggle('/pan/continuous', true)}
                  />
                }
              >
                {grid('pan', ptz)}
              </Section>
              <Section title="Tilt">{grid('tilt', ptz)}</Section>
              <Section title="Travel time">{grid('travel', true)}</Section>
              <Section title="Home">{grid('home', true)}</Section>
            </div>
          </Disclosure>
          {error !== null && <p className="text-xs text-destructive">{error}</p>}
        </div>
      </div>
      <DialogFooter className="sm:justify-between">
        <div className="flex gap-2">
          {!customising ? null : scope === 'model' ? (
            <>
              <Button variant="ghost" onClick={() => save(true)}>
                Save as new model
              </Button>
              {entry?.userFile && (
                <Button
                  variant="ghost"
                  title={
                    entry.builtIn ? 'Undo your edits to this built-in model' : 'Cameras using it go back to Default PTZ'
                  }
                  onClick={remove}
                >
                  {entry.builtIn ? 'Revert to original' : 'Delete model'}
                </Button>
              )}
            </>
          ) : (
            <Button variant="ghost" title="Drop this camera's changes" onClick={() => showDraft(base)}>
              Match the model
            </Button>
          )}
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={saveModel.isPending} onClick={() => save(false)}>
            Save
          </Button>
        </div>
      </DialogFooter>
    </>
  );
};

interface SectionProps {
  title: string;
  toggle?: ReactNode;
  children?: ReactNode;
}

const Section: FC<SectionProps> = ({ title, toggle, children }) => (
  <section className="flex flex-col gap-2.5">
    <div className="flex items-center gap-3">
      <h3 className="flex-1 text-sm font-medium">{title}</h3>
      {toggle}
    </div>
    {children}
  </section>
);

interface ToggleProps {
  label: string;
  on: boolean;
  /** This camera changes it from its model. */
  marked: boolean;
  onChange: () => void;
}

const Toggle: FC<ToggleProps> = ({ label, on, marked, onChange }) => (
  <label className="flex items-center gap-2 text-xs text-muted-foreground">
    {marked && <span className="text-primary">•</span>}
    {label}
    <Switch size="sm" checked={on} onCheckedChange={onChange} />
  </label>
);
