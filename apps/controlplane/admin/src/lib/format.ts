// How the admin UI writes dates, sizes and rates, in the browser's locale.

const dateTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const relativeFormat = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
const numberFormat = new Intl.NumberFormat();

/** A date and time, from the API's ISO timestamp: "10 Nov 2026, 02:14". */
export function formatDateTime(iso: string): string {
  return dateTimeFormat.format(new Date(iso));
}

/** The units a span of time is written in, largest first, each with how many seconds it is. */
const SPANS = [
  { unit: 'day', seconds: 86_400 },
  { unit: 'hour', seconds: 3_600 },
  { unit: 'minute', seconds: 60 },
  { unit: 'second', seconds: 1 }
] as const;

/** How long ago, or how far off, a timestamp is: "3 hours ago", "in 2 days"; within a second, "now". */
export function formatRelative(iso: string, now: number = Date.now()): string {
  const seconds = Math.round((Date.parse(iso) - now) / 1000);
  const span = SPANS.find(candidate => Math.abs(seconds) >= candidate.seconds);
  if (!span) return 'now';
  return relativeFormat.format(Math.round(seconds / span.seconds), span.unit);
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

/** A size in bytes, in the largest unit that keeps it at one or more: "34.4 GB". */
export function formatBytes(bytes: number): string {
  const exponent = Math.min(Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)), BYTE_UNITS.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${value.toFixed(exponent === 0 || value >= 100 ? 0 : 1)} ${BYTE_UNITS[exponent]}`;
}

/** A bitrate in kilobits a second, in Mbit/s from 1000 up: "850 kbit/s", "12.5 Mbit/s". */
export function formatKbps(kbps: number): string {
  if (kbps < 1000) return `${Math.round(kbps)} kbit/s`;
  return `${(kbps / 1000).toFixed(kbps < 100_000 ? 1 : 0)} Mbit/s`;
}

/** A share of a whole, from its fraction, as a whole percentage: "42%". */
export function formatShare(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}

/** A count, grouped for the locale: "12,400". */
export function formatNumber(value: number): string {
  return numberFormat.format(value);
}

/** The current calendar month in UTC, as the API names months: `2026-11`. */
export function currentMonth(now: number = Date.now()): string {
  return new Date(now).toISOString().slice(0, 7);
}
