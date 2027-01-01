import { KEY_PAGE } from '../garmin/client';
import { PHOTO_DAYS } from '../nest/config';

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ESCAPES[c]);

/** Where the person will be sent back to, in words they can judge. */
export function describeTarget(redirectUri: string): string {
  const u = new URL(redirectUri);
  if (u.protocol === 'https:') return u.host;
  if (u.protocol === 'http:') return 'an app on this computer';
  return `the "${u.protocol.slice(0, -1)}" app on this device`;
}

const STYLE = `body{font-family:system-ui,sans-serif;max-width:30rem;margin:3rem auto;padding:0 1rem;line-height:1.45}
code{background:#eee;padding:.1rem .3rem;border-radius:4px;overflow-wrap:anywhere}
button{font:inherit;padding:.6rem 1.1rem;border-radius:8px;border:1px solid #888;background:#fff;cursor:pointer;margin-right:.5rem}
button.go{background:#2f6f5e;border-color:#2f6f5e;color:#fff;font-weight:600}.muted{color:#555;font-size:.9rem}`;

const page = (title: string, body: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;

/** Asked before anyone is signed in: anyone can register an app, so say which app, and where it sends you. */
export function consentPage(clientName: string, redirectUri: string, request: string): string {
  return page(
    'Connect to Podcast Summarizer',
    `<h1>Connect an app to Podcast Summarizer?</h1>
<p><strong>${escapeHtml(clientName)}</strong> asks to start transcriptions, read transcripts, create audio and, if you connected Spotify, manage your playlists and, if you connected Garmin, read your Garmin health and activity data and, if you connected cameras, take and see photos of your garden on your behalf, with your own access: nothing more than you can do yourself. Transcripts and generated audio are shared with the group.</p>
<p>After you sign in, you are sent back to <strong>${escapeHtml(describeTarget(redirectUri))}</strong>.<br><span class="muted">Full address: <code>${escapeHtml(redirectUri)}</code></span></p>
<p class="muted">The app's name is chosen by the app itself and is not checked. Only continue if you just started this from an app you trust.</p>
<form method="post" action="/authorize/consent">
<input type="hidden" name="request" value="${escapeHtml(request)}">
<button class="go" type="submit" name="decision" value="allow">Continue to sign in</button>
<button type="submit" name="decision" value="deny">Cancel</button>
</form>`
  );
}

export const connectedPage = (): string =>
  page('Spotify connected', '<h1>Spotify is connected</h1><p>You can close this page and go back to Claude.</p>');

export const garminKeyPage = (form: string, email: string): string =>
  page(
    'Connect Garmin',
    `<h1>Connect Garmin</h1>
<p>Signed in as <strong>${escapeHtml(email)}</strong>. Create a Personal API key at <a href="${KEY_PAGE}" target="_blank" rel="noopener noreferrer">Garmin Connect</a> and enter it here. Do not paste it into a chat.</p>
<form method="post" action="/garmin/key" autocomplete="off">
<input type="hidden" name="form" value="${escapeHtml(form)}">
<p><input type="password" name="apiKey" required autocomplete="off" spellcheck="false" style="width:100%" aria-label="Garmin Personal API key"></p>
<button class="go" type="submit">Save key</button>
</form>
<p class="muted">The key is stored encrypted and used only to read your own data.</p>`
  );

export const garminConnectedPage = (): string =>
  page('Garmin connected', '<h1>Garmin is connected</h1><p>You can close this page and go back to Claude.</p>');

export const nestConnectedPage = (cameras: string[], missing: string[]): string =>
  page(
    'Cameras connected',
    `<h1>Cameras connected</h1><p>Photos will be taken with: <strong>${escapeHtml(cameras.join(', '))}</strong>. You can close this page.</p>${
      missing.length ? `<p>Not shared: ${escapeHtml(missing.join(', '))}. To add it, open the connect link again and turn it on.</p>` : ''
    }`
  );

/** Google asks for this address on its consent screen. */
export const privacyPage = (): string =>
  page(
    'Privacy',
    `<h1>Privacy</h1>
<p>This is a private service for a small closed group. It has no advertising or tracking, and data is not sold or passed on to others.</p>
<p><strong>Cameras (Google Nest).</strong> If you connect your cameras, the service takes a still photo from the garden cameras a few times a day, and when you ask for one, to help you look after the garden. No video or sound is kept. Photos are deleted after ${PHOTO_DAYS} days, except one per camera per week, which is kept to compare years. Photos and garden notes are stored privately under your own account and not shared with other members.</p>
<p><strong>Access.</strong> Sign-in tokens for Google, Spotify and Garmin are stored encrypted and used only for what you connected them for. You can end the access to your cameras at any time in your <a href="https://myaccount.google.com/permissions" target="_blank" rel="noopener noreferrer">Google account</a>.</p>
<p>To have your data deleted, ask the person who gave you your account.</p>`
  );

export const errorPage = (message: string): string => page('Podcast Summarizer', `<h1>Can't continue</h1><p>${escapeHtml(message)}</p>`);
