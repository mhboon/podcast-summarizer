/** Everything the Spotify tools touch outside their own logic, so tests can fake it. */

export interface SpotifyApp {
  clientId: string;
  clientSecret: string;
}

export interface TokenRecord {
  /** Cognito sub. */
  userId: string;
  /** The refresh token, encrypted; never leaves the server. */
  sealed: string;
  spotifyUserId: string;
  connectedAt: string;
}

export interface Pick {
  artist: string;
  title: string;
  kind: 'popular' | 'latest';
  /** null when the track could not be found on Spotify. */
  uri: string | null;
}

export interface BuildParams {
  name: string;
  artists: string[];
  perArtist: number;
  latestSingle: boolean;
  skipVersions: boolean;
  public: boolean;
  dryRun: boolean;
  replaceExisting: boolean;
}

export interface Build {
  buildId: string;
  userId: string;
  status: 'queued' | 'running' | 'ready' | 'failed';
  createdAt: string;
  /** Epoch seconds. */
  startedAt: number;
  params: BuildParams;
  done: number;
  picks: Pick[];
  notes: string[];
  playlist?: { id: string; url: string; tracks: number; action: 'created' | 'replaced' };
  error?: string;
  expiresAt: number;
}

export interface SpotifyDeps {
  /** The Spotify app's credentials; throws a UserError when the server has not been given them. */
  app(): Promise<SpotifyApp>;
  listenbrainzToken(): Promise<string>;
  /** Encrypts for one person: the result can only be opened with the same userId. */
  seal(userId: string, text: string): Promise<string>;
  open(userId: string, sealed: string): Promise<string>;
  getToken(userId: string): Promise<TokenRecord | null>;
  putToken(record: TokenRecord): Promise<void>;
  deleteToken(userId: string): Promise<void>;
  cacheGet(key: string): Promise<unknown>;
  cachePut(key: string, value: unknown, ttlSeconds: number): Promise<void>;
  getBuild(buildId: string): Promise<Build | null>;
  putBuild(build: Build): Promise<void>;
  /** Starts the worker Lambda without waiting for it. */
  startBuild(buildId: string): Promise<void>;
  takeDailySlot(userId: string, day: string, max: number): Promise<boolean>;
  fetch: typeof fetch;
  sleep(ms: number): Promise<void>;
}
