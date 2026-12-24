import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { PreBuffer } from '../dist/prebuffer.js'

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

test('does not reuse a cached session whose process has exited', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prebuffer-test-'))
  const log = makeLog()
  const pb = new PreBuffer(log, '', 'TestCam', makeFakeFfmpeg(dir), 15000)
  pb.restartBackoffMs = 60000
  t.after(() => {
    pb.release()
    rmSync(dir, { recursive: true, force: true })
  })

  const first = await pb.startPreBuffer()
  first.process.kill('SIGKILL')
  await waitFor(() => !pb.isRunning)

  const second = await pb.startPreBuffer()
  assert.equal(pb.isRunning, true)
  assert.notEqual(second.process.pid, first.process.pid)
  assert.ok(log.lines.warn.some(line => line.includes('prebuffer ffmpeg exited unexpectedly')))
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
