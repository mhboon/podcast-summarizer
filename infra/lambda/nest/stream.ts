import { RTCPeerConnection, useAbsSendTime, useH264, useNACK, useOPUS, usePLI, useREMB, useSdesMid, useTransportWideCC, useTWCC } from 'werift';
import { lastKeyframe, type VideoPacket } from './h264';

/** Nest starts at 640x360 and goes up to 1080p after a few seconds. */
const RECORD_MS = 12_000;
const FIRST_PACKET_MS = 25_000;
const KEYFRAME_EVERY_MS = 2_000;
const MAX_PACKETS = 30_000;

/** Nest refuses the whole offer over the capitals werift writes here. */
export const nestOffer = (sdp: string): string => sdp.replace(/ OPUS\/48000/g, ' opus/48000');

/** Watches a camera for some seconds and returns the last good keyframe (H.264). `exchange` trades our offer for its answer. */
export async function recordKeyframe(exchange: (offerSdp: string) => Promise<string>, recordMs = RECORD_MS): Promise<Buffer> {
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
    await new Promise((resolve) => setTimeout(resolve, recordMs));
  } finally {
    clearTimeout(waiting);
    clearInterval(asking);
    await pc.close();
  }
  const picture = lastKeyframe(packets);
  if (!picture) throw new Error(`No whole picture in ${packets.length} video packets`);
  return picture;
}
