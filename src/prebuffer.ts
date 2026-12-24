import type { ChildProcess } from 'node:child_process'
import type { Server } from 'node:net'

import type { Logger } from './logger.js'
import type { MP4Atom } from './settings.js'

import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import EventEmitter from 'node:events'
import { createServer } from 'node:net'
import { env } from 'node:process'

import { listenServer, parseFragmentedMP4 } from './recordingDelegate.js'
import { redactUrlCredentials } from './redact.js'
import { PrebufferFmp4, Mp4Session, defaultPrebufferDuration } from './settings.js'

// Restart backoff after the prebuffer ffmpeg exits on its own (camera unreachable, stream
// dropped). Starts fast so a transient camera blip heals in seconds, doubles up to a minute so
// a camera that is offline overnight is only retried once a minute instead of spinning.
const PREBUFFER_RESTART_DELAY_MS = 5_000
const PREBUFFER_MAX_RESTART_DELAY_MS = 60_000

export class PreBuffer {
  prebufferFmp4: Array<PrebufferFmp4> = []
  events = new EventEmitter()
  released = false
  ftyp?: MP4Atom
  moov?: MP4Atom
  idrInterval = 0
  prevIdr = 0

  private readonly log: Logger
  private readonly ffmpegInput: string
  private readonly cameraName: string
  private readonly ffmpegPath: string
  // Configurable per-camera (settings.ts VideoConfig.prebufferDuration), not upstream - the
  // ffmpeg plugin hardcodes this at defaultPrebufferDuration (15s).
  private readonly prebufferDurationMs: number
  private session?: Mp4Session
  private startPromise?: Promise<Mp4Session>
  private restartTimer?: NodeJS.Timeout
  private restartBackoffMs = PREBUFFER_RESTART_DELAY_MS
  // private process: ChildProcessWithoutNullStreams;

  constructor(log: Logger, ffmpegInput: string, cameraName: string, videoProcessor: string, prebufferDurationMs: number = defaultPrebufferDuration) {
    this.log = log
    this.ffmpegInput = ffmpegInput
    this.cameraName = cameraName
    this.ffmpegPath = videoProcessor
    this.prebufferDurationMs = prebufferDurationMs
  }

  /** True while a prebuffer ffmpeg is alive and feeding fragments. */
  get isRunning(): boolean {
    return this.session !== undefined && this.session.process.exitCode === null && this.session.process.signalCode === null
  }

  async startPreBuffer(): Promise<Mp4Session> {
    // A cached session whose ffmpeg has exited is unusable: it will never emit another atom, so
    // getVideo() would hand out a stream that stalls forever. Drop it and start a fresh one.
    if (this.session && !this.isRunning) {
      this.session = undefined
      this.resetBufferState()
    }
    if (this.session) return this.session
    if (!this.startPromise) {
      this.startPromise = this.createPrebufferSession()
        .then(session => {
          if (session.process.exitCode !== null || session.process.signalCode !== null) {
            // Already dead before it could be cached; the exit handler has reset the state and
            // scheduled a restart, so do not cache a corpse.
            return session
          }
          this.session = session
          return session
        })
        .finally(() => { this.startPromise = undefined })
    }
    return this.startPromise
  }

