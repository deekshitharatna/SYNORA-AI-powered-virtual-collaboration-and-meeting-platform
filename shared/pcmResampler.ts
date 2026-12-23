/**
 * Stateful, phase-continuous audio resampler producing signed 16-bit PCM (little-endian Int16Array).
 *
 * Preserves fractional sample phase and boundary samples across consecutive Web Audio blocks
 * (including 128-sample AudioWorklet quanta) so downsampling 48 kHz / 44.1 kHz microphone audio
 * to 16 kHz never truncates trailing samples or introduces inter-block discontinuities.
 */
export const DEFAULT_TARGET_PCM_SAMPLE_RATE = 16_000;

export function floatToInt16Pcm(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample));
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
}

export class ContinuousPcm16Downsampler {
  private readonly targetSampleRate: number;
  private lastInputSampleRate: number | null = null;
  private prevSample = 0;
  private hasPrevSample = false;
  private cursor = 0;

  constructor(targetSampleRate = DEFAULT_TARGET_PCM_SAMPLE_RATE) {
    this.targetSampleRate = targetSampleRate;
  }

  reset(): void {
    this.lastInputSampleRate = null;
    this.prevSample = 0;
    this.hasPrevSample = false;
    this.cursor = 0;
  }

  push(input: Float32Array, inputSampleRate: number): Int16Array {
    if (input.length === 0 || !Number.isFinite(inputSampleRate) || inputSampleRate <= 0) {
      return new Int16Array(0);
    }

    if (this.lastInputSampleRate !== null && this.lastInputSampleRate !== inputSampleRate) {
      this.reset();
    }
    this.lastInputSampleRate = inputSampleRate;

    if (inputSampleRate === this.targetSampleRate) {
      const direct = new Int16Array(input.length);
      for (let i = 0; i < input.length; i += 1) {
        direct[i] = floatToInt16Pcm(input[i]);
      }
      this.prevSample = input[input.length - 1];
      this.hasPrevSample = true;
      this.cursor = 0;
      return direct;
    }

    const step = inputSampleRate / this.targetSampleRate;
    const maxPossible = Math.ceil((input.length + 2) / step) + 2;
    const out = new Int16Array(maxPossible);
    let outIndex = 0;
    const maxReadablePos = input.length - 1;

    while (this.cursor <= maxReadablePos) {
      let sampleValue: number;
      if (this.cursor < 0) {
        // Interpolate between prevSample (at -1) and input[0] (at 0)
        const frac = 1 + this.cursor; // in (0, 1)
        const s0 = this.hasPrevSample ? this.prevSample : input[0];
        const s1 = input[0];
        sampleValue = s0 + (s1 - s0) * frac;
      } else {
        const idx0 = Math.floor(this.cursor);
        const frac = this.cursor - idx0;
        if (frac <= 1e-9 || idx0 >= maxReadablePos) {
          sampleValue = input[idx0];
        } else {
          const s0 = input[idx0];
          const s1 = input[idx0 + 1];
          sampleValue = s0 + (s1 - s0) * frac;
        }
      }

      out[outIndex] = floatToInt16Pcm(sampleValue);
      outIndex += 1;
      this.cursor += step;
    }

    // Carry remainder into next block: invariant keeps cursor > -1
    this.prevSample = input[input.length - 1];
    this.hasPrevSample = true;
    this.cursor -= input.length;

    return outIndex === maxPossible ? out : out.slice(0, outIndex);
  }
}
