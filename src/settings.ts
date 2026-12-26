import type { ChildProcess } from 'child_process';
import type { PlatformIdentifier, PlatformName, SRTPCryptoSuites } from 'homebridge';
import type { Server, Socket } from 'net';
import { defaultFfmpegPath } from '@homebridge/camera-utils'
import { readFileSync } from 'fs';
import { Type } from 'pick-port';

export const PLUGIN_NAME = 'homebridge-camera-onvif';

export const PLATFORM_NAME = 'Camera-ONVIF';

export const ffmpegPathString = defaultFfmpegPath as unknown as string

export const defaultPrebufferDuration = 15000

export const PREBUFFER_LENGTH = 4000
export const FRAGMENTS_LENGTH = 4000

// How often to re-issue PullMessages against the ONVIF Events service.
// Reolink's subscription terminationTime was observed at ~2 minutes in testing;
// pulling well inside that window keeps the subscription alive without a separate renew call.
export const EVENT_PULL_INTERVAL_MS = 5000
export const EVENT_PULL_TIMEOUT_MS = 8000
// Retry delay after a failed PullPoint subscription or pull. A recoverable SOAP fault (the device
// expired/dropped the subscription, common on Reolink NVRs) is refreshed at this fixed delay; an
// unknown failure backs off exponentially up to EVENT_PULL_RETRY_MAX_MS so an offline device isn't
// hammered every 5 seconds forever.
export const EVENT_PULL_RETRY_MS = 5000
export const EVENT_PULL_RETRY_MAX_MS = 60000

// 'auto': back off on unknown ONVIF event errors (see EVENT_PULL_RETRY_MAX_MS), refresh recoverable
// faults immediately. 'fixed': always retry every EVENT_PULL_RETRY_MS - useful when debugging a
// device's event service.
export type EventRetryMode = 'auto' | 'fixed'

// One ONVIF-capable device: either an NVR (contributes many channels) or a standalone camera
// (contributes one). Each source has its own independent ONVIF connection and Events subscription.
export interface OnvifSource {
  host: string
  port?: number // ONVIF service port, Reolink default 8000
  username: string
  password: string
  // Set to false to skip the PullPoint event subscription for this device entirely (no motion
  // triggers from ONVIF events; the manual-test switch/HTTP endpoint still work). Useful for
  // devices whose event service is broken or too chatty - they otherwise produce a subscription
  // refresh every few minutes.
  events?: boolean
  eventRetryMode?: EventRetryMode
}

// A 90/180-degree fix for streams that are genuinely encoded rotated at the bitstream level (seen
// on Reolink Duo 3V PoE main streams - not a rotation *hint* ffmpeg could auto-apply, the actual
// pixels are transposed). 'none' is the overwhelmingly common case. Tracked per-stream (sub/main),
// not per-camera, since the same camera's two streams can need different corrections (only one
// was affected on the cameras that surfaced this).
export type RotationCorrection = 'none' | '90cw' | '90ccw' | '180'

// How to reconcile a stream's real aspect ratio with HomeKit's standard 16:9/4:3 resolution set.
// 'off': no correction (default) - fine for cameras already close to 16:9.
// 'pad': add black bars (letterbox/pillarbox) so the encoded frame matches the negotiated 16:9
// resolution exactly - keeps every camera looking uniformly 16:9 in the Home app grid, at the cost
// of visible bars.
// 'native': don't force 16:9 at all - declare HomeKit-negotiable resolutions that already match the
// stream's real aspect ratio (see streamingDelegate.ts's buildResolutionList), so ffmpeg's
// aspect-preserving scale-to-fit lands exactly on the negotiated frame with no bars and no crop.
// This is also what 'pad' was working around: scaling a source whose aspect ratio is far from 16:9
// into a 16:9 box undershoots one dimension (e.g. a 3.56:1 source scaled to fit 1280x720 produces
// 1280x360, not 1280x720) - 'native' avoids the mismatch structurally instead of papering over it.
export type AspectRatioMode = 'off' | 'pad' | 'native'
export type LiveAudioCodec = 'opus' | 'aac_eld'