  /** Stop the prebuffer for good (plugin shutdown): kill its ffmpeg and do not restart it. */
  release(): void {
    this.released = true
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = undefined
    }
    const session = this.session
    this.session = undefined
    if (session) {
      this.killProcess(session.process, 'prebuffer release')
      try {
        if (session.server.listening) {
          session.server.close()
        }
      } catch (err: any) {
        this.log.debug(`prebuffer server close: ${err.message || err}`, this.cameraName)
      }
    }
    this.events.emit('killed')
  }

  /**
   * The ffmpeg feeding this buffer is gone. Without this handler the dead session stayed cached
   * forever: startPreBuffer() kept returning it and the camera silently had no prebuffer (and no
   * fragments for recordings) until the whole bridge was restarted.
   */
  private handleProcessExit(session: Mp4Session, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.session === session) {
      this.session = undefined
    } else if (this.session) {
      return // a newer session already replaced this one
    }
    // Everything buffered belongs to the dead stream, and its ftyp/moov would corrupt the next
    // one if kept, so start clean.
    this.resetBufferState()
    if (session.server.listening) {
      session.server.close()
    }
    // Ends any getVideo() socket still waiting for fragments from the dead process.
    this.events.emit('killed')
    if (this.released) {
      return
    }
    this.log.warn(
      `prebuffer ffmpeg exited unexpectedly (code ${code}, signal ${signal}), restarting in ${Math.round(this.restartBackoffMs / 1000)}s`,
      this.cameraName,
    )
    this.scheduleRestart()
  }

  private scheduleRestart(): void {
    if (this.released || this.restartTimer) {
      return
    }
    const delay = this.restartBackoffMs
    this.restartBackoffMs = Math.min(this.restartBackoffMs * 2, PREBUFFER_MAX_RESTART_DELAY_MS)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined
      if (this.released || this.session) {
        return
      }
      this.startPreBuffer().catch((err: any) => {
        this.log.error(`prebuffer restart failed: ${err.message || err}`, this.cameraName)
        this.scheduleRestart()
      })
    }, delay)
  }

  private resetBufferState(): void {
    this.ftyp = undefined
    this.moov = undefined
    this.prebufferFmp4 = []
    this.idrInterval = 0
    this.prevIdr = 0
  }

  /** SIGTERM, then SIGKILL if the process ignores it (same lesson as the recording ffmpeg). */
  private killProcess(process: ChildProcess, context: string): void {
    if (process.exitCode !== null || process.signalCode !== null) {
      return
    }
    try {
      process.kill('SIGTERM')
    } catch (err: any) {
      this.log.debug(`${context}: SIGTERM failed: ${err.message || err}`, this.cameraName)
      return
    }
    const timer = setTimeout(() => {
      if (process.exitCode === null && process.signalCode === null) {
        this.log.warn(`${context}: ffmpeg pid ${process.pid} ignored SIGTERM, sending SIGKILL`, this.cameraName)
        try {
          process.kill('SIGKILL')
        } catch (err: any) {
          this.log.debug(`${context}: SIGKILL failed: ${err.message || err}`, this.cameraName)
        }
      }
    }, 2000)
    timer.unref()
  }

  private async createPrebufferSession(): Promise<Mp4Session> {
    this.log.debug('start prebuffer', this.cameraName)
    // eslint-disable-next-line unused-imports/no-unused-vars
    const acodec = [
      '-acodec',
      'copy',
    ]

    const vcodec = [
      '-vcodec',
      'copy',
    ]

    const fmp4OutputServer: Server = createServer(async (socket) => {
      fmp4OutputServer.close()
      const parser = parseFragmentedMP4(socket)
      try {
        for await (const atom of parser) {
          // A newer session took over (or the buffer was released): anything still readable from
          // this socket belongs to the dead stream and must not pollute the fresh buffer.
          if (this.released || (this.session && this.session.server !== fmp4OutputServer)) {
            break
          }
          const now = Date.now()
          if (!this.ftyp) {
            this.ftyp = atom
            // The camera is actually streaming again, so the next failure gets a fast retry.
            this.restartBackoffMs = PREBUFFER_RESTART_DELAY_MS
          } else if (!this.moov) {
            this.moov = atom
          } else {
            if (atom.type === 'mdat') {
              if (this.prevIdr) {
                this.idrInterval = now - this.prevIdr
              }
              this.prevIdr = now
            }

            this.prebufferFmp4.push({
              atom,
              time: now,
            })
          }

          while (this.prebufferFmp4.length && this.prebufferFmp4[0].time < now - this.prebufferDurationMs) {
            this.prebufferFmp4.shift()
          }

          this.events.emit('atom', atom)
        }
      } catch (err: any) {
        // Expected when the prebuffer ffmpeg process is killed (shutdown, restart, or a fresh
        // startPreBuffer() call replacing this session) - the socket ends mid-read and
        // parseFragmentedMP4/readLength rejects. Without this catch it was an unhandled promise
        // rejection (this callback is async, nothing else awaits or catches it).
        this.log.debug(`Prebuffer stream ended: ${err.message || err}`, this.cameraName)
      }
    })
    const fmp4Port = await listenServer(fmp4OutputServer, this.log)

    const ffmpegOutput = [
      '-f',
      'mp4',
      //  ...acodec,
      ...vcodec,
      '-movflags',
      'frag_keyframe+empty_moov+default_base_moof',
      `tcp://127.0.0.1:${fmp4Port}`,
    ]

    const args: Array<string> = []
    args.push(...this.ffmpegInput.split(' '))
    args.push(...ffmpegOutput)

    this.log.info(`${this.ffmpegPath} ${redactUrlCredentials(args.join(' '))}`, this.cameraName)

    const debug = false

    const stdioValue = debug ? 'pipe' : 'ignore'
    const cp = spawn(this.ffmpegPath, args, { env, stdio: stdioValue })

    if (debug) {
      cp.stdout?.on('data', data => this.log.debug(data.toString(), this.cameraName))
      cp.stderr?.on('data', data => this.log.debug(data.toString(), this.cameraName))
    }

    const session: Mp4Session = { server: fmp4OutputServer, process: cp }

    // spawn() reports a missing/unexecutable ffmpeg through 'error', a crash/exit through 'exit';
    // both mean there is no prebuffer any more.
    let exitReported = false
    cp.once('exit', (code, signal) => {
      exitReported = true
      this.handleProcessExit(session, code, signal)
    })
    cp.once('error', (err) => {
      if (exitReported) {
        return
      }
      this.log.error(`prebuffer ffmpeg failed to start: ${err.message || err}`, this.cameraName)
      this.handleProcessExit(session, null, null)
    })

    return session
  }

  async getVideo(requestedPrebuffer: number): Promise<Array<string>> {
    const server = createServer((socket) => {
      server.close()

      const writeAtom = (atom: MP4Atom): void => {
        socket.write(Buffer.concat([atom.header, atom.data]))
      }

      let cleanup: () => void = (): void => {
        this.log.info('prebuffer request ended', this.cameraName)
        this.events.removeListener('atom', writeAtom)
        this.events.removeListener('killed', cleanup)
        socket.removeAllListeners()
        socket.destroy()
      }

      if (this.ftyp) {
        writeAtom(this.ftyp)
      }
      if (this.moov) {
        writeAtom(this.moov)
      }
      const now = Date.now()
      let needMoof = true
      for (const prebuffer of this.prebufferFmp4) {
        if (prebuffer.time < now - requestedPrebuffer) {
          continue
        }
        if (needMoof && prebuffer.atom.type !== 'moof') {
          continue
        }
        needMoof = false
        // console.log('writing prebuffer atom', prebuffer.atom);
        writeAtom(prebuffer.atom)
      }

      this.events.on('atom', writeAtom)

      cleanup = (): void => {
        this.log.info('prebuffer request ended', this.cameraName)
        this.events.removeListener('atom', writeAtom)
        this.events.removeListener('killed', cleanup)
        socket.removeAllListeners()
        socket.destroy()
      }

      this.events.once('killed', cleanup)
      socket.once('end', cleanup)
      socket.once('close', cleanup)
      socket.once('error', cleanup)
    })

    setTimeout(() => server.close(), 30000)

    const port = await listenServer(server, this.log)

    const ffmpegInput: Array<string> = [
      '-f',
      'mp4',
      '-i',
      `tcp://127.0.0.1:${port}`,
    ]

    return ffmpegInput
  }
}
