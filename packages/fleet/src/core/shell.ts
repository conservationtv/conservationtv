/** Quote a value as a single POSIX shell word. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** Shell lines that write `content` to `path` with `mode`, creating its directory. Any content is safe: it travels as base64. */
export function writeFileScript(path: string, content: string, mode = '0644'): string {
  const directory = path.slice(0, path.lastIndexOf('/')) || '/';
  return [
    `mkdir -p ${shellQuote(directory)}`,
    `base64 -d > ${shellQuote(path)} <<'__FLEET_FILE__'`,
    Buffer.from(content, 'utf8').toString('base64'),
    '__FLEET_FILE__',
    `chmod ${mode} ${shellQuote(path)}`
  ].join('\n');
}
