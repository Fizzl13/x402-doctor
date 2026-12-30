// How sharp the picture is drawn: less sharp when the frames come too slowly, and back when that did not help.
// A phone that saves its battery draws at most 30 frames a second, however small the picture: then less sharp costs
// beauty and wins nothing. A screen only takes a frame when it is ready for one (60, 30 or 20 a second), so one small
// step often shows no gain where three do. So a trial goes down to the end, 0.6, and only then says: no use, back.
export class Tune {
  constructor(want = 38) { this.want = want; this.reset(); }
  reset() { this.k = 1; this.slow = []; this.trial = null; this.done = false; }
  // fps of the last moment -> the new sharpness (0.6 to 1), or null when nothing changes
  see(fps) {
    if (this.done) return null;
    const t = this.trial;
    if (t) {
      if (++t.n < 2) return null; // the first moment after a change is spent on the change itself
      t.sum += fps; if (t.n < 4) return null;
      const now = t.sum / 3; t.n = 0; t.sum = 0;
      if (now >= t.fps * 1.1) { this.trial = null; return null; } // it helped: keep it, and look again when it is still slow
      if (this.k > .6) return this.k = Math.max(.6, this.k * .85);
      this.done = true; this.trial = null; return this.k = t.from;
    }
    this.slow = fps < this.want ? [...this.slow, fps] : []; if (this.slow.length < 4) return null;
    const was = Math.max(...this.slow); // the best of them: one bad moment, such as the very first, must not make the trial look good
    this.slow = []; if (this.k <= .6) return null;
    this.trial = { from: this.k, fps: was, n: 0, sum: 0 }; return this.k = Math.max(.6, this.k * .85);
  }
}
