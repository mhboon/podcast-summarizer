import { H264RtpPayload } from 'werift';

export interface VideoPacket {
  sequenceNumber: number;
  timestamp: number;
  marker: boolean;
  payload: Buffer;
}

const SPS = 7;

export interface Keyframe {
  /** An H.264 file of one picture. */
  data: Buffer;
  width: number;
}

/**
 * The widest keyframe that arrived whole, and of those the last. UDP packets can be lost or come out of order; a
 * picture with a gap would decode to a smeared photo, so it is skipped.
 */
export function bestKeyframe(packets: VideoPacket[]): Keyframe | null {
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
  let best: Keyframe | null = null;
  for (let i = frames.length - 1; i > 0; i--) {
    const frame = frames[i];
    const whole = frame.some(([, p]) => p.marker) && frame.every(([seq], n) => seq === (n ? frame[n - 1][0] : frames[i - 1].at(-1)![0]) + 1);
    const data = whole ? keyframe(frame.map(([, p]) => p)) : null;
    const width = data ? widthOf(data) : 0;
    if (data && (!best || width > best.width)) best = { data, width };
  }
  return best;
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

/** Profiles whose SPS has the extra colour fields (H.264, 7.3.2.1.1). */
const HIGH_PROFILES = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134];

/** The picture's width in pixels, rounded up to 16, from its SPS. 0 when that cannot be read. */
export function widthOf(h264: Buffer): number {
  let start = -1;
  for (let i = h264.indexOf('000001', 0, 'hex'); i >= 0 && start < 0; i = h264.indexOf('000001', i + 3, 'hex')) {
    if ((h264[i + 3] & 0x1f) === SPS) start = i + 4;
  }
  if (start < 0) return 0;
  // 00 00 03 stands for 00 00 in the stream. The fields needed here are in the first bytes.
  const bytes: number[] = [];
  for (let i = start; i < Math.min(h264.length, start + 200); i++) {
    if (!(h264[i] === 3 && h264[i - 1] === 0 && h264[i - 2] === 0)) bytes.push(h264[i]);
  }
  let at = 0;
  const bit = () => {
    if (at >= bytes.length * 8) throw new RangeError('SPS too short');
    return (bytes[at >> 3] >> (7 - (at++ & 7))) & 1;
  };
  const bits = (n: number) => Array.from({ length: n }, bit).reduce((v, b) => v * 2 + b, 0);
  /** Exp-Golomb. */
  const ue = () => {
    let zeros = 0;
    while (!bit()) zeros++;
    return 2 ** zeros - 1 + bits(zeros);
  };
  const se = () => {
    const v = ue();
    return v % 2 ? (v + 1) / 2 : -v / 2;
  };
  try {
    const profile = bits(8);
    bits(16); // constraints and level
    ue();
    if (HIGH_PROFILES.includes(profile)) {
      const chroma = ue();
      if (chroma === 3) bit();
      ue();
      ue();
      bit();
      if (bit()) {
        for (let list = 0; list < (chroma === 3 ? 12 : 8); list++) {
          if (!bit()) continue;
          for (let j = 0, last = 8, next = 8; j < (list < 6 ? 16 : 64); j++) {
            if (next) next = (last + se() + 256) % 256;
            if (next) last = next;
          }
        }
      }
    }
    ue();
    const order = ue();
    if (order === 0) ue();
    else if (order === 1) {
      bit();
      se();
      se();
      for (let n = ue(); n > 0; n--) se();
    }
    ue();
    bit();
    return (ue() + 1) * 16;
  } catch (e) {
    if (e instanceof RangeError) return 0;
    throw e;
  }
}
