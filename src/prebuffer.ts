import type { ChildProcess } from 'node:child_process'
import type { Server, Socket } from 'node:net'

import type { Logger } from './logger.js'
import type { MP4Atom, Mp4Session, PrebufferFmp4 } from './settings.js'

import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:net'
import { env } from 'node:process'

import { parseFragmentedMP4 } from './recordingDelegate.js'
import { redactUrlCredentials } from './redact.js'
import { defaultPrebufferDuration } from './settings.js'

const PREBUFFER_RESTART_DELAY_MS = 5_000
const PREBUFFER_MAX_RESTART_DELAY_MS = 60_000
const READER_CONNECT_TIMEOUT_MS = 30_000

interface PrebufferRun {
  controller: AbortController
  server: Server
  process?: ChildProcess
  spawned: boolean
  producer?: Socket
  readers: Set<() => void>
  events: EventEmitter
  ftyp?: MP4Atom
  moov?: MP4Atom
  fragments: PrebufferFmp4[]
  fragmentStarted: boolean
}

const pendingBinds = new WeakSet<Server>()

function closeListener(server: Server): void {
  // A bind can still complete after close() during hostname lookup. Let listenLocal
  // finish that bind and close it before handing out its address.
  if (!pendingBinds.has(server)) {
    server.close()
  }
}

async function listenLocal(server: Server, signal: AbortSignal): Promise<number> {
  signal.throwIfAborted()
  pendingBinds.add(server)
  try {
    const listening = once(server, 'listening')
    server.listen(0, '127.0.0.1')
    await listening
  } finally {
    pendingBinds.delete(server)
  }
  if (signal.aborted) {
    server.close()
    signal.throwIfAborted()
  }
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('No prebuffer listener address')
  }
  return address.port
}

export class PreBuffer {
  private released = false
  private run?: PrebufferRun
  private startPromise?: Promise<Mp4Session | undefined>
  private restartTimer?: NodeJS.Timeout
  private restartBackoffMs = PREBUFFER_RESTART_DELAY_MS

  constructor(
    private readonly log: Logger,
    private readonly ffmpegInput: string,
    private readonly cameraName: string,
    private readonly ffmpegPath: string,
    private readonly prebufferDurationMs = defaultPrebufferDuration,
  ) {}

  get isRunning(): boolean {
    const run = this.run
    return !!run?.spawned && run.process?.exitCode === null && run.process.signalCode === null
  }

  async startPreBuffer(): Promise<Mp4Session | undefined> {
    if (this.released || this.restartTimer) {
      return
    }
    if (this.startPromise) {
      return this.startPromise
    }
    if (this.run) {
      if (this.isRunning && this.run.process) {
        return { server: this.run.server, process: this.run.process }
      }
      return // The exit handler owns cleanup and retry.
    }
    this.startPromise = this.createPrebufferSession().finally(() => { this.startPromise = undefined })
    return this.startPromise
  }

  /** Stop the current run (including startup) and prevent all future retries. */
  release(): void {
    this.released = true
    clearTimeout(this.restartTimer)
    this.restartTimer = undefined
    if (this.run) {
      this.closeRun(this.run)
    }
  }

  private closeRun(run: PrebufferRun): void {
    this.run = undefined
    run.controller.abort()
    closeListener(run.server)
    run.producer?.destroy()
    for (const close of run.readers) {
      close()
    }
    if (run.process?.pid !== undefined) {
      this.killProcess(run.process)
    }
  }

