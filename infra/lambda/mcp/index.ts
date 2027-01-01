import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { awsDeps } from './aws-deps';
import { route } from './http';
import { spotifyAwsDeps } from '../spotify/aws-deps';
import { garminAwsDeps } from '../garmin/aws-deps';
import { gardenAwsDeps } from '../nest/garden-deps';

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name}`);
  return v;
}

let signingKey: Buffer | undefined;
/** The secret that signs client ids, consent requests and sign-in state. Read once per container. */
async function key(): Promise<Buffer> {
  if (!signingKey) {
    const r = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: env('SIGNING_SECRET_ARN') }));
    if (!r.SecretString) throw new Error('The signing secret is empty');
    signingKey = Buffer.from(r.SecretString, 'utf8');
  }
  return signingKey;
}


let deps: ReturnType<typeof awsDeps> | undefined;
let spotify: ReturnType<typeof spotifyAwsDeps> | undefined;
let garmin: ReturnType<typeof garminAwsDeps> | undefined;
let garden: ReturnType<typeof gardenAwsDeps> | undefined;

export const handler = (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => route(event, key, (deps ??= awsDeps()), (spotify ??= spotifyAwsDeps()), (garmin ??= garminAwsDeps()), (garden ??= gardenAwsDeps()));
