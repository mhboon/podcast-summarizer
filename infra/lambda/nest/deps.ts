/** Everything the Nest code touches outside its own logic, so tests can fake it. */

export interface NestApp {
  projectId: string;
  clientId: string;
  clientSecret: string;
}

export interface NestConnection {
  /** Cognito sub. */
  userId: string;
  /** The Google refresh token, encrypted; never leaves the server. */
  sealed: string;
  connectedAt: string;
  lastRound?: Round;
}

/** How the last round of photos went, for garden_status. */
export interface Round {
  /** When it was planned or asked for (ISO). */
  at: string;
  cameras: { camera: string; result: 'kept' | 'too_dark' | 'failed' | 'not_shared'; photo?: string }[];
}

export interface GardenNote {
  userId: string;
  createdAt: string;
  text: string;
}

export interface NestDeps {
  /** The Google app's settings; throws a UserError when the server has not been given them. */
  app(): Promise<NestApp>;
  /** Encrypts for one person: the result can only be opened with the same userId. */
  seal(userId: string, text: string): Promise<string>;
  open(userId: string, sealed: string): Promise<string>;
  putConnection(connection: NestConnection): Promise<void>;
  fetch: typeof fetch;
}

export interface Picture {
  full: Buffer;
  /** At most 1024 px wide, for an MCP answer. */
  small: Buffer;
  /** 0 (black) to 255. */
  brightness: number;
  /** About 0 for the grey picture of night vision. */
  saturation: number;
}

export interface CaptureDeps extends NestDeps {
  listConnections(): Promise<NestConnection[]>;
  /** Removes this connection, unless the person has connected again since. */
  deleteConnection(connection: NestConnection): Promise<void>;
  putRound(connection: NestConnection, round: Round): Promise<void>;
  /** With `keepFirst`, an object that is already there stays as it is. */
  putPhoto(key: string, jpeg: Buffer, keepFirst?: boolean): Promise<void>;
  /** One picture from a stream: `exchange` trades our WebRTC offer for the camera's answer. */
  takePicture(exchange: (offerSdp: string) => Promise<string>): Promise<Picture>;
}

/** What the garden tools of the MCP server need. */
export interface GardenDeps extends NestDeps {
  getConnection(userId: string): Promise<NestConnection | null>;
  /** Photo names under a prefix (no `.jpg`, no small ones), oldest first, from a date on. */
  listPhotos(prefix: string, from: string): Promise<string[]>;
  getPhoto(key: string): Promise<Buffer | null>;
  /** Starts the capture Lambda for one person without waiting for it. */
  startRound(userId: string, at: string): Promise<void>;
  takeDailySlot(userId: string, day: string, max: number): Promise<boolean>;
  putNote(note: GardenNote): Promise<void>;
  /** Newest first. */
  listNotes(userId: string, limit: number): Promise<GardenNote[]>;
}
