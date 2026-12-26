import type { Logger } from './logger.js'
import type { EventRetryMode } from './settings.js'

import { EVENT_PULL_INTERVAL_MS, EVENT_PULL_RETRY_MAX_MS, EVENT_PULL_RETRY_MS, EVENT_PULL_TIMEOUT_MS } from './settings.js'

import onvifPkg from 'onvif'
const { Cam } = onvifPkg as any

export type MotionEventKind = 'motion' | 'person' | 'vehicle' | 'face'

export interface MotionEvent {
  channelToken: string
  kind: MotionEventKind
  active: boolean
  topic?: string
}

export interface OnvifEventWatcherOptions {
  retryMode?: EventRetryMode
  // Free-form label used in log lines, e.g. "192.168.1.10:8000".
  sourceLabel?: string
}

class OnvifEventError extends Error {
  constructor(operation: string, cause: unknown) {
    const message = cause instanceof Error ? cause.message : String(cause)
    super(`${operation} failed: ${message}`)
    this.name = 'OnvifEventError'
    this.cause = cause
  }
}

// Every topic pattern the plugin understands, most specific first. ONVIF event topics are plain
// strings whose last segment is the event name ("tns1:RuleEngine/CellMotionDetector/Motion"), and
// vendors disagree on which segment/name they use - Reolink says CellMotionDetector, Hikvision
// says MotionDetector/Motion, Axis/Dahua say MotionDetection or PeopleDetect, AI cameras add
// VehicleDetect/FaceDetect, alarm panels add MotionAlarm. Matching the whole topic means any of
// these triggers the HomeKit motion sensor; the kind only decides the debug log wording.
const TOPIC_KIND: Array<{ match: RegExp, kind: MotionEventKind }> = [
  { match: /PeopleDetect|PersonDetect|HumanDetect|\bPeople\b|\bPerson\b|\bHuman\b/i, kind: 'person' },
  { match: /VehicleDetect|\bVehicle\b/i, kind: 'vehicle' },
  { match: /FaceDetect|\bFace\b/i, kind: 'face' },
  { match: /Motion/i, kind: 'motion' },
]

export function topicKind(topic: string): MotionEventKind | undefined {
  return TOPIC_KIND.find(t => t.match.test(topic))?.kind
}

// A PullPoint subscription the device has already dropped answers the next PullMessages with a
// SOAP Sender fault (seen as `ONVIF SOAP Fault: {"value":"SOAP-ENV:Sender"}`, every few minutes on
// a Reolink NVR). That is a normal refresh, not a fault worth a warning: the watcher re-subscribes
// immediately. Anything else (network error, auth failure, unsupported endpoint) is an actual
// error and gets logged plus exponential backoff.
const RECOVERABLE_FAULT = /SOAP-ENV:Sender|SubscriptionNotFound|SubscriptionReference/i

export function isRecoverableFault(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined
  const messages = [
    error instanceof Error ? error.message : String(error),
    cause instanceof Error ? cause.message : String(cause ?? ''),
  ]
  return RECOVERABLE_FAULT.test(messages.join(' '))
}

// Delay before retrying after the given consecutive failure. Recoverable faults and 'fixed' mode
// always retry at EVENT_PULL_RETRY_MS; other errors double up to EVENT_PULL_RETRY_MAX_MS.
export function retryDelayFor(consecutiveFailures: number, mode: EventRetryMode, recoverable: boolean): number {
  if (mode === 'fixed' || recoverable) {
    return EVENT_PULL_RETRY_MS
  }
  return Math.min(EVENT_PULL_RETRY_MS * 2 ** consecutiveFailures, EVENT_PULL_RETRY_MAX_MS)
}

interface SimpleItem {
  $?: { Name?: string, Value?: unknown }
}

interface NotificationMessage {
  topic?: string | { _?: string }
  // The onvif library's TypeScript types don't describe notificationMessage at all, and device
  // shapes vary (arrays vs single objects, an extra nesting level), so read it leniently.
  message?: { message?: { source?: unknown, data?: unknown } }
}

function asArray<T>(v: T | T[] | undefined): T[] {
  if (!v) return []
  return (Array.isArray(v) ? (v as unknown[]).flat(2) : [v]) as T[]
}

// ONVIF's Message/source|data each wrap their SimpleItems in a `simpleItem` key (which is an array
// on some devices and a single object on others); a few devices put the items directly on
// source/data instead. Accept all of it.
function simpleItems(node: unknown): SimpleItem[] {
  if (!node) return []
  const items = (node as { simpleItem?: unknown }).simpleItem ?? node
  return asArray(items as SimpleItem | SimpleItem[] | undefined)
}

// Some devices name the channel source item differently; look for the unambiguous names first and
// fall back to any "...source..." item so an unusual vendor spelling still maps to a channel.
const CHANNEL_ITEM_NAMES = ['VideoSourceConfigurationToken', 'VideoSourceToken', 'VideoSource', 'Source', 'ChannelToken', 'Channel']

