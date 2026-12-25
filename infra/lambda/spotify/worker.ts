import type { Context } from 'aws-lambda';
import { spotifyAwsDeps } from './aws-deps';
import { runBuild } from './build';

const deps = spotifyAwsDeps();

export const handler = (event: { buildId: string }, context: Context): Promise<void> =>
  runBuild(deps, event.buildId, () => context.getRemainingTimeInMillis());