// Settings that can be set once in `defaults` (applies to every camera) and overridden per-camera.
// A camera's own value always wins; falls back to `defaults`, then a built-in default in platform.ts.
// Grouped into "UI-exposed" (the settings page's per-camera Advanced panel / platform Defaults
// section) and "JSON-only" (still fully applied by the plugin - just no custom-UI widget, since
// they're rarer/more raw; edit config.json directly, or use the schema-form fallback, for these).
export interface AdvancedStreamSettings {
  // --- UI-exposed ---
  // Which ONVIF stream profile to use for live view. Sub is lower-resolution/bitrate and is the
  // safer default - HomeKit never negotiates above 1080p live view anyway, and the continuous
  // HKSV prebuffer process runs 24/7, so main-stream bandwidth/CPU cost is constant, not
  // just-in-time. Live view and recording both transcode to H.264 downstream regardless of
  // source codec, so main streams that are H.265 (common on 4K+ cameras) still work - just heavier.
  streamQuality?: 'main' | 'sub'
  // Which stream HKSV recording uses. 'same' (default) reuses streamQuality's choice; independently
  // selectable so e.g. live view can stay on sub (snappy) while saved recordings use main (quality).
  recordingStreamQuality?: 'main' | 'sub' | 'same'
  vcodec?: string // e.g. libx264 (default), copy, h264_videotoolbox, h264_omx - hardware accel if available
  maxWidth?: number
  maxHeight?: number
  maxFPS?: number
  maxBitrate?: number // kbit/s
  debug?: boolean // ffmpeg stderr logging to the Homebridge log
  motionTimeout?: number // seconds before MotionDetected auto-clears after a trigger
  prebufferDuration?: number // seconds of rolling pre-event footage HKSV keeps in memory
  // HomeKit Secure Video. Off saves the continuous prebuffer's CPU/bandwidth cost for cameras
  // where recording isn't wanted.
  recording?: boolean
  audio?: boolean
  // Per-stream rotation/aspect-ratio correction (see RotationCorrection). Applies to whichever
  // physical stream (sub/main) is in use for a given purpose (live view via streamQuality,
  // recording via recordingStreamQuality) - tracked per-stream so switching which stream a camera
  // uses doesn't silently carry over (or lose) a correction that stream doesn't need.
  subRotation?: RotationCorrection
  subAspectRatioMode?: AspectRatioMode
  mainRotation?: RotationCorrection
  mainAspectRatioMode?: AspectRatioMode
  // --- JSON-only (no settings-page widget; still read and applied) ---
  rtspTransport?: 'tcp' | 'udp' | 'http'
  analyzeDuration?: number // microseconds, ffmpeg -analyzeduration
  probeSize?: number // bytes, ffmpeg -probesize
  encoderOptions?: string // raw ffmpeg encoder flags, e.g. "-preset ultrafast -tune zerolatency"
  videoFilter?: string // comma-delimited ffmpeg video filters
  packetSize?: number // must be a multiple of 188; lower if audio/video is choppy
  // HomeKit live-view audio. Opus is the default because HomeKit is sensitive to live-audio packet
  // duration; the Opus encoder can honor the requested packet_time directly.
  liveAudioCodec?: LiveAudioCodec
  mapvideo?: string // ffmpeg -map for the video stream
  mapaudio?: string // ffmpeg -map for the audio stream
}

export interface OnvifPlatformConfig {
  platform: PlatformName | PlatformIdentifier
  name?: string
  videoProcessor?: string
  sources?: Array<OnvifSource>
  // Applied to every camera unless overridden by that camera's own entry in `cameras`.
  defaults?: AdvancedStreamSettings
  // Cameras confirmed via the settings page's "Discover Cameras" button (or hand-edited).
  // channelToken is the ONVIF video source token (e.g. "000" = channel 0) - NOT globally unique,
  // only unique within its own source, since two separate standalone cameras can both report
  // "000" for their one channel. sourceHost/sourcePort identify which source this camera came
  // from. If a discovered channel has no matching entry here, the plugin falls back to the
  // profile name reported by the device rather than skipping it.
  cameras?: Array<{
    sourceHost: string
    sourcePort: number
    channelToken: string
    name: string
    // Optional stable suffix that deliberately creates a new HomeKit accessory identity for this
    // camera. Use only when Apple Home has retained broken state for an otherwise unchanged source.
    homekitId?: string
  } & AdvancedStreamSettings>
  porthttp?: number // kept as a manual-test fallback alongside ONVIF eventing
  localhttp?: boolean
  // Required when exposing the manual motion endpoint beyond localhost.
  httpAuthToken?: string
}

