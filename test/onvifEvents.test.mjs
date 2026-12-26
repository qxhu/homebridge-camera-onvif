import assert from 'node:assert/strict'
import test from 'node:test'

import { isRecoverableFault, parseMessage, retryDelayFor, topicKind } from '../dist/onvifEvents.js'

test('topicKind maps the event topics vendors actually publish', () => {
  const cases = [
    ['tns1:RuleEngine/CellMotionDetector/Motion', 'motion'],
    ['tns1:RuleEngine/MotionRegionDetector/Motion', 'motion'],
    ['tns1:VideoSource/MotionDetector', 'motion'],
    ['tns1:RuleEngine/MotionAlarm', 'motion'],
    ['tns1:RuleEngine/PeopleDetect/People', 'person'],
    ['tns1:RuleEngine/PersonDetect/Motion', 'person'],
    ['tns1:RuleEngine/VehicleDetect/Vehicle', 'vehicle'],
    ['tns1:RuleEngine/FaceDetect/Face', 'face'],
    // Not motion - must not create phantom motion events.
    ['tns1:Device/HardwareFailure/StorageFailure', undefined],
    ['tns1:RuleEngine/LineDetector/Crossed', undefined],
    ['tns1:Device/Trigger/DigitalInput', undefined],
  ]
  for (const [topic, expected] of cases) {
    assert.equal(topicKind(topic), expected, topic)
  }
})

test('parseMessage reads the Reolink pull point notification shape', () => {
  const event = parseMessage({
    topic: { _: 'tns1:RuleEngine/CellMotionDetector/Motion' },
    message: {
      message: {
        source: { simpleItem: [{ $: { Name: 'VideoSourceConfigurationToken', Value: '000' } }] },
        data: { simpleItem: [{ $: { Name: 'IsMotion', Value: 'true' } }] },
      },
    },
  })
  assert.deepEqual(event, {
    channelToken: '000',
    kind: 'motion',
    active: true,
    topic: 'tns1:RuleEngine/CellMotionDetector/Motion',
  })
})

test('parseMessage accepts the shape variants seen across devices', () => {
  const build = (topic, source, data) => ({
    topic,
    message: { message: { source, data } },
  })

  // plain string topic, numeric (leading-zero-coerced) channel token, boolean value
  assert.deepEqual(
    parseMessage(build('tns1:RuleEngine/PeopleDetect/People', { $: { Name: 'Source', Value: 100 } }, { simpleItem: { $: { Name: 'State', Value: true } } })),
    { channelToken: '100', kind: 'person', active: true, topic: 'tns1:RuleEngine/PeopleDetect/People' },
  )

  // "1" as the active flag, array of data items where only one is the flag
  assert.equal(
    parseMessage(build('tns1:RuleEngine/VehicleDetect/Vehicle',
      [{ $: { Name: 'VideoSourceToken', Value: '061' } }],
      [{ $: { Name: 'Rule', Value: 'MyRule' } }, { $: { Name: 'IsVehicle', Value: '1' } }])).active,
    true,
  )

  // the vendor-specific source item name fallback
  assert.equal(
    parseMessage(build('tns1:VideoSource/MotionDetector',
      { $: { Name: 'VideoSourceConfigurationToken', Value: '006' } },
      { $: { Name: 'IsMotion', Value: 'false' } })).channelToken,
    '006',
  )

  // whatever "IsMotion" said, a non-true value means inactive (Reolink sends an Initialized snapshot)
  assert.equal(
    parseMessage(build('tns1:RuleEngine/CellMotionDetector/Motion',
      { $: { Name: 'Source', Value: '000' } },
      { $: { Name: 'IsMotion', Value: 'false' } })).active,
    false,
  )

  // no source token -> cannot be mapped to a channel
  assert.equal(parseMessage(build('tns1:RuleEngine/CellMotionDetector/Motion', undefined, { $: { Name: 'IsMotion', Value: 'true' } })), undefined)

  // unrelated topic
  assert.equal(parseMessage(build('tns1:Device/HardwareFailure/StorageFailure', { $: { Name: 'Source', Value: '000' } }, undefined)), undefined)
})

test('isRecoverableFault only treats dropped-subscription SOAP faults as recoverable', () => {
  assert.equal(isRecoverableFault(new Error('pullMessages failed: ONVIF SOAP Fault: {"value":"SOAP-ENV:Sender"}')), true)
  assert.equal(isRecoverableFault(new Error('pullMessages failed', { cause: new Error('ONVIF SOAP Fault: {"value":"SOAP-ENV:Sender"}') })), true)
  assert.equal(isRecoverableFault(new Error('pullMessages failed: SubscriptionReference unknown')), true)
  // Real failures must stay visible as warnings and back off.
  assert.equal(isRecoverableFault(new Error('pullMessages failed: ECONNREFUSED 192.168.1.10:8000')), false)
  assert.equal(isRecoverableFault(new Error('createPullPointSubscription failed: ONVIF SOAP Fault: {"value":"SOAP-ENV:Receiver"}')), false)
  assert.equal(isRecoverableFault(new Error('pullMessages failed: 401 Unauthorized')), false)
})

test('retryDelayFor backs off unknown errors and refreshes recoverable faults immediately', () => {
  assert.equal(retryDelayFor(0, 'auto', false), 5000)
  assert.equal(retryDelayFor(1, 'auto', false), 10000)
  assert.equal(retryDelayFor(2, 'auto', false), 20000)
  assert.equal(retryDelayFor(3, 'auto', false), 40000)
  assert.equal(retryDelayFor(4, 'auto', false), 60000)
  assert.equal(retryDelayFor(10, 'auto', false), 60000) // capped
  // A dropped subscription is a refresh, not a failure worth backing off.
  assert.equal(retryDelayFor(4, 'auto', true), 5000)
  // Debug mode: retry at a fixed interval regardless.
  assert.equal(retryDelayFor(4, 'fixed', false), 5000)
})
