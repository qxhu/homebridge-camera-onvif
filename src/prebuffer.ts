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

export class PreBuffer {
  prebufferFmp4: Array<PrebufferFmp4> = []
  events = new EventEmitter()
  released = false
  ftyp!: MP4Atom
  moov!: MP4Atom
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
  // private process: ChildProcessWithoutNullStreams;

  constructor(log: Logger, ffmpegInput: string, cameraName: string, videoProcessor: string, prebufferDurationMs: number = defaultPrebufferDuration) {
    this.log = log
    this.ffmpegInput = ffmpegInput
    this.cameraName = cameraName
    this.ffmpegPath = videoProcessor
    this.prebufferDurationMs = prebufferDurationMs
  }

  async startPreBuffer(): Promise<Mp4Session> {
    if (this.session) return this.session
    if (!this.startPromise) {
      this.startPromise = this.createPrebufferSession()
        .then(session => {
          this.session = session
          return session
        })
        .finally(() => { this.startPromise = undefined })
    }
    return this.startPromise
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
          const now = Date.now()
          if (!this.ftyp) {
            this.ftyp = atom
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

    return { server: fmp4OutputServer, process: cp }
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
