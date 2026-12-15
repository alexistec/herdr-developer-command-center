// herdr-local: keep question and answer text out of shared.json once a card is over.
// Herdr persists every shared value to ~/.config/herdr-app/shared.json, and the panel and the
// engine (two mods) can only talk through it, so an open card's text is on disk while it is open.
// Once a card is delivered, stale or dismissed, its text fields are emptied: what is left is
// metadata (agent, space, kind, state, times, "option #n" / "free text"). Failed cards keep their
// text while Retry can still use it (the engine turns them stale after 10 minutes at most).
const FINISHED = new Set(["delivered", "stale", "dismissed"]);

export function scrubbed(a) {
  const choice = a.chosen?.text != null ? { text: null } : a.chosen?.n != null ? { n: a.chosen.n } : null;
  const answer = a.state !== "delivered" ? null : choice?.n != null ? `option #${choice.n}` : choice ? "free text" : "sent";
  return { ...a, question: "", options: [], questions: [], msg: "", context: "", raw: "", answer, chosen: choice,
    error: a.error ? "error" : null, scrubbed: true };
}

// `ready(a)`: the card may lose its text now (e.g. its decision is already logged).
export function scrubFinished(asks, ready = () => true) {
  let changed = false;
  const out = asks.map((a) => {
    if (a.scrubbed || !FINISHED.has(a.state) || !ready(a)) return a;
    changed = true; return scrubbed(a);
  });
  return changed ? out : null;
}

// The engine brings a stale dialog card back to pending when the dialog is in fact still up; a
// scrubbed card has no text left to show, so it is dropped and the next tick makes it afresh.
export function dropRevived(asks) {
  const out = asks.filter((a) => !(a.scrubbed && (a.state === "pending" || a.state === "sending")));
  return out.length === asks.length ? null : out;
}
