import type { AspectRatioMode, RotationCorrection } from '../settings.js'
import { HomebridgePluginUiServer } from '@homebridge/plugin-ui-utils'
import { spawn } from 'node:child_process'

import { discoverChannels, scanNetwork, detectLikelyRotation } from '../onvifDiscovery.js'
import { buildCorrectionFilter } from '../rotationFilter.js'
import { ffmpegPathString } from '../settings.js'

interface DiscoverPayload {
  host: string
  port: number
  username: string
  password: string
}

interface PreviewPayload {
  host: string
  port: number
  username: string
  password: string
  channelToken: string
  stream: 'sub' | 'main'
  rotation: RotationCorrection
  aspectRatioMode: AspectRatioMode
}

// Minimal Logger-shaped adapter so discoverChannels() can log to the UI server's console
// without needing the full homebridge Logging instance this runs outside of.
const consoleLogger = {
  info: (msg: string) => console.log(msg),
  warn: (msg: string) => console.warn(msg),
  error: (msg: string) => console.error(msg),
  debug: () => {},
  success: (msg: string) => console.log(msg),
} as any

// Grabs a single corrected frame as a JPEG so the settings page can show a live preview before the
// user commits to a rotation/aspect-ratio choice - same filter fragment platform.ts would apply to
// the real stream, just run once against a still image instead of the continuous pipeline.
function capturePreviewFrame(uri: string, filter: string | undefined, timeoutMs = 10000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const args = ['-rtsp_transport', 'tcp', '-i', uri, '-frames:v', '1']
    if (filter) args.push('-filter:v', filter)
    args.push('-f', 'image2', '-vcodec', 'mjpeg', 'pipe:1')

    const proc = spawn(ffmpegPathString, args)
    const chunks: Buffer[] = []
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      proc.kill('SIGKILL')
      if (!settled) {
        settled = true
        reject(new Error('Timed out capturing preview frame'))
      }
    }, timeoutMs)

    proc.stdout.on('data', (chunk) => chunks.push(chunk))
    proc.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    proc.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const image = Buffer.concat(chunks)
      if (image.length === 0) {
        reject(new Error(`ffmpeg produced no frame (exit ${code}): ${stderr.slice(-500)}`))
      } else {
        resolve(image)
      }
    })
    proc.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
  })
}

class PluginUiServer extends HomebridgePluginUiServer {
  constructor() {
    super()

    this.onRequest('/discover', async (payload: DiscoverPayload) => {
      const channels = await discoverChannels(consoleLogger, {
        host: payload.host,
        port: payload.port,
        username: payload.username,
        password: payload.password,
      })
      // Dimension-mismatch rotation detection is a real (if brief) RTSP probe per stream - run it
      // here, only on an explicit "Discover Cameras" click, not from platform.ts's boot-time path.
      // Best-effort: a probe failure just means no badge shows, never blocks the camera list.
      const channelsWithRotation = await Promise.all(channels.map(async (c) => ({
        ...c,
        subLikelyRotated: await detectLikelyRotation(c.sub).catch(() => false),
        mainLikelyRotated: c.main ? await detectLikelyRotation(c.main).catch(() => false) : false,
      })))
      // Strip stream URIs (contain credentials) before sending to the browser - the settings
      // page only needs channelToken/name/resolution/codec(/likelyRotated) to build the camera list.
      return channelsWithRotation.map(c => ({
        sourceHost: c.sourceHost,
        sourcePort: c.sourcePort,
        channelToken: c.channelToken,
        name: c.name,
        sub: { resolution: c.sub.resolution, codec: c.sub.codec, likelyRotated: c.subLikelyRotated },
        main: c.main ? { resolution: c.main.resolution, codec: c.main.codec, likelyRotated: c.mainLikelyRotated } : undefined,
      }))
    })

    this.onRequest('/scanNetwork', async () => {
      return scanNetwork(consoleLogger)
    })

    this.onRequest('/preview', async (payload: PreviewPayload) => {
      // No credentials/URIs are persisted server-side between requests (matches /discover's
      // stateless design), so re-run discovery to get a fresh, credentialed stream URI rather
      // than trying to cache one from a prior /discover call.
      const channels = await discoverChannels(consoleLogger, {
        host: payload.host,
        port: payload.port,
        username: payload.username,
        password: payload.password,
      })
      const channel = channels.find(c => c.channelToken === payload.channelToken)
      if (!channel) throw new Error(`Channel ${payload.channelToken} not found`)
      const stream = payload.stream === 'main' ? channel.main : channel.sub
      if (!stream) throw new Error(`No ${payload.stream} stream available for this channel`)

      const filter = buildCorrectionFilter(payload.rotation, payload.aspectRatioMode)
      const jpeg = await capturePreviewFrame(stream.uri, filter)
      return { image: jpeg.toString('base64') }
    })

    this.ready()
  }
}

function startPluginUiServer(): PluginUiServer {
  return new PluginUiServer()
}

startPluginUiServer()
