// Camera URLs carry RTSP credentials because ffmpeg cannot use ONVIF's SOAP authentication.
// Never write those credentials into the persistent Homebridge log.
export function redactUrlCredentials(value: string): string {
  return value.replace(/([a-z][a-z\d+.-]*:\/\/)([^@/\s]+)@/gi, '$1***@')
}
