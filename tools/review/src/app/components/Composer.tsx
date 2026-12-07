import { Button } from '@conservationtv/ui/components/button';
import { Textarea } from '@conservationtv/ui/components/textarea';
import { useState, type FC, type KeyboardEvent } from 'react';

export interface ComposerAction {
  label: string;
  primary?: boolean;
  allowsEmpty?: boolean;
  run(body: string): Promise<void> | void;
}

interface ComposerProps {
  placeholder: string;
  actions: readonly ComposerAction[];
  onCancel?(): void;
  autoFocus?: boolean;
  initial?: string;
  onChange?(body: string): void;
}

export const Composer: FC<ComposerProps> = ({ placeholder, actions, onCancel, autoFocus, initial, onChange }) => {
  const [body, setBody] = useState(initial ?? '');
  const [sending, setSending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(action: ComposerAction) {
    setSending(action.label);
    setError(null);
    try {
      await action.run(body.trim());
      setBody('');
      onChange?.('');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'That did not go through.');
    } finally {
      setSending(null);
    }
  }

  const empty = !body.trim();
  const ready = (action: ComposerAction) => sending === null && (!empty || Boolean(action.allowsEmpty));
  const primary = actions.find(action => action.primary);
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const submitting = event.key === 'Enter' && (event.metaKey || event.ctrlKey);
    if (submitting && primary && ready(primary)) {
      event.preventDefault();
      void run(primary);
    }
    if (event.key === 'Escape') onCancel?.();
  }

  return (
    <div className="flex flex-col gap-2">
      <Textarea
        value={body}
        placeholder={placeholder}
        rows={3}
        className="min-h-18 resize-y text-sm md:text-sm"
        // oxlint-disable-next-line jsx-a11y/no-autofocus -- opened by the reviewer to write in straight away.
        autoFocus={autoFocus}
        disabled={sending !== null}
        onChange={event => {
          setBody(event.target.value);
          onChange?.(event.target.value);
        }}
        onKeyDown={onKeyDown}
      />
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <div className="flex flex-wrap justify-end gap-1.5">
        {onCancel ? (
          <Button variant="outline" onClick={onCancel} disabled={sending !== null}>
            Cancel
          </Button>
        ) : null}
        {actions.map(action => (
          <Button
            key={action.label}
            variant={action.primary ? 'default' : 'outline'}
            disabled={!ready(action)}
            loading={sending === action.label}
            onClick={() => void run(action)}
          >
            {action.label}
          </Button>
        ))}
      </div>
    </div>
  );
};