function findChannelToken(source: unknown): string | undefined {
  const items = simpleItems(source)
  for (const name of CHANNEL_ITEM_NAMES) {
    const item = items.find(i => i?.$?.Name?.toLowerCase() === name.toLowerCase() && i?.$?.Value !== undefined)
    if (item?.$?.Value !== undefined) return String(item.$.Value)
  }
  const loose = items.find(i => typeof i?.$?.Name === 'string' && /source/i.test(i.$.Name) && i?.$?.Value !== undefined)
  return loose?.$?.Value !== undefined ? String(loose.$.Value) : undefined
}

// Vendors report the active flag as boolean true, "true" or "1"; treat anything else as inactive.
function isActive(data: unknown): boolean {
  return simpleItems(data).some(i => i?.$?.Value === true || i?.$?.Value === 'true' || i?.$?.Value === 1 || i?.$?.Value === '1')
}

export function parseMessage(msg: NotificationMessage): MotionEvent | undefined {
  const topic = typeof msg?.topic === 'string' ? msg.topic : msg?.topic?._ ?? ''
  const kind = topicKind(topic)
  if (!kind) return undefined

  const body = msg?.message?.message ?? (msg?.message as { source?: unknown, data?: unknown } | undefined)
  const channelTokenRaw = findChannelToken(body?.source)
  if (channelTokenRaw === undefined) return undefined
  // VideoSourceConfigurationToken is already a channel-level token (observed: "000"/"060"/"080"/"100",
  // matching the channel token scheme from discovery directly - no profile-token conversion needed here).
  // Same leading-zero numeric-coercion issue as profile tokens applies though (e.g. channel 10 -> number 100).
  const channelToken = channelTokenRaw.padStart(3, '0')

  return { channelToken, kind, active: isActive(body?.data), topic }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export class OnvifEventWatcher {
  private cam: any
  private stopped = false
  private readonly log: Logger
  private readonly onEvent: (event: MotionEvent) => void
  private readonly retryMode: EventRetryMode
  private readonly sourceLabel: string
  private consecutiveFailures = 0

  constructor(log: Logger, onEvent: (event: MotionEvent) => void, options: OnvifEventWatcherOptions = {}) {
    this.log = log
    this.onEvent = onEvent
    this.retryMode = options.retryMode ?? 'auto'
    this.sourceLabel = options.sourceLabel ?? 'ONVIF'
  }

  async start(host: string, port: number, username: string, password: string): Promise<void> {
    this.cam = await new Promise((resolve, reject) => {
      const c = new Cam({ hostname: host, username, password, port, timeout: 15000 }, (err: Error) => (err ? reject(err) : resolve(c)))
    })
    this.loop()
  }

  stop(): void {
    this.stopped = true
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.subscribeAndPull()
      } catch (err: any) {
        if (this.stopped) return
        const recoverable = isRecoverableFault(err)
        const delay = retryDelayFor(this.consecutiveFailures, this.retryMode, recoverable)
        this.consecutiveFailures++
        const message = err?.message || String(err)
        if (recoverable) {
          // Expected on many NVRs whenever the device drops its PullPoint subscription; the
          // subscription is refreshed in a few seconds, so this is debug, not a warning.
          this.log.debug(`ONVIF event subscription refreshed for ${this.sourceLabel} (recoverable fault) in ${delay / 1000}s: ${message}`)
        } else {
          this.log.warn(`ONVIF events error for ${this.sourceLabel}, retrying in ${delay / 1000}s: ${message}`)
        }
        await this.safeUnsubscribe()
        await sleep(delay)
      }
    }
  }

  // A failed subscription must be terminated device-side before the next createPullPointSubscription
  // call - dangling subscriptions accumulate on the camera and are a documented cause of recurring
  // SOAP faults. Best-effort: there may be nothing to unsubscribe from yet.
  private safeUnsubscribe(): Promise<void> {
    return new Promise<void>((resolve) => {
      if (typeof this.cam?.unsubscribe !== 'function') {
        resolve()
        return
      }
      try {
        this.cam.unsubscribe(() => resolve())
      } catch {
        resolve()
      }
    })
  }

  private subscribeAndPull(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.cam.createPullPointSubscription((err: Error) => {
        if (err) return reject(new OnvifEventError('createPullPointSubscription', err))
        this.consecutiveFailures = 0
        this.log.info('ONVIF PullPoint subscription created', this.sourceLabel)
        this.pullLoop().then(resolve).catch(reject)
      })
    })
  }

  private async pullLoop(): Promise<void> {
    // Keep pulling on the same subscription until it errors (typically on expiry),
    // then bubble up so the caller re-subscribes.
    while (!this.stopped) {
      const res: any = await new Promise((resolve, reject) => {
        this.cam.pullMessages({ messageLimit: 50, timeout: EVENT_PULL_TIMEOUT_MS }, (err: Error, result: any) => {
          if (err) reject(new OnvifEventError('pullMessages', err))
          else resolve(result)
        })
      })

      const messages = asArray<NotificationMessage>(res?.notificationMessage)
      for (const msg of messages) {
        const event = parseMessage(msg)
        if (event) this.onEvent(event)
      }

      await sleep(EVENT_PULL_INTERVAL_MS)
    }
  }
}
