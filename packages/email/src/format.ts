const day = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' });
const moment = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' });

export function formatDay(date: Date): string {
  return day.format(date);
}

export function formatMoment(date: Date): string {
  return `${moment.format(date)} UTC`;
}
