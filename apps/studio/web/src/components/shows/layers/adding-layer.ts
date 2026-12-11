import { createContext, use } from 'react';
import { LAYER_COMPOSITIONS, type LayerCompositionKey, type LayerParamsInput } from '@conservationtv/shows';

import { LayerNameSchema } from '@/forms/schemas';
import { useOrganisationId } from '@/hooks/use-organisation';
import { useAddShowLayer, type NewShowLayer } from '@/queries/shows';

// What the add-layer parts share (./add-show-layer.tsx): which add dialog is open, and what each dialog adds with.

/** Which add dialog is open now, for which show. */
export interface AddingLayer {
  showId: string;
  /** The dialog open now, by the name its item and dialog share. */
  open: string | null;
  setOpen: (dialog: string | null) => void;
}

export const AddingLayerContext = createContext<AddingLayer | null>(null);

function useAddingLayer(): AddingLayer {
  const adding = use(AddingLayerContext);
  if (adding === null) throw new Error('Add-layer parts are placed inside <AddShowLayer>');
  return adding;
}

/** Opens the dialog named `dialog`. */
export function useOpenAddLayerDialog(dialog: string): () => void {
  const { setOpen } = useAddingLayer();
  return () => setOpen(dialog);
}

/** What every add dialog is placed with: the name its menu item opens it by. */
export interface AddLayerDialogProps {
  dialog: string;
}

/**
 * An add dialog's state: whether it is open, by its name; its open change, which makes the add ready to open clean
 * whenever it closes (`onClosed` is the dialog's own reset, such as its form's); and adding a layer, which closes it.
 */
export function useAddLayerDialog(dialog: string, onClosed: () => void) {
  const { showId, open, setOpen } = useAddingLayer();
  const organisationId = useOrganisationId();
  const add = useAddShowLayer(organisationId, showId);
  const onOpenChange = (next: boolean) => {
    setOpen(next ? dialog : null);
    if (next) return;
    add.reset();
    onClosed();
  };
  const addLayer = (layer: NewShowLayer) => add.mutate(layer, { onSuccess: () => onOpenChange(false) });
  return { open: open === dialog, onOpenChange, add, addLayer };
}

/** What a composition's add form holds: the layer's name, left empty for its composition's, and its params. */
export interface ComposedLayerForm<Key extends LayerCompositionKey> {
  name: string;
  params: LayerParamsInput<Key>;
}

/** What a form-level validator is given: the form's values. */
interface ComposedLayerFormSubmit<Key extends LayerCompositionKey> {
  value: ComposedLayerForm<Key>;
}

/** Errors a form-level validator sets on its fields, by their paths. */
interface FieldErrors {
  fields: Record<string, string>;
}

/**
 * A composition's add form checked on submit: the name by the studio's own rule, the params by the composition's own
 * schema (packages/shows), so a form asks for exactly what the API will take. Each problem is set on its field, under
 * `params.` for the params; a field keeps the first problem found with it.
 */
export function composedLayerValidator<Key extends LayerCompositionKey>(key: Key) {
  return ({ value }: ComposedLayerFormSubmit<Key>): FieldErrors | undefined => {
    // The name's first problem, then each param's first, under its path; none at all is a form that may be sent.
    const fields: Record<string, string> = {};
    const name = LayerNameSchema.safeParse(value.name);
    if (!name.success) fields.name = name.error.issues[0]?.message ?? 'Check the name';
    const params = LAYER_COMPOSITIONS[key].params.safeParse(value.params);
    const issues = params.success ? [] : params.error.issues;
    for (const issue of issues) {
      const segments = issue.path.map(String);
      const path = ['params', ...segments].join('.');
      if (!(path in fields)) fields[path] = issue.message;
    }
    return Object.keys(fields).length === 0 ? undefined : { fields };
  };
}

/** A composition's add form, as the API adds it: its params, and its name when it is given one. */
export function composedLayer<Key extends LayerCompositionKey>(key: Key, value: ComposedLayerForm<Key>): NewShowLayer {
  const layer: NewShowLayer = { composition: key, params: value.params };
  const name = LayerNameSchema.parse(value.name);
  if (name !== undefined) layer.name = name;
  return layer;
}
