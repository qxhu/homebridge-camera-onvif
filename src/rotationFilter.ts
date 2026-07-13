import type { AspectRatioMode, RotationCorrection } from './settings.js'

// Maps a rotation/aspect-ratio correction choice to an ffmpeg filter fragment. '180' uses
// hflip,vflip rather than a double transpose - same result, reads more clearly as "180". Only
// aspectRatioMode 'pad' produces a filter fragment here - 'native' mode instead changes which
// resolutions streamingDelegate.ts declares to HomeKit (see buildResolutionList there), so ffmpeg's
// own aspect-preserving scale-to-fit lands exactly on the negotiated frame with no bars needed.
// The pad expression is dynamic (iw/ih/ow/oh) so one string works at any resolution, and is
// bidirectional: wide sources get height-padded (letterboxed), narrow/4:3 sources get width-padded
// (pillarboxed) - verified against real camera output for both cases. Shared between platform.ts
// (applies it to the real ffmpeg pipeline) and the settings UI's /preview endpoint (applies it to a
// single-frame capture so users can visually confirm before saving).
export function buildCorrectionFilter(rotation: RotationCorrection, aspectRatioMode: AspectRatioMode): string | undefined {
  const parts: string[] = []
  if (rotation === '90cw') parts.push('transpose=1')
  else if (rotation === '90ccw') parts.push('transpose=2')
  else if (rotation === '180') parts.push('hflip', 'vflip')

  if (aspectRatioMode === 'pad') {
    parts.push("pad='if(gte(iw/ih,16/9),iw,ih*16/9)':'if(gte(iw/ih,16/9),iw*9/16,ih)':(ow-iw)/2:(oh-ih)/2:black")
  }

  return parts.length ? parts.join(',') : undefined
}
