import { H264RtpPayload } from 'werift';

export interface VideoPacket {
  sequenceNumber: number;
  timestamp: number;
  marker: boolean;
  payload: Buffer;
}

const SPS = 7;

/**
 * The last keyframe that arrived whole, as an H.264 file of one picture. UDP packets can be lost or come out of
 * order; a picture with a gap would decode to a smeared photo, so it is skipped.
 */
export function lastKeyframe(packets: VideoPacket[]): Buffer | null {
  if (!packets.length) return null;
  const first = packets[0].sequenceNumber;
  // Sequence numbers wrap at 65536: order them by their distance from the first.
  const bySeq = new Map(packets.map((p) => [((p.sequenceNumber - first + 0x18000) & 0xffff) - 0x8000, p]));
  const ordered = [...bySeq.entries()].sort(([a], [b]) => a - b);

  const frames: [number, VideoPacket][][] = [];
  for (const entry of ordered) {
    const frame = frames.at(-1);
    if (frame && frame[0][1].timestamp === entry[1].timestamp) frame.push(entry);
    else frames.push([entry]);
  }
  for (let i = frames.length - 1; i > 0; i--) {
    const frame = frames[i];
    const whole = frame.some(([, p]) => p.marker) && frame.every(([seq], n) => seq === (n ? frame[n - 1][0] : frames[i - 1].at(-1)![0]) + 1);
    const picture = whole ? keyframe(frame.map(([, p]) => p)) : null;
    if (picture) return picture;
  }
  return null;
}

function keyframe(packets: VideoPacket[]): Buffer | null {
  const parts: Buffer[] = [];
  let fragment: Buffer | undefined;
  let sps = false;
  let idr = false;
  for (const { payload } of packets) {
    if (!payload.length) continue; // padding
    const p = H264RtpPayload.deSerialize(payload, fragment);
    fragment = p.fragment;
    sps ||= p.nalUnitType === SPS || p.aggregatedNalUnitTypes.includes(SPS);
    idr ||= p.isKeyframe;
    if (p.payload?.length) parts.push(p.payload);
  }
  return sps && idr ? Buffer.concat(parts) : null;
}
