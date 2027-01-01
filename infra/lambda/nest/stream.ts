import { RTCPeerConnection, useAbsSendTime, useH264, useNACK, useOPUS, usePLI, useREMB, useSdesMid, useTransportWideCC, useTWCC } from 'werift';
import { bestKeyframe, type VideoPacket } from './h264';

/**
 * Nest starts at 640x360 and goes up to 1080p after a while: mostly within seconds, but not always. So watch for the
 * first time, and then on until there is a whole picture at full width, or the second time is up.
 */
const MIN_MS = 12_000;
const MAX_MS = 35_000;
const FULL_WIDTH = 1920;
const FIRST_PACKET_MS = 25_000;
const KEYFRAME_EVERY_MS = 2_000;
const MAX_PACKETS = 30_000;

/** Nest refuses the whole offer over the capitals werift writes here. */
export const nestOffer = (sdp: string): string => sdp.replace(/ OPUS\/48000/g, ' opus/48000');

/** Watches a camera for some seconds and returns the best keyframe (H.264). `exchange` trades our offer for its answer. */
export async function recordKeyframe(exchange: (offerSdp: string) => Promise<string>): Promise<Buffer> {
  const pc = new RTCPeerConnection({
    bundlePolicy: 'max-bundle',
    // Without bandwidth feedback (TWCC) the picture stays at 640x360.
    codecs: { audio: [useOPUS()], video: [useH264({ rtcpFeedback: [useNACK(), usePLI(), useREMB(), useTWCC()] })] },
    headerExtensions: { audio: [useSdesMid()], video: [useSdesMid(), useAbsSendTime(), useTransportWideCC()] },
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    // In Lambda the only network address is a link-local one, which werift leaves out by default.
    iceUseLinkLocalAddress: true,
  });
  const packets: VideoPacket[] = [];
  let waiting: NodeJS.Timeout | undefined;
  let asking: NodeJS.Timeout | undefined;
  try {
    // Nest wants exactly this order: audio, video, data.
    pc.addTransceiver('audio', { direction: 'recvonly' });
    const video = pc.addTransceiver('video', { direction: 'recvonly' });
    pc.createDataChannel('data');
    const started = new Promise<void>((resolve, reject) => {
      video.onTrack.subscribe((track) => {
        track.onReceiveRtp.subscribe(({ header, payload }) => {
          if (!packets.length) {
            const ask = () => void video.receiver.sendRtcpPLI(header.ssrc).catch(() => undefined);
            ask();
            asking = setInterval(ask, KEYFRAME_EVERY_MS);
            resolve();
          }
          if (packets.length < MAX_PACKETS) packets.push({ sequenceNumber: header.sequenceNumber, timestamp: header.timestamp, marker: header.marker, payload: Buffer.from(payload) });
        });
      });
      waiting = setTimeout(() => reject(new Error(`No video from the camera (connection ${pc.connectionState}, ice ${pc.iceConnectionState})`)), FIRST_PACKET_MS);
    });
    started.catch(() => undefined); // reported below, or hidden by an earlier failure
    await pc.setLocalDescription(await pc.createOffer());
    await pc.setRemoteDescription({ type: 'answer', sdp: await exchange(nestOffer(pc.localDescription!.sdp)) });
    await started;
    const from = Date.now();
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    await pause(MIN_MS);
    let best = bestKeyframe(packets);
    while ((best?.width ?? 0) < FULL_WIDTH && Date.now() - from < MAX_MS) {
      await pause(1_000);
      best = bestKeyframe(packets);
    }
    console.log('video', JSON.stringify({ seconds: Math.round((Date.now() - from) / 1000), packets: packets.length, width: best?.width ?? 0 }));
    if (!best) throw new Error(`No whole picture in ${packets.length} video packets`);
    return best.data;
  } finally {
    clearTimeout(waiting);
    clearInterval(asking);
    await pc.close();
  }
}
