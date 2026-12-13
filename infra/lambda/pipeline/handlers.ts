import { awsIo } from './aws-io';
import { addMeter, checkOtherStep, claimStep, failStep, fetchStep, finishStep, ingestStep, resolveStep } from './steps';
import type { Flow, PipelineIO } from './types';

let io: PipelineIO | undefined;
const real = (): PipelineIO => (io ??= awsIo());

/** Memory of each function, in MB. The stack uses the same numbers, so the metered cost matches what is configured. */
export const MEMORY_MB = { resolve: 256, fetch: 1024, claim: 256, checkOther: 256, ingest: 1024, finish: 256, fail: 256 } as const;

type Step = (input: Flow, io: PipelineIO) => Promise<Flow>;
const metered = (memoryMb: number, step: Step) => async (input: Flow): Promise<Flow> => {
  const start = Date.now();
  return addMeter(await step(input, real()), memoryMb, Date.now() - start);
};

export const resolve = metered(MEMORY_MB.resolve, resolveStep);
export const fetchAudio = metered(MEMORY_MB.fetch, fetchStep);
export const claim = metered(MEMORY_MB.claim, claimStep);
export const checkOther = metered(MEMORY_MB.checkOther, checkOtherStep);
export const ingest = metered(MEMORY_MB.ingest, ingestStep);
export const finish = metered(MEMORY_MB.finish, finishStep);
export const fail = (input: Flow): Promise<Flow> => failStep(input, real());