// Per-camera config synthesized at runtime from ONVIF discovery - same shape the
// reused streamingDelegate/recordingDelegate/prebuffer code already expects.
export interface CameraConfig {
  name?: string
  manufacturer?: string
  model?: string
  serialNumber?: string
  firmwareRevision?: string
  motion?: boolean
  doorbell?: boolean
  switches?: boolean
  motionTimeout?: number
  motionDoorbell?: boolean
  videoConfig?: VideoConfig
}

export interface VideoConfig {
  source?: string
  // Separate ffmpeg input for HKSV recording, e.g. to record from the main stream while live
  // view uses sub. Falls back to `source` when unset (recordingDelegate.ts change, not upstream).
  recordingSource?: string
  // How many seconds of rolling pre-event footage HKSV keeps in memory (prebuffer.ts change,
  // not upstream - the ffmpeg plugin hardcodes this at 15s).
  prebufferDuration?: number
  stillImageSource?: string
  returnAudioTarget?: string
  maxStreams?: number
  maxWidth?: number
  maxHeight?: number
  maxFPS?: number
  maxBitrate?: number
  forceMax?: boolean
  vcodec?: string
  packetSize?: number
  liveAudioCodec?: LiveAudioCodec
  videoFilter?: string
  // Separate video filter for HKSV recording, e.g. when recordingSource points at a different
  // physical stream than live view and that stream needs a different rotation correction. Falls
  // back to videoFilter when unset (recordingDelegate.ts change, not upstream).
  recordingVideoFilter?: string
  // Set (width/height) when aspectRatioMode is 'native' for the resolved live-view/recording
  // stream - tells streamingDelegate.ts to declare HomeKit resolutions matching this ratio instead
  // of the standard 16:9/4:3 list. recordingAspectRatio falls back to videoAspectRatio when unset,
  // same convention as recordingVideoFilter (streamingDelegate.ts/platform.ts change, not upstream).
  videoAspectRatio?: number
  recordingAspectRatio?: number
  encoderOptions?: string
  mapvideo?: string
  mapaudio?: string
  audio?: boolean
  debug?: boolean
  debugReturn?: boolean
  recording?: boolean
  prebuffer?: boolean
}

export interface AutomationReturn {
  error: boolean
  message: string
  cooldownActive?: boolean
}

export interface FfmpegProgress {
  frame: number
  fps: number
  stream_q: number
  bitrate: number
  total_size: number
  out_time_us: number
  out_time: string
  dup_frames: number
  drop_frames: number
  speed: number
  progress: string
}
export interface PrebufferFmp4 {
  atom: MP4Atom
  time: number
}

export interface Mp4Session {
  server: Server
  process: ChildProcess
}

export interface SessionInfo {
  address: string // address of the HAP controller
  ipv6: boolean

  videoPort: number
  videoReturnPort: number
  videoCryptoSuite: SRTPCryptoSuites // should be saved if multiple suites are supported
  videoSRTP: Buffer // key and salt concatenated
  videoSSRC: number // rtp synchronisation source

  audioPort: number
  audioReturnPort: number
  audioCryptoSuite: SRTPCryptoSuites
  audioSRTP: Buffer
  audioSSRC: number
}

export interface ResolutionInfo {
  width: number
  height: number
  videoFilter?: string
  snapFilter?: string
  resizeFilter?: string
}

export interface MP4Atom {
  header: Buffer
  length: number
  type: string
  data: Buffer
}

export interface FFMpegFragmentedMP4Session {
  socket: Socket
  cp: ChildProcess
  generator: AsyncGenerator<MP4Atom>
}

export interface PickPortOptions {
  type: Type;
  ip?: string;
  minPort?: number;
  maxPort?: number;
  reserveTimeout?: number;
}

export function getVersion() {
  const json = JSON.parse(
    readFileSync(
      new URL('../package.json', import.meta.url),
      'utf-8'
    )
  )
  const version = json.version
  return version
}
