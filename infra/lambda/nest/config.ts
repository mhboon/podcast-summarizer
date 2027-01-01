/** The garden photos: which cameras, when, and how long they are kept. Shared by the stack and the Lambdas. */

/** The rooms the cameras are in, as in the Google Home app. Any other camera the account shares (indoors, say) is never opened. */
export const CAMERAS = ['Back door', 'Front door'] as const;

export const TIME_ZONE = 'Europe/Amsterdam';
/** Local hours of the photos. Dark ones are thrown away, so this needs no daylight table. */
export const HOURS = [1, 5, 9, 13, 17, 21] as const;
/** The photo of this hour is also kept once a week, for comparing years. */
export const MIDDAY_HOUR = 13;
export const PHOTO_DAYS = 90;

export const PHOTO_PREFIX = {
  /** `photos/<sub>/<local time>_<camera>.jpg`, and `.small.jpg` beside it. Expires. */
  recent: 'photos/',
  /** `weekly/<sub>/<monday>_<camera>.jpg`, and `.small.jpg`. Kept. */
  weekly: 'weekly/',
} as const;

/** SSM SecureString parameters, created by hand (CloudFormation cannot create SecureString values). */
export const NEST_PARAMETERS = {
  /** The Device Access project (a UUID), not the Google Cloud project. */
  projectId: '/podcast-summarizer/nest/project-id',
  clientId: '/podcast-summarizer/nest/client-id',
  clientSecret: '/podcast-summarizer/nest/client-secret',
} as const;
