import type { Logger } from './logger.js'
import { EVENT_PULL_INTERVAL_MS, EVENT_PULL_TIMEOUT_MS } from './settings.js'

import onvifPkg from 'onvif'
const { Cam } = onvifPkg as any

export type MotionEventKind = 'motion' | 'person' | 'vehicle' | 'face'

export interface MotionEvent {
  channelToken: string
  kind: MotionEventKind
  active: boolean
}

class OnvifEventError extends Error {
  constructor(operation: string, cause: unknown) {
    const message = cause instanceof Error ? cause.message : String(cause)
    super(`${operation} failed: ${message}`)
    this.name = 'OnvifEventError'
    this.cause = cause
  }
}

const TOPIC_KIND: Array<{ match: RegExp, kind: MotionEventKind }> = [
  { match: /CellMotionDetector/i, kind: 'motion' },
  { match: /PeopleDetect/i, kind: 'person' },
  { match: /VehicleDetect/i, kind: 'vehicle' },
  { match: /FaceDetect/i, kind: 'face' },
]

interface NotificationMessage {
  topic: { _: string }
  message: {
    message: {
      source?: { simpleItem?: Array<{ $: { Name: string, Value: string } }> | { $: { Name: string, Value: string } } }
      data?: { simpleItem?: { $: { Name: string, Value: string | boolean } } }
    }
  }
}

function asArray<T>(v: T | T[] | undefined): T[] {
  if (!v) return []
  return Array.isArray(v) ? v : [v]
}

function parseMessage(msg: NotificationMessage): MotionEvent | undefined {
  const topicStr = msg.topic?._ ?? ''
  const hit = TOPIC_KIND.find(t => t.match.test(topicStr))
  if (!hit) return undefined

  const sourceItems = asArray(msg.message?.message?.source?.simpleItem)
  const channelItem = sourceItems.find(i => /VideoSourceConfigurationToken|Source/i.test(i.$.Name))
  if (channelItem?.$.Value === undefined) return undefined
  // VideoSourceConfigurationToken is already a channel-level token (observed: "000"/"060"/"080"/"100",
  // matching the channel token scheme from discovery directly - no profile-token conversion needed here).
  // Same leading-zero numeric-coercion issue as profile tokens applies though (e.g. channel 10 -> number 100).
  const channelToken = String(channelItem.$.Value).padStart(3, '0')

  const dataItem = msg.message?.message?.data?.simpleItem
  const rawValue = dataItem?.$.Value
  const active = rawValue === true || rawValue === 'true'

  return { channelToken, kind: hit.kind, active }
}

export class OnvifEventWatcher {
  private cam: any
  private stopped = false
  private log: Logger
  private onEvent: (event: MotionEvent) => void

  constructor(log: Logger, onEvent: (event: MotionEvent) => void) {
    this.log = log
    this.onEvent = onEvent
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
        this.log.warn(`ONVIF events error, retrying: ${err.message || err}`)
        // Without this, a failed subscription is never terminated device-side before the next
        // createPullPointSubscription call - dangling subscriptions can accumulate on the camera
        // and are a documented cause of recurring SOAP faults (mirrors reolink_aio's own recovery
        // pattern: unsubscribe-then-retry on any subscribe error). Best-effort only - there may be
        // nothing to unsubscribe from yet, which is fine.
        await new Promise<void>(resolve => this.cam.unsubscribe(() => resolve()))
        await new Promise(r => setTimeout(r, EVENT_PULL_INTERVAL_MS))
      }
    }
  }

  private subscribeAndPull(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.cam.createPullPointSubscription((err: Error) => {
        if (err) return reject(new OnvifEventError('createPullPointSubscription', err))
        this.log.info('ONVIF PullPoint subscription created')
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

      await new Promise(r => setTimeout(r, EVENT_PULL_INTERVAL_MS))
    }
  }
}
