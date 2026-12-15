// How a frame the helper made reaches the screen. The mod only calls these four methods, so the
// ring of files can be swapped for a direct API (setImage, if Herdr ships it) without touching the
// session code or the backend.
//
//   frame(state, cx)   a new frame was written (state.slot, state.seq)
//   element(w, h)      what to draw in a w×h box
//   reset()            nothing on show (stop, error, another device)
//   shown              frames brought to the top in the last two seconds, for the fps readout
//
// FileRing: Herdr's image() reads files under ~/.config/herdr-app and reloads one ~175 ms after it
// changes, drawing nothing meanwhile; it never forgets a path it loaded. So the helper rotates
// through RING fixed files per view (the same names every session: no memory growth), all of them
// are stacked, and a file is moved to the top only once its new picture has had time to load.
import { image, div } from "gpui-kit";

export const RING = 12, RELOAD_MS = 200;
export const ringFile = (view, slot) => `mods/devices-frames/${view}-${slot}.jpg`;

export class FileRing {
  constructor(view, { reloadMs = RELOAD_MS, ring = RING } = {}) {
    this.view = view; this.reloadMs = reloadMs; this.ring = ring;
    this.reset();
  }
  reset() {
    this.stack = []; // slots, bottom to top; the last is on show
    this.lastSeq = 0;
    this.epoch = (this.epoch ?? 0) + 1; // promotions scheduled before a reset are ignored
    this.shownAt = [];
    this.total = 0;
  }
  frame(state, cx) {
    if (!(state?.seq > this.lastSeq) || !(state.slot >= 0 && state.slot < this.ring)) return;
    this.lastSeq = state.seq;
    const slot = state.slot, epoch = this.epoch;
    cx.timer.after(this.reloadMs, (cx) => {
      if (epoch !== this.epoch) return;
      this.stack = [...this.stack.filter((s) => s !== slot), slot];
      const now = Date.now();
      this.shownAt.push(now);
      this.total++;
      while (this.shownAt.length && now - this.shownAt[0] > 2000) this.shownAt.shift();
      cx.notify();
    });
  }
  get shown() {
    const now = Date.now();
    return this.shownAt.filter((t) => now - t <= 2000).length / 2;
  }
  element(w, h) {
    return div().relative().w(w).h(h).children(this.stack.map((s) => image(ringFile(this.view, s)).absolute().top(0).left(0).w(w).h(h)));
  }
}

/** The largest w×h with the frame's aspect ratio that fits in the box. */
export function fit(box, frame) {
  if (!(box?.width > 0 && box?.height > 0 && frame?.width > 0 && frame?.height > 0)) return null;
  const k = Math.min(box.width / frame.width, box.height / frame.height);
  // The epsilon: 1560 × (400 / 1560) is 399.99… in floating point, and must stay 400.
  return { width: Math.floor(frame.width * k + 1e-6), height: Math.floor(frame.height * k + 1e-6) };
}
