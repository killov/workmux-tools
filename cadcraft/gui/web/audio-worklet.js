// GENERATED from craft-common/gui/web/audio-worklet.js by craft-common/sync.mjs — do not edit, run the sync instead.
// Plays s16le stereo chunks as they arrive. Starts after a small reserve and drops what makes it late.

const RESERVE = 48_000 * 0.08; // frames before playback starts, and again after it ran dry
const MAX_QUEUED = 48_000 * 0.4;

class PcmPlayer extends AudioWorkletProcessor {
  chunks = [];
  queued = 0;
  offset = 0;
  playing = false;

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      const chunk = new Int16Array(data);
      this.chunks.push(chunk);
      this.queued += chunk.length / 2;
      while (this.queued > MAX_QUEUED) this.next();
      if (this.queued >= RESERVE) this.playing = true;
    };
  }

  next() {
    this.queued -= this.chunks.shift().length / 2 - this.offset;
    this.offset = 0;
  }

  process(_inputs, [[left, right]]) {
    for (let i = 0; this.playing && i < left.length; i++) {
      const chunk = this.chunks[0];
      if (!chunk) {
        this.playing = false;
        break;
      }
      left[i] = chunk[2 * this.offset] / 32768;
      right[i] = chunk[2 * this.offset + 1] / 32768;
      this.offset++;
      this.queued--;
      if (2 * this.offset === chunk.length) {
        this.chunks.shift();
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("pcm-player", PcmPlayer);
