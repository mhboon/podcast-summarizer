/** Everything the Garmin tools touch outside their own logic, so tests can fake it. */

export interface KeyRecord {
  /** Cognito sub. */
  userId: string;
  /** The Garmin Personal API key, encrypted; never leaves the server. */
  sealed: string;
  connectedAt: string;
}

export interface GarminDeps {
  /** Encrypts for one person: the result can only be opened with the same userId. */
  seal(userId: string, text: string): Promise<string>;
  open(userId: string, sealed: string): Promise<string>;
  getKey(userId: string): Promise<KeyRecord | null>;
  putKey(record: KeyRecord): Promise<void>;
  deleteKey(userId: string): Promise<void>;
  fetch: typeof fetch;
  /** Epoch milliseconds; tests replace it. */
  now?(): number;
}
