// How sharp the picture is drawn: a little less when the frames come too slowly, and back when that did not help.
// A phone that saves its battery draws at most 30 frames a second, however small the picture: then less sharp costs
// beauty and wins nothing. So every step down is a trial, and one that brings no speed is undone, for good.
export class Tune {
  constructor(want = 38) { this.want = want; this.reset(); }
  reset() { this.k = 1; this.slow = []; this.trial = null; this.done = false; }
  // fps of the last moment -> the new sharpness (0.6 to 1), or null when nothing changes
  see(fps) {
    if (this.done) return null;
    if (this.trial) {
      const t = this.trial; if (++t.n < 2) return null; // the first moment after a change is spent on the change itself
      t.sum += fps; if (t.n < 4) return null;
      this.trial = null; if (t.sum / 3 >= t.fps * 1.1) return null; // it helped: keep it
      this.done = true; this.k = t.from; return this.k;
    }
    this.slow = fps < this.want ? [...this.slow, fps] : []; if (this.slow.length < 4) return null;
    const was = this.slow.reduce((a, b) => a + b, 0) / this.slow.length; this.slow = []; if (this.k <= .62) return null;
    this.trial = { from: this.k, fps: was, n: 0, sum: 0 }; this.k = Math.max(.6, this.k * .85); return this.k;
  }
}
