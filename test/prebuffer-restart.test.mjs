import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { PreBuffer } from '../dist/prebuffer.js'
import { RecordingDelegate } from '../dist/recordingDelegate.js'

function makeLog() {
  const lines = { debug: [], info: [], warn: [], error: [] }
  const log = { lines }
  for (const level of Object.keys(lines)) {
    log[level] = (...args) => lines[level].push(args.join(' '))
  }
  return log
}

// A stand-in for ffmpeg: ignores its arguments and just idles, so the PreBuffer sees a live child
// process. Tests kill it to simulate the camera stream dropping / ffmpeg crashing.
function makeFakeFfmpeg(dir) {
  const script = join(dir, 'fake-ffmpeg.sh')
  writeFileSync(script, '#!/bin/sh\nexec sleep 30\n')
  chmodSync(script, 0o755)
  return script
}

async function waitFor(condition, timeoutMs = 5000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (condition()) {
      return
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('timed out waiting for condition')
}

test('restarts the prebuffer ffmpeg after it exits unexpectedly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prebuffer-test-'))
  const pb = new PreBuffer(makeLog(), '', 'TestCam', makeFakeFfmpeg(dir), 15000)
  pb.restartBackoffMs = 50
  t.after(() => {
    pb.release()
    rmSync(dir, { recursive: true, force: true })
  })

  const first = await pb.startPreBuffer()
  assert.equal(pb.isRunning, true)
  const firstPid = first.process.pid
  assert.ok(firstPid)

  // Simulate the prebuffer ffmpeg dying on its own.
  first.process.kill('SIGKILL')
  await waitFor(() => !pb.isRunning)

  // The stale session must be forgotten, and a replacement spawned without any caller asking.
  await waitFor(() => pb.isRunning)
  const second = await pb.startPreBuffer()
  assert.notEqual(second.process.pid, firstPid)
})

test('a failed spawn never appears live and is retried', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prebuffer-test-'))
  const log = makeLog()
  const executable = join(dir, 'fake-ffmpeg.sh')
  const pb = new PreBuffer(log, '', 'TestCam', executable)
  pb.restartBackoffMs = 100
  t.after(() => {
    pb.release()
    rmSync(dir, { recursive: true, force: true })
  })

  assert.equal(await pb.startPreBuffer(), undefined)
  assert.equal(pb.isRunning, false)
  assert.equal(await pb.getVideo(4000), undefined)
  assert.ok(log.lines.warn.some(line => line.includes('ENOENT')))

  makeFakeFfmpeg(dir)
  await waitFor(() => pb.isRunning)
})

test('release during startup closes the listener without spawning ffmpeg', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prebuffer-test-'))
  const log = makeLog()
  const pb = new PreBuffer(log, '', 'TestCam', makeFakeFfmpeg(dir))
  t.after(() => {
    pb.release()
    rmSync(dir, { recursive: true, force: true })
  })

  const startup = pb.startPreBuffer()
  const server = pb.run.server
  pb.release()
  assert.equal(await startup, undefined)
  assert.equal(await pb.startPreBuffer(), undefined)
  assert.equal(server.listening, false)
  assert.equal(pb.isRunning, false)
  assert.deepEqual(log.lines.info, [])
})

function box(type, payload = '') {
  const result = Buffer.alloc(8 + Buffer.byteLength(payload))
  result.writeUInt32BE(result.length)
  result.write(type, 4)
  result.write(payload, 8)
  return result
}

test('readers need a complete fragment and are closed when their producer dies', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prebuffer-test-'))
  const pb = new PreBuffer(makeLog(), '', 'TestCam', makeFakeFfmpeg(dir))
  t.after(() => {
    pb.release()
    rmSync(dir, { recursive: true, force: true })
  })

  const session = await pb.startPreBuffer()
  const producer = connect(session.server.address().port, '127.0.0.1')
  await once(producer, 'connect')
  const partial = Buffer.concat([box('ftyp'), box('moov'), box('moof')])
  producer.write(partial)
  await waitFor(() => pb.run.fragmentStarted)
  assert.equal(await pb.getVideo(4000), undefined)

  const mdat = box('mdat', 'test-fragment')
  producer.write(mdat)
  await waitFor(() => !pb.run.fragmentStarted)
  const activeInput = await pb.getVideo(4000)
  const unusedInput = await pb.getVideo(4000)
  const active = connect(Number(new URL(activeInput.at(-1)).port), '127.0.0.1')
  const activeClosed = once(active, 'close')
  const chunks = []
  active.on('data', chunk => chunks.push(chunk))
  await waitFor(() => Buffer.concat(chunks).length >= partial.length + mdat.length)
  assert.deepEqual(Buffer.concat(chunks), Buffer.concat([partial, mdat]))

  session.process.kill('SIGKILL')
  await activeClosed
  assert.equal(await pb.getVideo(4000), undefined)
  const stale = connect(Number(new URL(unusedInput.at(-1)).port), '127.0.0.1')
  await assert.rejects(once(stale, 'connect'), { code: 'ECONNREFUSED' })
})

test('recording requests during backoff use the direct source without relaunching the prebuffer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prebuffer-test-'))
  const log = makeLog()
  const source = '-i rtsp://camera.invalid/recording'
  const api = new EventEmitter()
  const delegate = new RecordingDelegate(log, 'TestCam', { prebuffer: true, recordingSource: source }, api, {}, makeFakeFfmpeg(dir))
  t.after(() => {
    api.emit('shutdown')
    rmSync(dir, { recursive: true, force: true })
  })
  await delegate.startPreBuffer()
  const pb = delegate.preBuffer
  const session = await pb.startPreBuffer()
  session.process.kill('SIGKILL')
  await waitFor(() => !pb.isRunning)
  const retry = pb.restartTimer
  assert.ok(retry)

  const inputs = []
  delegate.startFFMPegFragmetedMP4Session = async (_executable, input) => {
    inputs.push(input)
    throw new Error('test stops before recording ffmpeg is spawned')
  }
  await delegate.updateRecordingConfiguration({
    audioCodec: { type: 0, bitrate: 32, audioChannels: 1 },
    videoCodec: { parameters: { profile: 0, level: 0, bitRate: 300 }, resolution: [640, 480, 15] },
    mediaContainerConfiguration: { fragmentLength: 4000 },
  })
  for (const streamId of [1, 2]) {
    for await (const _ of delegate.handleRecordingStreamRequest(streamId)) { /* drain */ }
  }
  assert.deepEqual(inputs, [source.split(' '), source.split(' ')])
  assert.equal(pb.restartTimer, retry)
  assert.equal(pb.isRunning, false)
})

test('release() stops the prebuffer and prevents a restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prebuffer-test-'))
  const pb = new PreBuffer(makeLog(), '', 'TestCam', makeFakeFfmpeg(dir), 15000)
  pb.restartBackoffMs = 50
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const session = await pb.startPreBuffer()
  pb.release()
  await waitFor(() => session.process.exitCode !== null || session.process.signalCode !== null)
  await new Promise(resolve => setTimeout(resolve, 200))

  assert.equal(pb.released, true)
  assert.equal(pb.isRunning, false)
})
