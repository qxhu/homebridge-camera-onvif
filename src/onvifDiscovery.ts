import type { Logger } from './logger.js'
import type { OnvifSource } from './settings.js'

import { spawn } from 'node:child_process'
import { ffmpegPathString } from './settings.js'

// The `onvif` package is CommonJS with no types; import the whole module object
// via the default-import CJS/ESM interop rather than require() (unavailable under "type": "module").
import onvifPkg from 'onvif'
const { Cam, Discovery } = onvifPkg as any

export interface ScannedDevice {
  host: string
  port: number
  xaddr: string
}

// WS-Discovery (multicast UDP probe on the local network segment) - finds ONVIF devices without
// needing to know their IP in advance. Not universally reliable: some NVRs/cameras have this
// disabled by default (security default), and multicast can be blocked by network config. Falls
// back gracefully to an empty list rather than throwing - the settings page still has manual
// host entry as the primary path.
export function scanNetwork(log: Logger, timeoutMs = 6000): Promise<ScannedDevice[]> {
  return new Promise((resolve) => {
    const found = new Map<string, ScannedDevice>()
    Discovery.probe({ timeout: timeoutMs, resolve: false }, (err: Error, devices: any[]) => {
      if (err) {
        log.warn(`ONVIF network scan error: ${err.message || err}`)
        resolve([])
        return
      }
      for (const d of devices) {
        const xaddr: string | undefined = d?.probeMatches?.probeMatch?.XAddrs
        if (!xaddr) continue
        try {
          const url = new URL(xaddr)
          const key = `${url.hostname}:${url.port || 80}`
          if (!found.has(key)) {
            found.set(key, { host: url.hostname, port: Number(url.port) || 80, xaddr })
          }
        } catch {
          // Malformed XAddrs from a non-conforming device - skip it rather than fail the whole scan.
        }
      }
      resolve([...found.values()])
    })
  })
}

export interface StreamInfo {
  uri: string
  resolution: { width: number, height: number }
  codec: string
}

export interface DeviceInformation {
  manufacturer?: string
  model?: string
  firmwareRevision?: string
  serialNumber?: string
}

// Compares ONVIF's declared resolution against the stream's actual encoded dimensions by briefly
// connecting with ffmpeg and reading its input-analysis log line ("Stream #0:0: Video: ..., WxH")
// - no output is configured, so ffmpeg errors out right after printing it, which is enough. This
// is the only reliable check: cameras with a bitstream-level rotation quirk (seen on Reolink Duo 3V
// PoE main streams) report landscape metadata for pixels that actually decode portrait, or vice
// versa - ONVIF's own metadata is exactly the thing that's wrong here, so it can't be trusted as
// the source of truth. Only catches 90/270-style flips (landscape/portrait polarity changes) - a
// 180-degree rotation keeps the same dimensions and needs the visual preview (Tier 3) instead.
function probeActualDimensions(uri: string, timeoutMs = 8000): Promise<{ width: number, height: number } | undefined> {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegPathString, ['-rtsp_transport', 'tcp', '-analyzeduration', '2000000', '-probesize', '2000000', '-i', uri])
    let stderr = ''
    let settled = false
    const finish = (result: { width: number, height: number } | undefined) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      proc.kill('SIGKILL')
      finish(undefined)
    }, timeoutMs)

    proc.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    proc.on('close', () => {
      const match = stderr.match(/Video:.*?(\d{2,5})x(\d{2,5})/)
      finish(match ? { width: Number.parseInt(match[1], 10), height: Number.parseInt(match[2], 10) } : undefined)
    })
    proc.on('error', () => finish(undefined))
  })
}

// Best-effort: probe failures (network hiccup, camera that doesn't like a bare -i with no output)
// just skip the flag rather than blocking discovery - this only feeds a UI suggestion (Tier 2),
// never a hard requirement, and is never called from the production accessory-setup path in
// platform.ts (which stays fast and probe-free) - only from the settings UI's discovery flow.
export async function detectLikelyRotation(stream: StreamInfo): Promise<boolean> {
  const actual = await probeActualDimensions(stream.uri)
  if (!actual || !stream.resolution.width || !stream.resolution.height) return false
  const declaredIsLandscape = stream.resolution.width >= stream.resolution.height
  const actualIsLandscape = actual.width >= actual.height
  return declaredIsLandscape !== actualIsLandscape
}

export interface DiscoveredChannel {
  // Which ONVIF device this channel came from. Needed because channelToken alone isn't globally
  // unique - two separate standalone cameras can both report "000" for their one channel.
  sourceHost: string
  sourcePort: number
  deviceInformation: DeviceInformation
  // ONVIF video source token, e.g. "000" - this is what event `source` fields reference,
  // scoped to sourceHost/sourcePort.
  channelToken: string
  name: string
  main?: StreamInfo
  sub: StreamInfo
}

interface OnvifProfile {
  name: string
  $: { token: string | number }
  videoEncoderConfiguration?: { resolution?: { width: number, height: number }, encoding?: string }
}