  private handleFailure(run: PrebufferRun, reason: string): void {
    if (this.run !== run) {
      return
    }
    this.closeRun(run)
    const delay = this.restartBackoffMs
    this.log.warn(`${reason}; restarting prebuffer in ${delay / 1000}s`, this.cameraName)
    this.restartBackoffMs = Math.min(delay * 2, PREBUFFER_MAX_RESTART_DELAY_MS)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined
      void this.startPreBuffer()
    }, delay)
  }

  private killProcess(process: ChildProcess): void {
    if (process.exitCode !== null || process.signalCode !== null) {
      return
    }
    const signal = (name: NodeJS.Signals): void => {
      try {
        process.kill(name)
      } catch (err) {
        this.log.debug(`Prebuffer ${name} failed: ${err}`, this.cameraName)
      }
    }
    signal('SIGTERM')
    const timer = setTimeout(() => {
      if (process.exitCode === null && process.signalCode === null) {
        this.log.warn(`Prebuffer ffmpeg pid ${process.pid} ignored SIGTERM, sending SIGKILL`, this.cameraName)
        signal('SIGKILL')
      }
    }, 2_000)
    timer.unref()
    process.once('exit', () => clearTimeout(timer))
  }

  private async createPrebufferSession(): Promise<Mp4Session | undefined> {
    const server = createServer(socket => {
      if (this.run !== run || run.producer) {
        socket.destroy()
        return
      }
      run.producer = socket
      server.close()
      socket.once('close', () => this.handleFailure(run, 'Prebuffer ffmpeg disconnected'))
      void this.readProducer(run, socket)
    })
    const run: PrebufferRun = {
      controller: new AbortController(), server, spawned: false, readers: new Set(),
      events: new EventEmitter(), fragments: [], fragmentStarted: false,
    }
    this.run = run

    try {
      const port = await listenLocal(server, run.controller.signal)
      run.controller.signal.throwIfAborted()
      const args = [
        ...this.ffmpegInput.split(' '),
        '-f', 'mp4', '-vcodec', 'copy',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        `tcp://127.0.0.1:${port}`,
      ]
      this.log.info(`${this.ffmpegPath} ${redactUrlCredentials(args.join(' '))}`, this.cameraName)
      const cp = spawn(this.ffmpegPath, args, { env, stdio: 'ignore' })
      run.process = cp
      cp.once('exit', (code, signal) => this.handleFailure(run, `Prebuffer ffmpeg exited unexpectedly (code ${code}, signal ${signal})`))
      cp.on('error', err => this.handleFailure(run, `Prebuffer ffmpeg error: ${err.message}`))
      await once(cp, 'spawn', { signal: run.controller.signal })
      run.controller.signal.throwIfAborted()
      run.spawned = true
      return { server, process: cp }
    } catch (err) {
      this.handleFailure(run, `Prebuffer startup failed: ${err}`)
    }
  }

  private async readProducer(run: PrebufferRun, socket: Socket): Promise<void> {
    socket.on('error', err => this.handleFailure(run, `Prebuffer producer error: ${err.message}`))
    try {
      for await (const atom of parseFragmentedMP4(socket)) {
        if (this.run !== run) {
          break
        }
        if (atom.type === 'ftyp') {
          run.ftyp = atom
        } else if (atom.type === 'moov') {
          run.moov = atom
        } else if (run.ftyp && run.moov) {
          const now = Date.now()
          run.fragments.push({ atom, time: now })
          while (run.fragments.length && run.fragments[0].time < now - this.prebufferDurationMs) {
            run.fragments.shift()
          }
          if (atom.type === 'moof') {
            run.fragmentStarted = true
          } else if (atom.type === 'mdat' && run.fragmentStarted) {
            run.fragmentStarted = false
            this.restartBackoffMs = PREBUFFER_RESTART_DELAY_MS
          }
        }
        run.events.emit('atom', atom)
      }
    } catch (err) {
      this.handleFailure(run, `Prebuffer stream ended: ${err}`)
    }
  }

  private bufferedVideo(run: PrebufferRun, requestedPrebuffer: number): MP4Atom[] | undefined {
    if (this.run !== run || !this.isRunning || !run.ftyp || !run.moov) {
      return
    }
    const now = Date.now()
    const oldest = now - this.prebufferDurationMs
    const requested = now - requestedPrebuffer
    let start = -1
    let latestComplete = -1
    for (const [index, { atom, time }] of run.fragments.entries()) {
      if (atom.type === 'moof') {
        start = time >= oldest ? index : -1
      } else if (atom.type === 'mdat' && start !== -1) {
        latestComplete = start
        if (run.fragments[start].time >= requested) {
          break
        }
        start = -1
      }
    }
    if (latestComplete !== -1) {
      return [run.ftyp, run.moov, ...run.fragments.slice(latestComplete).map(({ atom }) => atom)]
    }
  }

  /** Offer a one-shot reader only for a live run with initialized, decodable buffered video. */
  async getVideo(requestedPrebuffer: number): Promise<string[] | undefined> {
    const run = this.run
    if (!run || !this.bufferedVideo(run, requestedPrebuffer)) {
      return
    }
    let socket: Socket | undefined
    let writeAtom: ((atom: MP4Atom) => void) | undefined
    let timer: NodeJS.Timeout | undefined
    let closed = false
    const close = (): void => {
      if (closed) {
        return
      }
      closed = true
      clearTimeout(timer)
      run.readers.delete(close)
      if (writeAtom) {
        run.events.removeListener('atom', writeAtom)
      }
      closeListener(server)
      socket?.destroy()
    }
    const server = createServer(connection => {
      const buffered = this.bufferedVideo(run, requestedPrebuffer)
      if (closed || socket || !buffered) {
        connection.destroy()
        if (!socket) close()
        return
      }
      socket = connection
      clearTimeout(timer)
      server.close()
      socket.once('close', close)
      socket.once('error', close)
      writeAtom = atom => { connection.write(Buffer.concat([atom.header, atom.data])) }
      buffered.forEach(writeAtom)
      run.events.on('atom', writeAtom)
    })
    run.readers.add(close)
    try {
      const port = await listenLocal(server, run.controller.signal)
      run.controller.signal.throwIfAborted()
      timer = setTimeout(close, READER_CONNECT_TIMEOUT_MS)
      return ['-f', 'mp4', '-i', `tcp://127.0.0.1:${port}`]
    } catch (err) {
      close()
      if (!run.controller.signal.aborted) {
        this.log.warn(`Could not open prebuffer reader: ${err}`, this.cameraName)
      }
    }
  }
}
