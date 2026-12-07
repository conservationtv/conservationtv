import type { Context } from '@oxlint/plugins';

export type Scope = 'changed' | 'all';

export type CommentSettings = {
  scope: Scope;
  base: string;
  keep: RegExp[];
};

type Json = Context['settings'][string];

function stringSetting(value: unknown, fallback: string): string {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

export function objectOf(value: Json | undefined): Partial<Record<string, Json>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function stringsOf(value: Json | undefined): string[] | undefined {
  return Array.isArray(value) ? value.filter(entry => typeof entry === 'string') : undefined;
}

export function settingsOf(context: Context): CommentSettings {
  const own = objectOf(context.settings.comments);
  const scope = stringSetting(process.env.COMMENTS_SCOPE, stringSetting(own.scope, 'changed'));
  const keep = stringsOf(own.keep) ?? ['\\bSAFETY\\s*:'];
  return {
    scope: scope === 'all' ? 'all' : 'changed',
    base: stringSetting(process.env.COMMENTS_BASE, stringSetting(own.base, 'main')),
    keep: keep.map(pattern => new RegExp(pattern, 'u'))
  };
}