// Same leading-zero coercion issue as channel tokens - normalize before passing back to the SOAP client.
function profileTokenString(token: string | number): string {
  return String(token).padStart(3, '0')
}

function channelTokenFromProfileToken(rawProfileToken: string | number): string {
  // The XML parser coerces tokens without a leading zero (e.g. "100", "101" for channel 10)
  // into JS numbers, while "000"/"061"/etc. stay strings - normalize before string ops.
  const profileToken = String(rawProfileToken).padStart(3, '0')
  // Reolink convention: profile token is a 2-digit zero-indexed channel number + 1-digit
  // stream-type suffix (0=main, 1=sub) - e.g. "061" -> channel 06 (=6), sub-stream; "100" -> channel 10, main.
  // Verified against live ONVIF events, which report the plain zero-indexed channel number
  // zero-padded to 3 digits (e.g. "006", "010") - NOT a channel*10 scheme as first assumed.
  const channelNum = Number.parseInt(profileToken.slice(0, -1), 10)
  return String(channelNum).padStart(3, '0')
}

function isSubStream(profile: OnvifProfile): boolean {
  return /sub/i.test(profile.name)
}

export async function discoverChannels(log: Logger, source: OnvifSource): Promise<DiscoveredChannel[]> {
  const port = source.port ?? 8000
  const cam: any = await new Promise((resolve, reject) => {
    const c = new Cam({
      hostname: source.host,
      username: source.username,
      password: source.password,
      port,
      timeout: 15000,
    }, (err: Error) => (err ? reject(err) : resolve(c)))
  })

  log.info(`ONVIF connected to ${source.host}:${port}, ${cam.profiles.length} profiles found`)

  // GetDeviceInformation describes the physical NVR/camera once for all of its channels. A few
  // ONVIF implementations omit this optional endpoint, so keep channel discovery functional and
  // fall back to source/channel metadata in platform.ts when it is unavailable.
  const deviceInformation: DeviceInformation = await new Promise(resolve => {
    cam.getDeviceInformation((err: Error | null, info: any) => {
      if (err || !info) {
        if (err) log.debug(`ONVIF device metadata unavailable for ${source.host}:${port}: ${err.message || err}`)
        resolve({})
        return
      }
      resolve({
        manufacturer: info.manufacturer ?? info.Manufacturer,
        model: info.model ?? info.Model,
        firmwareRevision: info.firmwareVersion ?? info.FirmwareVersion,
        serialNumber: info.serialNumber ?? info.SerialNumber,
      })
    })
  })

  // ONVIF's GetStreamUri returns a bare RTSP URL with no credentials - ONVIF's own SOAP layer
  // authenticates separately (WS-Security) from the plain RTSP the stream itself is served over,
  // which needs its own Basic/Digest auth via the URL. Without this, ffmpeg gets a 401 from the
  // RTSP server on every connection (live view, snapshot, recording - anything using this URI).
  const withCredentials = (uri: string): string =>
    uri.replace('rtsp://', `rtsp://${encodeURIComponent(source.username)}:${encodeURIComponent(source.password)}@`)

  const getStreamUri = (profileToken: string): Promise<string> =>
    new Promise((resolve, reject) => {
      cam.getStreamUri({ protocol: 'RTSP', profileToken }, (err: Error, stream: { uri: string }) => {
        if (err) reject(err)
        else resolve(withCredentials(stream.uri))
      })
    })

  // Group profiles by channel token.
  const byChannel = new Map<string, { main?: OnvifProfile, sub?: OnvifProfile }>()
  for (const profile of cam.profiles as OnvifProfile[]) {
    const channelToken = channelTokenFromProfileToken(profile.$.token)
    const entry = byChannel.get(channelToken) ?? {}
    if (isSubStream(profile)) entry.sub = profile
    else entry.main = profile
    byChannel.set(channelToken, entry)
  }

  const channels: DiscoveredChannel[] = []
  for (const [channelToken, { main, sub }] of byChannel) {
    if (!sub) {
      log.warn(`Channel ${channelToken} has no sub-stream profile, skipping`, )
      continue
    }
    const [mainStreamUri, subStreamUri] = await Promise.all([
      main ? getStreamUri(profileTokenString(main.$.token)) : Promise.resolve(''),
      getStreamUri(profileTokenString(sub.$.token)),
    ])

    const cleanedName = sub.name.replace(/_?SubStream/i, '').replace(/Profile\d+_?/i, '')
    const name = cleanedName || `Channel ${channelToken}`

    channels.push({
      sourceHost: source.host,
      sourcePort: port,
      deviceInformation,
      channelToken,
      name,
      main: main
        ? {
            uri: mainStreamUri,
            resolution: main.videoEncoderConfiguration?.resolution ?? { width: 0, height: 0 },
            codec: main.videoEncoderConfiguration?.encoding ?? 'unknown',
          }
        : undefined,
      sub: {
        uri: subStreamUri,
        resolution: sub.videoEncoderConfiguration?.resolution ?? { width: 0, height: 0 },
        codec: sub.videoEncoderConfiguration?.encoding ?? 'unknown',
      },
    })
  }

  return channels
}
