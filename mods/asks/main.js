// herdr-local: the upstream Asks panel (./upstream/main.js, commit d6e2c3a + patch 0003) with
// submission guards. Every send still needs a click on a card (asks.accept is disabled by 0003).
//  - Duplicate guard: a card is answered only from its current shared state "pending" (or
//    "failed" through Retry); a second click while "sending" does nothing.
//  - preflight() (called by patch 0003 right before each `hc keys` / `hc send`): the terminal
//    is live, on the question's own turn, and still shows the same question (dialog) or still
//    waits (prose question); the card is still "sending". Otherwise nothing is typed and the
//    card becomes stale with the reason.
import Upstream from "./upstream/main.js";
import { readState } from "./upstream/state.js";

export default class Asks extends Upstream {
  current(ask, states) {
    const fresh = readState().asks.find((a) => a.id === ask?.id);
    return fresh && states.includes(fresh.state) ? fresh : null;
  }

  answer(ask, option, cx) {
    const fresh = this.current(ask, this.retrying === ask?.id ? ["pending", "failed"] : ["pending"]);
    if (!fresh) return;
    return super.answer(fresh, option, cx);
  }

  sendText(ask, text, cx) {
    const fresh = this.current(ask, this.retrying === ask?.id ? ["pending", "failed"] : ["pending"]);
    if (!fresh) return;
    return super.sendText(fresh, text, cx);
  }

  retry(ask, cx) {
    const fresh = this.current(ask, ["failed"]);
    if (!fresh) return;
    this.retrying = fresh.id;
    try { return super.retry(fresh, cx); } finally { this.retrying = null; }
  }

  async preflight(ask, sentTurn, mode) {
    const fail = (why) => { const e = new Error(`Not sent: ${why}. Nothing was typed.`); e.notSent = true; throw e; };
    const card = readState().asks.find((a) => a.id === ask.id);
    if (!card || card.state !== "sending") fail("the card changed");
    const g = await this.probe(ask.address);
    if (!g || g.state === "gone") fail("the agent is gone");
    if ((g.turn ?? 0) !== (ask.turn ?? 0) || (g.turn ?? 0) > sentTurn) fail("the agent moved on to another turn");
    if (mode === "dialog") {
      if (g.state !== "blocked" || g.msg !== ask.msg) fail("the question is no longer on screen");
    } else if (!(g.state === "idle" || g.state === "done" || (ask.stopped && g.state === "error"))) {
      fail("the agent is no longer waiting");
    }
  }
}
