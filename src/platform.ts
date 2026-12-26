import type { API, CharacteristicSetCallback, CharacteristicValue, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge'

import type { AdvancedStreamSettings, AutomationReturn, CameraConfig, OnvifPlatformConfig } from './settings.js'
import type { DiscoveredChannel, StreamInfo } from './onvifDiscovery.js'

import http from 'node:http'
import { timingSafeEqual } from 'node:crypto'

import { APIEvent, CharacteristicEventTypes, PlatformAccessoryEvent } from 'homebridge'

import { Logger } from './logger.js'
import { StreamingDelegate } from './streamingDelegate.js'
import { discoverChannels } from './onvifDiscovery.js'
import { OnvifEventWatcher, MotionEvent } from './onvifEvents.js'
import { PLUGIN_NAME, PLATFORM_NAME, getVersion } from './settings.js'
import { buildCorrectionFilter } from './rotationFilter.js'

const version = getVersion()

// Composite key for a channel, since channelToken alone isn't unique across sources
// (two separate standalone cameras can both report "000" for their one channel).
function channelKey(sourceHost: string, sourcePort: number, channelToken: string): string {
  return `${sourceHost}:${sourcePort}#${channelToken}`
}

export class OnvifPlatform implements DynamicPlatformPlugin {
  private readonly log: Logger
  private readonly api: API
  private readonly config: OnvifPlatformConfig
  private readonly cameraConfigs: Map<string, CameraConfig> = new Map()
  // channelKey(sourceHost, sourcePort, channelToken) -> accessory UUID, populated once discovery completes
  private readonly channelToUuid: Map<string, string> = new Map()
  private readonly cachedAccessories: Array<PlatformAccessory> = []
  private readonly accessories: Array<PlatformAccessory> = []
  private readonly motionTimers: Map<string, NodeJS.Timeout> = new Map()
  private readonly eventWatchers: Array<OnvifEventWatcher> = []

  constructor(log: Logging, config: PlatformConfig, api: API) {
    this.log = new Logger(log)
    this.api = api
    this.config = config as OnvifPlatformConfig

    if (!this.config.sources?.length) {
      this.log.error('At least one entry in "sources" (host/username/password) is required in config.json for this platform.')
    }

    // Discovery is async (network calls to each source), so accessory setup can't
    // happen here like the static-config ffmpeg plugin does - it happens in
    // didFinishLaunching() once discovery resolves. configureAccessory() may
    // fire before that; cached accessories are just stashed until then.
    api.on(APIEvent.DID_FINISH_LAUNCHING, this.didFinishLaunching.bind(this))
    api.on(APIEvent.SHUTDOWN, () => {
      for (const watcher of this.eventWatchers) watcher.stop()
    })
  }

  setupAccessory(accessory: PlatformAccessory, cameraConfig: CameraConfig): void {
    accessory.on(PlatformAccessoryEvent.IDENTIFY, () => {
      this.log.info('Identify requested.', accessory.displayName)
    })

    const accInfo = accessory.getService(this.api.hap.Service.AccessoryInformation)
    if (accInfo) {
      accInfo.setCharacteristic(this.api.hap.Characteristic.Manufacturer, cameraConfig.manufacturer || 'Homebridge')
      accInfo.setCharacteristic(this.api.hap.Characteristic.Model, cameraConfig.model || 'Camera ONVIF')
      accInfo.setCharacteristic(this.api.hap.Characteristic.SerialNumber, cameraConfig.serialNumber || 'SerialNumber')
      accInfo.setCharacteristic(this.api.hap.Characteristic.FirmwareRevision, cameraConfig.firmwareRevision || version)
    }

    const motionSensor = accessory.getService(this.api.hap.Service.MotionSensor)
    const motionTrigger = accessory.getServiceById(this.api.hap.Service.Switch, 'MotionTrigger')
    if (motionSensor) accessory.removeService(motionSensor)
    if (motionTrigger) accessory.removeService(motionTrigger)

    const delegate = new StreamingDelegate(this.log, cameraConfig, this.api, this.api.hap, accessory, this.config.videoProcessor)
    accessory.configureController(delegate.controller)

    if (cameraConfig.videoConfig?.prebuffer) {
      this.log.debug('Start prebuffering...', cameraConfig.name)
      delegate.recordingDelegate?.startPreBuffer()
    }

    // add motion sensor after accessory.configureController. Secure Video creates its own linked motion service.
    // Always on for this plugin - ONVIF eventing drives it, there's no per-camera opt-out today.
    const newMotionSensor = new this.api.hap.Service.MotionSensor(cameraConfig.name)
    if (!accessory.getService(this.api.hap.Service.MotionSensor)) {
      accessory.addService(newMotionSensor)
    }
    // Manual-test switch, same convention as homebridge-camera-ffmpeg, alongside real ONVIF events.
    const trigger = new this.api.hap.Service.Switch(`${cameraConfig.name} Motion Trigger`, 'MotionTrigger')
    trigger.getCharacteristic(this.api.hap.Characteristic.On)
      .on(CharacteristicEventTypes.SET, (state: CharacteristicValue, callback: CharacteristicSetCallback) => {
        this.motionHandler(accessory, state as boolean)
        callback()
      })
    accessory.addService(trigger)
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info('Loaded cached accessory (pending ONVIF discovery)...', accessory.displayName)
    this.cachedAccessories.push(accessory)
  }

  private motionHandler(accessory: PlatformAccessory, active: boolean, minimumTimeout = 0): AutomationReturn {
    const motionSensor = accessory.getService(this.api.hap.Service.MotionSensor)
    if (!motionSensor) {
      return { error: true, message: 'Motion is not enabled for this camera.' }
    }
    this.log.debug(`Switch motion detect ${active ? 'on.' : 'off.'}`, accessory.displayName)
    const timeout = this.motionTimers.get(accessory.UUID)
    if (timeout) {
      clearTimeout(timeout)
      this.motionTimers.delete(accessory.UUID)
    }
    const motionTrigger = accessory.getServiceById(this.api.hap.Service.Switch, 'MotionTrigger')
    if (active) {
      motionSensor.updateCharacteristic(this.api.hap.Characteristic.MotionDetected, true)
      motionTrigger?.updateCharacteristic(this.api.hap.Characteristic.On, true)
      const config = this.cameraConfigs.get(accessory.UUID)
      let timeoutConfig = config?.motionTimeout ?? 15
      if (timeoutConfig < minimumTimeout) timeoutConfig = minimumTimeout
      if (timeoutConfig > 0) {
        const timer = setTimeout(() => {
          this.motionTimers.delete(accessory.UUID)
          motionSensor.updateCharacteristic(this.api.hap.Characteristic.MotionDetected, false)
          motionTrigger?.updateCharacteristic(this.api.hap.Characteristic.On, false)
        }, timeoutConfig * 1000)
        this.motionTimers.set(accessory.UUID, timer)
      }
      return { error: false, message: 'Motion switched on.', cooldownActive: !!timeout }
    } else {
      motionSensor.updateCharacteristic(this.api.hap.Characteristic.MotionDetected, false)
      motionTrigger?.updateCharacteristic(this.api.hap.Characteristic.On, false)
      return { error: false, message: 'Motion switched off.' }
    }
  }

  private httpHandler(fullpath: string, name: string): AutomationReturn {
    const accessory = this.accessories.find(a => a.displayName === name)
    if (!accessory) return { error: true, message: `Camera "${name}" not found.` }
    const path = fullpath.split('/').filter(v => v.length > 0)
    if (path[0] !== 'motion') return { error: true, message: `Only "motion" is supported, got "${path[0]}".` }
    return this.motionHandler(accessory, path[1] !== 'reset')
  }

  // camera's own value > platform-wide `defaults` > builtinDefault. Undefined builtinDefault is
  // valid for fields where "unset" has its own meaning downstream (e.g. maxWidth: let HomeKit decide).
  private resolveSetting<K extends keyof AdvancedStreamSettings>(
    override: AdvancedStreamSettings | undefined,
    key: K,
    builtinDefault: AdvancedStreamSettings[K],
  ): AdvancedStreamSettings[K] {
    return override?.[key] ?? this.config.defaults?.[key] ?? builtinDefault
  }

  private buildSource(stream: StreamInfo, rtspTransport: string, analyzeDuration: number, probeSize: number): string {
    return `-rtsp_transport ${rtspTransport} -analyzeduration ${analyzeDuration} -probesize ${probeSize} -re -i ${stream.uri}`
  }

  // Rotation/aspect-ratio corrections are tracked per physical stream (sub/main), not per-camera,
  // so this picks whichever stream a purpose (live view vs recording) actually uses rather than
  // reading a single camera-wide setting.
  private buildStreamCorrectionFilter(override: AdvancedStreamSettings | undefined, isMain: boolean): string | undefined {
    const rotation = isMain
      ? this.resolveSetting(override, 'mainRotation', 'none')!
      : this.resolveSetting(override, 'subRotation', 'none')!
    const aspectRatioMode = isMain
      ? this.resolveSetting(override, 'mainAspectRatioMode', 'off')!
      : this.resolveSetting(override, 'subAspectRatioMode', 'off')!
    return buildCorrectionFilter(rotation, aspectRatioMode)
  }

  // 'native' mode declares HomeKit resolutions matching the stream's real aspect ratio instead of
  // forcing 16:9 (see streamingDelegate.ts's buildResolutionList) - ONVIF's declared resolution
  // already represents the correctly-oriented final shape (the FrontYard/BackDoor rotation quirk is
  // a raw-bitstream-decode issue, not a metadata error), so no rotation-based width/height swap is
  // needed here even when a rotation correction is also active.
  private resolveStreamAspectRatio(stream: StreamInfo, override: AdvancedStreamSettings | undefined, isMain: boolean): number | undefined {
    const aspectRatioMode = isMain
      ? this.resolveSetting(override, 'mainAspectRatioMode', 'off')
      : this.resolveSetting(override, 'subAspectRatioMode', 'off')
    if (aspectRatioMode !== 'native') return undefined
    const { width, height } = stream.resolution
    return (width && height) ? width / height : undefined
  }

  private buildCameraConfig(channel: DiscoveredChannel): CameraConfig {
    const override = this.config.cameras?.find(c =>
      c.sourceHost === channel.sourceHost && c.sourcePort === channel.sourcePort && c.channelToken === channel.channelToken)
    const name = override?.name ?? channel.name

    const streamQuality = this.resolveSetting(override, 'streamQuality', 'sub')
    const stream = (streamQuality === 'main' && channel.main) ? channel.main : channel.sub

    const recordingStreamQuality = this.resolveSetting(override, 'recordingStreamQuality', 'same')
    let recordingStream: StreamInfo | undefined
    if (recordingStreamQuality !== 'same') {
      recordingStream = (recordingStreamQuality === 'main' && channel.main) ? channel.main : channel.sub
      if (recordingStream === stream) recordingStream = undefined // same resolved stream anyway - no separate source needed
    }

    // Non-null: builtinDefault is always defined for these three, so resolveSetting never returns undefined here.
    const rtspTransport = this.resolveSetting(override, 'rtspTransport', 'tcp')!
    const analyzeDuration = this.resolveSetting(override, 'analyzeDuration', 100000)!
    const probeSize = this.resolveSetting(override, 'probeSize', 32768)!

    if (streamQuality === 'main' && stream === channel.main) {
      this.log.info(`Using main stream for live view (${stream.resolution.width}x${stream.resolution.height}, ${stream.codec}) - higher bandwidth/CPU`, name)
    }
    if (recordingStream) {
      this.log.info(`Recording uses ${recordingStreamQuality} stream separately from live view (${recordingStream.resolution.width}x${recordingStream.resolution.height}, ${recordingStream.codec})`, name)
    }

    const recording = this.resolveSetting(override, 'recording', true)

    // Combine the per-stream rotation/aspect-ratio correction with any user-supplied JSON-only
    // videoFilter, keyed to whichever physical stream (main/sub) each purpose actually resolved to
    // above - so toggling streamQuality/recordingStreamQuality automatically picks up the right
    // correction instead of requiring the filter string to be hand-updated (see FrontYard fragility
    // note in README/memory - this replaces that manual coupling).
    const userVideoFilter = this.resolveSetting(override, 'videoFilter', undefined)
    const liveCorrectionFilter = this.buildStreamCorrectionFilter(override, stream === channel.main)
    const videoFilter = [liveCorrectionFilter, userVideoFilter].filter(Boolean).join(',') || undefined

    let recordingVideoFilter: string | undefined
    if (recordingStream) {
      const recordingCorrectionFilter = this.buildStreamCorrectionFilter(override, recordingStream === channel.main)
      recordingVideoFilter = [recordingCorrectionFilter, userVideoFilter].filter(Boolean).join(',') || undefined
    }

    const videoAspectRatio = this.resolveStreamAspectRatio(stream, override, stream === channel.main)
    const recordingAspectRatio = recordingStream
      ? this.resolveStreamAspectRatio(recordingStream, override, recordingStream === channel.main)
      : undefined

    return {
      name,
      manufacturer: channel.deviceInformation.manufacturer || 'ONVIF',
      model: channel.deviceInformation.model
        ? `${channel.deviceInformation.model} (${stream.resolution.width}x${stream.resolution.height} ${stream.codec})`
        : `ONVIF Camera (${stream.resolution.width}x${stream.resolution.height} ${stream.codec})`,
      // A single NVR can expose multiple channels but only one device serial. Add the channel to
      // make each HomeKit accessory's serial distinct while retaining the physical device ID.
      serialNumber: `${channel.deviceInformation.serialNumber || `${channel.sourceHost}:${channel.sourcePort}`}#${channel.channelToken}`,
      firmwareRevision: channel.deviceInformation.firmwareRevision || version,
      motion: true,
      motionTimeout: this.resolveSetting(override, 'motionTimeout', 15),
      videoConfig: {
        source: this.buildSource(stream, rtspTransport, analyzeDuration, probeSize),
        recordingSource: recordingStream ? this.buildSource(recordingStream, rtspTransport, analyzeDuration, probeSize) : undefined,
        audio: this.resolveSetting(override, 'audio', true),
        recording,
        prebuffer: recording,
        debug: this.resolveSetting(override, 'debug', false),
        vcodec: this.resolveSetting(override, 'vcodec', undefined),
        maxWidth: this.resolveSetting(override, 'maxWidth', undefined),
        maxHeight: this.resolveSetting(override, 'maxHeight', undefined),
        maxFPS: this.resolveSetting(override, 'maxFPS', undefined),
        maxBitrate: this.resolveSetting(override, 'maxBitrate', undefined),
        prebufferDuration: this.resolveSetting(override, 'prebufferDuration', undefined),
        encoderOptions: this.resolveSetting(override, 'encoderOptions', undefined),
        videoFilter,
        recordingVideoFilter,
        videoAspectRatio,
        recordingAspectRatio,
        packetSize: this.resolveSetting(override, 'packetSize', undefined),
        liveAudioCodec: this.resolveSetting(override, 'liveAudioCodec', 'aac_eld'),
        mapvideo: this.resolveSetting(override, 'mapvideo', undefined),
        mapaudio: this.resolveSetting(override, 'mapaudio', undefined),
      },
    }
  }

  private onOnvifEvent(sourceHost: string, sourcePort: number, event: MotionEvent): void {
    const uuid = this.channelToUuid.get(channelKey(sourceHost, sourcePort, event.channelToken))
    if (!uuid) {
      this.log.debug(`ONVIF event from ${sourceHost}:${sourcePort} for unmapped channel ${event.channelToken} (${event.kind}), ignoring`)
      return
    }
    const accessory = this.accessories.find(a => a.UUID === uuid)
    if (!accessory) return
    this.log.debug(`ONVIF ${event.kind} = ${event.active} for ${accessory.displayName}`)
    if (event.active) {
      this.motionHandler(accessory, true)
    }
    // Note: we don't act on active=false from ONVIF - Reolink sends an "Initialized" snapshot
    // with active=false for every topic on subscribe, and per-event resets are unreliable across
    // vendors. The timeout in motionHandler() clears MotionDetected instead.
  }

  private isHttpRequestAuthorized(request: http.IncomingMessage): boolean {
    const token = this.config.httpAuthToken
    if (!token) return this.config.localhttp !== false
    const expected = Buffer.from(`Bearer ${token}`)
    const provided = Buffer.from(request.headers.authorization ?? '')
    return expected.length === provided.length && timingSafeEqual(expected, provided)
  }

  async didFinishLaunching(): Promise<void> {
    const sources = this.config.sources ?? []
    const channelLists = await Promise.all(sources.map(async (source) => {
      try {
        return await discoverChannels(this.log, source)
      } catch (err: any) {
        this.log.error(`ONVIF discovery failed for ${source.host}:${source.port ?? 8000}: ${err.message || err}. Its cameras will be skipped.`)
        return []
      }
    }))
    const channels = channelLists.flat()

    this.log.info(`ONVIF discovery found ${channels.length} channel(s) across ${sources.length} source(s): ${channels.map(c => `${c.name} (${c.sourceHost})`).join(', ')}`)

    for (const channel of channels) {
      const cameraConfig = this.buildCameraConfig(channel)
      const override = this.config.cameras?.find(c =>
        c.sourceHost === channel.sourceHost && c.sourcePort === channel.sourcePort && c.channelToken === channel.channelToken)
      // UUID includes the source host so identically-named channels from different devices
      // (or a rediscovered channel with the same token on a different device) can't collide.
      // homekitId intentionally opts one camera into a fresh HomeKit identity when Apple Home
      // has retained broken controller state for the otherwise stable source/channel pair.
      const identity = `${channel.sourceHost}:${channel.sourcePort}#${channel.channelToken}${override?.homekitId ? `#${override.homekitId}` : ''}`
      const uuid = this.api.hap.uuid.generate(identity)
      this.cameraConfigs.set(uuid, cameraConfig)
      this.channelToUuid.set(channelKey(channel.sourceHost, channel.sourcePort, channel.channelToken), uuid)
    }

    for (const [uuid, cameraConfig] of this.cameraConfigs) {
      const cachedAccessory = this.cachedAccessories.find(a => a.UUID === uuid)
      if (cachedAccessory) {
        this.log.info('Configuring cached accessory...', cameraConfig.name)
        this.setupAccessory(cachedAccessory, cameraConfig)
        this.accessories.push(cachedAccessory)
      } else {
        const accessory = new this.api.platformAccessory(cameraConfig.name!, uuid)
        this.log.info('Configuring new accessory...', cameraConfig.name)
        this.setupAccessory(accessory, cameraConfig)
        this.api.publishExternalAccessories(PLUGIN_NAME, [accessory])
        this.accessories.push(accessory)
      }
    }

    // Drop cached accessories no longer present in discovery (camera removed/renamed on the NVR).
    for (const accessory of this.cachedAccessories) {
      if (!this.accessories.includes(accessory)) {
        this.log.info('Removing stale cached accessory...', accessory.displayName)
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory])
      }
    }

    // One Events subscription per source - each ONVIF device manages its own independent
    // PullPoint subscription, there's no way to watch multiple devices over one connection.
    for (const source of sources) {
      const port = source.port ?? 8000
      if (source.events === false) {
        this.log.info(`ONVIF events disabled for ${source.host}:${port}, skipping PullPoint subscription`)
        continue
      }
      const watcher = new OnvifEventWatcher(this.log, event => this.onOnvifEvent(source.host, port, event), {
        retryMode: source.eventRetryMode,
        sourceLabel: `${source.host}:${port}`,
      })
      this.eventWatchers.push(watcher)
      watcher.start(source.host, port, source.username, source.password)
        .catch(err => this.log.error(`ONVIF event watcher failed to start for ${source.host}:${port}: ${err.message || err}`))
    }

    if (this.config.porthttp) {
      const localhostOnly = this.config.localhttp !== false
      if (!localhostOnly && !this.config.httpAuthToken) {
        this.log.error('Refusing to expose the HTTP motion endpoint without httpAuthToken. Set localhttp=true or configure a token.')
        return
      }
      this.log.info(`Setting up ${localhostOnly ? 'localhost-only ' : 'authenticated '}HTTP manual-test server on port ${this.config.porthttp}...`)
      const server = http.createServer()
      server.listen(this.config.porthttp, localhostOnly ? 'localhost' : undefined)
      server.on('request', (request, response) => {
        if (!this.isHttpRequestAuthorized(request)) {
          response.writeHead(401, { 'WWW-Authenticate': 'Bearer' })
          response.end()
          return
        }
        let results: AutomationReturn = { error: true, message: 'Malformed URL.' }
        if (request.url) {
          const spliturl = request.url.split('?')
          if (spliturl.length === 2) {
            const name = decodeURIComponent(spliturl[1]).split('=')[0]
            results = this.httpHandler(spliturl[0], name)
          }
        }
        response.writeHead(results.error ? 500 : 200)
        response.write(JSON.stringify(results))
        response.end()
      })
    }
  }
}
