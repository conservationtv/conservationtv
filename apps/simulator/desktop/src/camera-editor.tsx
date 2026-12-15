import { Fragment, useState, type FC, type ReactNode } from 'react';
import { keepPreviousData, queryOptions, skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { invoke } from '@tauri-apps/api/core';
import { z } from 'zod';
import { Button } from '@conservationtv/ui/components/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@conservationtv/ui/components/dialog';
import { Input } from '@conservationtv/ui/components/input';
import { Switch } from '@conservationtv/ui/components/switch';
import { cn } from '@conservationtv/ui/lib/utils';
import { useCommand } from './commands.ts';
import { Disclosure } from './disclosure.tsx';
import { choices, type Option } from './choices.ts';
import { Segmented } from './segmented.tsx';
import { NumberField } from './video-editor.tsx';
import type { CameraView } from './view.ts';

// The camera editor: which model a camera is and, under Customise, editing that model (for every camera using it) or
// overriding fields for this camera alone. Fields are JSON paths into the model, so reading, writing, comparing and overriding all come
// from one table. The app validates and keeps what is saved (src-tauri/src/editor.rs).

type Group = 'lens' | 'pan' | 'tilt' | 'travel' | 'home';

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

const GROUP_NAMES = {
  lens: 'Lens',
  pan: 'Pan',
  tilt: 'Tilt',
  travel: 'Travel',
  home: 'Home'
} satisfies Record<Group, string>;

// A model is JSON, read once at the boundary (`JsonSchema`) into values tagged by kind, so the editor branches on a
// value's kind rather than testing its representation, and written back as JSON (`plain`) to save.

interface JsonNull {
  kind: 'null';
}

interface JsonBoolean {
  kind: 'boolean';
  value: boolean;
}

interface JsonNumber {
  kind: 'number';
  value: number;
}

interface JsonString {
  kind: 'string';
  value: string;
}

interface JsonList {
  kind: 'list';
  items: Json[];
}

interface JsonObject {
  kind: 'object';
  entries: Map<string, Json>;
}

/** The kinds a model's value takes. */
type JsonKind = JsonNull | JsonBoolean | JsonNumber | JsonString | JsonList | JsonObject;

const JsonSchema: z.ZodType<JsonKind> = z.lazy(() =>
  z.union([
    z.null().transform((): JsonKind => NULL),
    z.boolean().transform((value): JsonKind => ({ kind: 'boolean', value })),
    z.number().transform((value): JsonKind => ({ kind: 'number', value })),
    z.string().transform((value): JsonKind => ({ kind: 'string', value })),
    z.array(JsonSchema).transform((items): JsonKind => ({ kind: 'list', items })),
    z
      .record(z.string(), JsonSchema)
      .transform((entries): JsonKind => ({ kind: 'object', entries: new Map(Object.entries(entries)) }))
  ])
);

/** A value in a camera model, as read from the app's JSON. */
type Json = z.output<typeof JsonSchema>;

/** A model's value as JSON again. */
type PlainJson = null | boolean | number | string | PlainJson[] | PlainObject;

interface PlainObject {
  [key: string]: PlainJson;
}

const NULL = { kind: 'null' } satisfies JsonNull;

const number = (value: number): Json => ({ kind: 'number', value });

/** `value` as the app's JSON, to save. */
const plain = (value: Json): PlainJson => {
  switch (value.kind) {
    case 'null':
      return null;
    case 'list':
      return value.items.map(plain);
    case 'object':
      return Object.fromEntries([...value.entries].map(([key, entry]) => [key, plain(entry)]));
    default:
      return value.value;
  }
};

const ScopeSchema = z.enum(['model', 'camera']);
type Scope = z.output<typeof ScopeSchema>;

const ModelChoiceSchema = z.object({
  id: z.string(),
  name: z.string(),
  builtIn: z.boolean(),
  userFile: z.boolean(),
  cameras: z.number()
});
type ModelChoice = z.output<typeof ModelChoiceSchema>;

/** What the editor opens on (src-tauri/src/main.rs's `CameraEditor`). */
const OpeningSchema = z.object({
  models: z.array(ModelChoiceSchema),
  modelId: z.string(),
  scope: ScopeSchema,
  sceneOptics: JsonSchema
});
type Opening = z.output<typeof OpeningSchema>;

/** A model as it stands, and as the camera has it in a scope (src-tauri/src/editor.rs's `Draft`). */
const DraftSchema = z.object({
  base: JsonSchema,
  draft: JsonSchema
});
type Draft = z.output<typeof DraftSchema>;

const keys = (path: string) => path.split('/').slice(1);

/** The value at `path`; null where there is none. */
const pointer = (value: Json, path: string): Json => {
  let at = value;
  for (const key of keys(path)) {
    if (at.kind !== 'object') return NULL;
    at = at.entries.get(key) ?? NULL;
  }
  return at;
};

const setAt = (value: Json, [key, ...rest]: string[], next: Json): Json => {
  if (key === undefined) return next;
  const entries = value.kind === 'object' ? value.entries : new Map<string, Json>();
  return { kind: 'object', entries: new Map(entries).set(key, setAt(entries.get(key) ?? NULL, rest, next)) };
};

/** `value` with `path` set; the objects on the way are copied. */
const setPointer = (value: Json, path: string, next: Json): Json => setAt(value, keys(path), next);

/** A number as a person would type it: no float noise, no trailing zeros. */
const format = (value: Json): string =>
  value.kind === 'number' ? Math.fround(value.value).toFixed(3).replace(/0+$/, '').replace(/\.$/, '') : '';

/** The text a name or description field shows of the value at `path`: nothing where there is none. */
const textAt = (value: Json, path: string): string => {
  const at = pointer(value, path);
  if (at.kind === 'null') return '';
  return at.kind === 'string' ? at.value : String(plain(at));
};

/** Whether a switch at `value` is on: a missing or null one is `fallback`, anything else as JavaScript takes it. */
const isOn = (value: Json, fallback: boolean): boolean => (value.kind === 'null' ? fallback : Boolean(plain(value)));

/** Whether `value` is `false` itself: a switch that is on unless turned off. */
const isOff = (value: Json): boolean => value.kind === 'boolean' && !value.value;

/**
 * Whether `value` changes anything from `base`. Numbers compare at the model's own precision (f32); objects key by
 * key, where a key the base lacks is a change; lists as their JSON; and anything else by identity, so values of
 * different kinds always differ.
 */
const differs = (value: Json, base: Json): boolean => {
  if (value.kind === 'number' && base.kind === 'number') return Math.fround(value.value) !== Math.fround(base.value);
  if (value.kind === 'object' && base.kind === 'object') {
    return [...value.entries].some(([key, entry]) => {
      const other = base.entries.get(key);
      return other === undefined || differs(entry, other);
    });
  }
  if (value.kind === 'list' && base.kind === 'list')
    return JSON.stringify(plain(value)) !== JSON.stringify(plain(base));
  return plain(value) !== plain(base);
};

/** Whether the model uses the scene's own lens: it has none of its own. */
const sceneLens = (value: Json) => pointer(value, '/lens').kind === 'null';

/** What `field` shows of `value`: the scene's lens for a lens field while the model has none. */
const fieldText = (value: Json, field: Field, optics: Json) =>
  field.group === 'lens' && sceneLens(value)
    ? format(pointer(optics, field.path.replace('/lens', '')))
    : format(pointer(value, field.path));

const fieldTexts = (value: Json, optics: Json) => FIELDS.map(field => fieldText(value, field, optics));

/** The text typed for the field at `path`. */
const typed = (texts: string[], path: string) => texts[FIELDS.findIndex(field => field.path === path)];

/** The draft with every number field read from its text, or why one isn't a number. */
type Collected = DraftCollected | DraftRefused;

interface DraftCollected {
  ok: true;
  value: Json;
}

interface DraftRefused {
  ok: false;
  reason: string;
}

// Each number field is read from its text, stopping at the first that isn't a number; editing the model itself, its
// name and description come too.
const collect = (draft: Json, texts: string[], scope: Scope, name: string, description: string): Collected => {
  let value = draft;
  for (const [i, field] of FIELDS.entries()) {
    // While the model has the scene's lens, the lens fields only show the scene's: there is nothing of its own to read.
    if (field.group === 'lens' && sceneLens(draft)) continue;
    const n = Number(texts[i].trim());
    if (texts[i].trim() === '' || !Number.isFinite(n)) {
      return { ok: false, reason: `${GROUP_NAMES[field.group]}: ${field.label} needs a number` };
    }
    value = setPointer(value, field.path, number(n));
  }
  if (scope === 'model') {
    value = setPointer(value, '/name', { kind: 'string', value: name.trim() });
    value = setPointer(value, '/description', { kind: 'string', value: description.trim() });
  }
  return { ok: true, value };
};

/** One line of a model's summary. */
interface Spec {
  term: string;
  value: string;
}

/** The model in a few lines, for choosing between them. */
const modelSpecs = (texts: string[], ptz: boolean, continuous: boolean): Spec[] => {
  const text = (path: string) => typed(texts, path);
  const lens = {
    term: 'Lens',
    value: `${text('/lens/wide_fov_degrees')}° wide to ${text('/lens/tele_fov_degrees')}° zoomed in`
  };
  if (!ptz) return [lens, { term: 'Movement', value: 'Fixed: it does not pan, tilt or zoom' }];
  const reach = continuous ? 'All the way round' : `${text('/pan/min_degrees')}° to ${text('/pan/max_degrees')}°`;
  return [
    lens,
    { term: 'Pan', value: `${reach}, up to ${text('/pan/max_speed_dps')}°/s` },
    {
      term: 'Tilt',
      value: `${text('/tilt/min_degrees')}° to ${text('/tilt/max_degrees')}°, up to ${text('/tilt/max_speed_dps')}°/s`
    }
  ];
};

// What saving in `scope` changes, and for whom: the model for every camera on it (the others counted, as this camera
// is among its users only while it is on it), or this camera alone.
const scopeHint = (scope: Scope, opening: Opening, modelId: string, title: string): string => {
  const entry = opening.models.find(model => model.id === modelId);
  const model = entry?.name ?? 'the model';
  if (scope === 'camera') {
    return `Changes only ${title}; ${model} stays as it is. Values that differ from the model are marked •.`;
  }
  const users = (entry?.cameras ?? 0) - (opening.modelId === modelId ? 1 : 0);
  if (users <= 0) return `Changes ${model} itself. No other camera uses it.`;
  return `Changes ${model} itself, for this camera and ${users} other${users === 1 ? '' : 's'}.`;
};

/** A model's kind, and how many cameras use it. */
const modelAbout = (model: ModelChoice): string => {
  const kind = model.builtIn ? (model.userFile ? 'Built in, edited' : 'Built in') : 'Yours';
  return model.cameras === 0 ? kind : `${kind} · ${model.cameras} camera${model.cameras === 1 ? '' : 's'}`;
};

/** A pan field that continuous pan makes moot: its limits, though not its speed. */
const followsContinuousPan = (field: Field) => field.group === 'pan' && field.path !== '/pan/max_speed_dps';

/** What the editor opens on: the models there are, and which the camera is on. Asked for afresh each time. */
const openingQueryOptions = (id: number) =>
  queryOptions({
    queryKey: ['camera-editor', id] as const,
    queryFn: async () => OpeningSchema.parse(await invoke('camera_editor', { id })),
    staleTime: 0,
    gcTime: 0
  });

/** A model and the scope to edit it in. */
interface Choice {
  modelId: string;
  scope: Scope;
}

/** What the editor shows of a model: the model and scope it is for, and the model then. */
interface Drafted extends Draft {
  modelId: string;
  scope: Scope;
}

/** A model as it stands and as the camera has it, to edit in a scope; asked for once both are known. */
const draftQueryOptions = (id: number, choice: Choice | undefined) =>
  queryOptions({
    queryKey: ['camera-editor', id, 'draft', choice?.modelId, choice?.scope] as const,
    queryFn:
      choice === undefined
        ? skipToken
        : async (): Promise<Drafted> => {
            const { modelId, scope } = choice;
            return { modelId, scope, ...DraftSchema.parse(await invoke('model_draft', { id, modelId, scope })) };
          },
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
  const [chosen, setChosen] = useState<Choice | null>(null);
  const [customising, setCustomising] = useState<boolean | null>(null);
  const draft = useQuery(draftQueryOptions(camera.id, chosen ?? opening.data));
  if (opening.data === undefined || draft.data === undefined) return null;
  const { modelId, scope, base } = draft.data;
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
  const [draft, setDraft] = useState<Json>(initial);
  const [texts, setTexts] = useState<string[]>(() => fieldTexts(initial, optics));
  const [name, setName] = useState(textAt(initial, '/name'));
  const [description, setDescription] = useState(textAt(initial, '/description'));
  /** Why what is typed can't be saved; a save or removal the app refuses says so itself. */
  const [invalid, setInvalid] = useState<string | null>(null);
  const client = useQueryClient();
  const saveModel = useCommand('save_camera_model', { inline: true });
  const removeModel = useCommand('remove_model', { inline: true });
  const refused = saveModel.isError ? saveModel.error : removeModel.isError ? removeModel.error : null;
  const error = invalid ?? refused?.message ?? null;

  /** Shows `next` as the draft: its numbers in the fields. */
  const showDraft = (next: Json) => {
    setDraft(next);
    setTexts(fieldTexts(next, optics));
    setName(textAt(next, '/name'));
    setDescription(textAt(next, '/description'));
    setInvalid(null);
    saveModel.reset();
    removeModel.reset();
  };

  const collected = collect(draft, texts, scope, name, description);
  // Only for this camera: whether what is typed at `path` differs from the model, a lens field also when one of the
  // two has the scene's lens and the other its own.
  const overridden = (path: string) =>
    scope === 'camera' &&
    collected.ok &&
    (differs(pointer(collected.value, path), pointer(base, path)) ||
      (path.startsWith('/lens/') && sceneLens(collected.value) !== sceneLens(base)));

  const toggle = (path: string, fallback: boolean) =>
    setDraft(setPointer(draft, path, { kind: 'boolean', value: !isOn(pointer(draft, path), fallback) }));
  const toggleSceneLens = () => {
    const next = setPointer(draft, '/lens', sceneLens(draft) ? optics : NULL);
    setDraft(next);
    setTexts(FIELDS.map((field, i) => (field.group === 'lens' ? fieldText(next, field, optics) : texts[i])));
  };
  const setText = (index: number, text: string) => setTexts(texts.map((t, j) => (j === index ? text : t)));

  const save = (asNew: boolean) => {
    if (!collected.ok) {
      setInvalid(collected.reason);
      setCustomising(true);
      return;
    }
    setInvalid(null);
    saveModel.mutate({ id: camera.id, modelId, scope, draft: plain(collected.value), asNew }, { onSuccess: onClose });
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

  const ptz = !isOff(pointer(draft, '/ptz'));
  const continuous = !isOff(pointer(draft, '/pan/continuous'));
  const entry = opening.models.find(model => model.id === modelId);
  const grid = (group: Group, enabled: boolean) => (
    <FieldGrid
      group={group}
      enabled={enabled}
      continuous={continuous}
      texts={texts}
      overridden={overridden}
      onText={setText}
    />
  );

  return (
    <>
      <div className="flex min-h-0 flex-1 gap-4">
        <ModelList models={opening.models} modelId={modelId} onPick={id => onChoose(id, scope)} />
        <div className="flex min-w-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto px-0.5 pr-1.5">
          <ModelSummary entry={entry} description={description} specs={modelSpecs(texts, ptz, continuous)} />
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
                  choices={choices<Scope>(SCOPES, scope, next => onChoose(modelId, next))}
                />
                <p className="text-xs text-muted-foreground">{scopeHint(scope, opening, modelId, camera.title)}</p>
              </div>
              {scope === 'model' && (
                <NameFields name={name} description={description} onName={setName} onDescription={setDescription} />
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
          {customising && (
            <ScopeActions
              scope={scope}
              entry={entry}
              onSaveAsNew={() => save(true)}
              onRemove={remove}
              onMatch={() => showDraft(base)}
            />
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

const SCOPES: Option<Scope>[] = [
  { value: 'model', label: 'Model' },
  { value: 'camera', label: 'This camera' }
];

interface ModelListProps {
  models: ModelChoice[];
  modelId: string;
  onPick: (modelId: string) => void;
}

/** The models to choose from, the camera's marked. */
const ModelList: FC<ModelListProps> = ({ models, modelId, onPick }) => (
  <nav className="flex w-56 shrink-0 flex-col gap-1 overflow-y-auto">
    <p className="px-2 text-xs font-medium text-muted-foreground">Camera model</p>
    {models.map(model => (
      <button
        key={model.id}
        type="button"
        className={cn(
          'flex flex-col rounded-md px-2.5 py-1.5 text-left hover:bg-interaction-hover',
          model.id === modelId && 'bg-muted'
        )}
        onClick={() => onPick(model.id)}
      >
        <span className="truncate text-xs font-medium">{model.name}</span>
        <span className="text-xs text-muted-foreground">{modelAbout(model)}</span>
      </button>
    ))}
  </nav>
);

interface ModelSummaryProps {
  /** The model chosen. */
  entry: ModelChoice | undefined;
  description: string;
  specs: Spec[];
}

/** The model's name, description and specs. */
const ModelSummary: FC<ModelSummaryProps> = ({ entry, description, specs }) => (
  <>
    <div className="flex flex-col gap-1">
      <h3 className="text-sm font-medium">{entry?.name ?? 'Camera model'}</h3>
      {description !== '' && <p className="text-xs text-muted-foreground">{description}</p>}
    </div>
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
      {specs.map(({ term, value }) => (
        <Fragment key={term}>
          <dt className="text-muted-foreground">{term}</dt>
          <dd className="tabular-nums">{value}</dd>
        </Fragment>
      ))}
    </dl>
  </>
);

interface NameFieldsProps {
  name: string;
  description: string;
  onName: (name: string) => void;
  onDescription: (description: string) => void;
}

/** The model's own name and description, while editing the model itself. */
const NameFields: FC<NameFieldsProps> = ({ name, description, onName, onDescription }) => (
  <div className="flex gap-3">
    <label className="flex w-56 flex-col gap-1">
      <span className="text-xs text-muted-foreground">Name</span>
      <Input value={name} onChange={event => onName(event.target.value)} />
    </label>
    <label className="flex flex-1 flex-col gap-1">
      <span className="text-xs text-muted-foreground">Description</span>
      <Input value={description} onChange={event => onDescription(event.target.value)} />
    </label>
  </div>
);

interface FieldGridProps {
  group: Group;
  enabled: boolean;
  /** Pan turns all the way round, so its limits are moot. */
  continuous: boolean;
  texts: string[];
  /** Whether the field at a path differs from the model. */
  overridden: (path: string) => boolean;
  onText: (index: number, text: string) => void;
}

/** A group's number fields. */
const FieldGrid: FC<FieldGridProps> = ({ group, enabled, continuous, texts, overridden, onText }) => (
  <div className="flex flex-wrap gap-3">
    {FIELDS.map((field, i) =>
      // Only the group's fields, each marked • where this camera overrides it, and locked while the group is off or
      // (a pan limit) while pan turns all the way round.
      field.group !== group ? null : (
        <div key={field.path} className="w-36">
          <NumberField
            label={`${overridden(field.path) ? '• ' : ''}${field.label}`}
            unit={field.unit}
            value={texts[i]}
            disabled={!enabled || (continuous && followsContinuousPan(field))}
            onChange={text => onText(i, text)}
          />
        </div>
      )
    )}
  </div>
);

interface ScopeActionsProps {
  scope: Scope;
  /** The model being edited. */
  entry: ModelChoice | undefined;
  onSaveAsNew: () => void;
  onRemove: () => void;
  onMatch: () => void;
}

/** What else can be done with the edits: to the model, keep them as a new one or undo the model's own; to this camera, drop them. */
const ScopeActions: FC<ScopeActionsProps> = ({ scope, entry, onSaveAsNew, onRemove, onMatch }) =>
  scope === 'model' ? (
    <>
      <Button variant="ghost" onClick={onSaveAsNew}>
        Save as new model
      </Button>
      {entry?.userFile && (
        <Button
          variant="ghost"
          title={entry.builtIn ? 'Undo your edits to this built-in model' : 'Cameras using it go back to Default PTZ'}
          onClick={onRemove}
        >
          {entry.builtIn ? 'Revert to original' : 'Delete model'}
        </Button>
      )}
    </>
  ) : (
    <Button variant="ghost" title="Drop this camera's changes" onClick={onMatch}>
      Match the model
    </Button>
  );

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
