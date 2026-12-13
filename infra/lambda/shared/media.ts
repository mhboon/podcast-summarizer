/** What Amazon Transcribe accepts, and how to tell which one a download is. */
export const MEDIA_FORMATS = ['mp3', 'mp4', 'wav', 'flac', 'ogg', 'amr', 'webm', 'm4a'] as const;
export type MediaFormat = (typeof MEDIA_FORMATS)[number];

const BY_TYPE: Record<string, MediaFormat> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/m4a': 'm4a',
  'video/mp4': 'mp4',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/ogg': 'ogg',
  'application/ogg': 'ogg',
  'audio/webm': 'webm',
  'video/webm': 'webm',
  'audio/amr': 'amr',
};

/** From the Content-Type, then from the file extension of the address (many hosts say application/octet-stream). Null if neither tells. */
export function mediaFormat(contentType: string | undefined, url: string): MediaFormat | null {
  const type = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (BY_TYPE[type]) return BY_TYPE[type];
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }
  const ext = /\.([a-z0-9]{2,4})$/i.exec(pathname)?.[1].toLowerCase() ?? '';
  return (MEDIA_FORMATS as readonly string[]).includes(ext) ? (ext as MediaFormat) : null;
}
