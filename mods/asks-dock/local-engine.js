// herdr-local: the upstream Asks engine with two decisions made here instead of upstream.
//  - inScope(t): only terminals in spaces listed in asks.json `scope.spaces` (ids or names) are
//    inspected. Empty or missing list: nothing is inspected. (Hook added by patch 0002.)
//  - classify(): "local" uses local-classify.js for finished-turn messages and nothing for
//    dialogs; "external" calls the upstream model classifier only when `external.enabled`
//    is true too; anything else returns null. No other path in the engine calls a model.
import { agents, spaces } from "herdr";
import { Engine } from "./upstream/engine.js";
import { localClassify } from "./local-classify.js";
import { dropRevived } from "./privacy.js";
import { update } from "./upstream/state.js";

export function spaceAllowed(config, spaceId, spaceName) {
  const allowed = config?.scope?.spaces;
  if (!Array.isArray(allowed) || !allowed.length || !spaceId) return false;
  return allowed.includes(spaceId) || (spaceName != null && allowed.includes(spaceName));
}

export class LocalEngine extends Engine {
  // A scrubbed card the engine revived (its dialog is still up) is dropped; the next tick makes a
  // fresh card with the dialog's text (privacy.js).
  tick(cx) {
    const r = super.tick(cx);
    update((s) => { const out = dropRevived(s.asks); if (out) s.asks = out; });
    return r;
  }

  inScope(t) {
    if (!this.config) return false;
    const agent = agents().find((a) => a.address === t.address);
    const id = agent?.space ?? t.labels?.["herdr.space"] ?? null;
    const name = agent?.space_name ?? spaces().find((s) => s.id === id)?.name ?? null;
    return spaceAllowed(this.config, id, name);
  }

  async classify(text, ask, mode = "dialog") {
    const c = this.config ?? {};
    if (c.classify === "external" && c.external?.enabled === true) {
      const backend = c.external.backend === "codex" ? "codex" : "claude";
      if (this.config.classifier !== backend) { this.config = { ...c, classifier: backend }; this._backend = undefined; }
      return super.classify(text, ask, mode);
    }
    if (c.classify === "local" && mode === "message") return localClassify(text);
    return null;
  }
}
