/** A stream as far as its short code goes. */
export interface CodedStream {
  code: string | null;
  name: string;
}

/** What a stream is called where there's room only for a code: its code, or the first four letters of its name. */
export function shortCodeOf(stream: CodedStream): string {
  return stream.code ?? stream.name.replaceAll(/\s+/g, '').slice(0, 4).toUpperCase();
}
