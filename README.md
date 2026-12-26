# homebridge-camera-onvif

ONVIF-native camera platform for Homebridge.

This plugin discovers camera channels from one or more ONVIF NVRs or standalone cameras, resolves
their RTSP streams through ONVIF, and exposes them as HomeKit camera accessories. HomeKit live view
and HomeKit Secure Video use the same ffmpeg-based streaming and recording pipeline as the standard
Homebridge camera plugins, while discovery and motion eventing come from ONVIF instead of static
per-camera RTSP configuration.

## Features

- Multi-source ONVIF discovery with one config entry per NVR or camera.
- Per-channel HomeKit accessories with stable identities.
- Main/sub stream selection for live view and HKSV recording.
- ONVIF PullPoint event polling for motion, person, vehicle, and face topics, mapped to HomeKit
  motion events. Matches the topic spelling each vendor uses (`CellMotionDetector`, `MotionDetector`,
  `MotionDetection`, `MotionAlarm`, `PeopleDetect`, `PersonDetect`, `VehicleDetect`, `FaceDetect`, ...)
  and refreshes a dropped subscription quietly instead of logging an error every few minutes.
- Optional HomeKit Secure Video recording with continuous prebuffer.
- Per-stream rotation and aspect-ratio correction for cameras whose encoded video does not match
  reported metadata.
- Custom Homebridge UI for discovery, naming, stream selection, and common advanced settings.
- Manual local HTTP motion trigger endpoint for testing.

## Configuration

Use the plugin settings page in Homebridge whenever possible. The settings page can discover channels
from an ONVIF source and write the `sources` and `cameras` entries for you.

Minimal JSON shape:

```json
{
  "platform": "Camera-ONVIF",
  "name": "Camera ONVIF",
  "sources": [
    {
      "host": "192.168.1.10",
      "port": 8000,
      "username": "camera-user",
      "password": "camera-password"
    }
  ],
  "defaults": {
    "streamQuality": "sub",
    "recordingStreamQuality": "same",
    "recording": true,
    "audio": true
  },
  "cameras": [
    {
      "sourceHost": "192.168.1.10",
      "sourcePort": 8000,
      "channelToken": "000",
      "name": "Front Door"
    }
  ]
}
```

## Notes

- ONVIF `GetStreamUri` often returns RTSP URLs without credentials. The plugin adds the configured
  ONVIF username/password to the RTSP URL before passing it to ffmpeg, and redacts credentials from
  logs.
- ONVIF devices differ in how reliably they support WS-Discovery and PullPoint event polling. Manual
  host entry is the reliable discovery path.
- Some devices drop their PullPoint subscription every few minutes and answer the next pull with an
  ONVIF `SOAP-ENV:Sender` fault. The plugin treats that as a subscription refresh (debug log) and
  re-subscribes immediately; real errors are logged as warnings with an exponential backoff (5 s to
  60 s). Both are configurable per source: `events: false` skips the event subscription for a device
  entirely (the HomeKit motion sensor and manual-test switch/endpoint still work), and
  `eventRetryMode: "fixed"` retries every 5 s regardless, which is handy when debugging a device's
  event service.
- HomeKit camera pairing state is controlled by Homebridge/HAP. If Apple Home keeps broken state for
  a camera, set `homekitId` on that camera to intentionally publish it as a fresh accessory identity.

## Development

```sh
npm install
npm test
npm run build
```

Packaging for a Homebridge host:

```sh
npm pack
```
