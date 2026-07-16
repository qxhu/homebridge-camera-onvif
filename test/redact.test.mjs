import assert from 'node:assert/strict'
import test from 'node:test'
import { redactUrlCredentials } from '../dist/redact.js'

test('redacts RTSP URL credentials without changing the destination', () => {
  assert.equal(redactUrlCredentials('rtsp://user:secret@camera.local:554/stream'), 'rtsp://***@camera.local:554/stream')
})
