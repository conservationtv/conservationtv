export interface Cache {
  /** The value under `key`, or null if there is none or it has expired. */
  get(key: string): Promise<string | null>;
  /** Store `value` under `key` for `ttlSeconds`, replacing any value already there. */
  put(key: string, value: string, ttlSeconds: number): Promise<void>;
}
