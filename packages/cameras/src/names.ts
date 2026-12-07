export const MAX_ALIAS_LENGTH = 60;
export const MAX_ALIASES = 16;

/** A name as it is compared: lowercase letters and digits only. Empty for a name with neither. */
export function chatName(name: string): string {
  return name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}
