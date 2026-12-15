// A stand-in for gpui-kit and gpui-base: every element is a chainable no-op.
const el = () => new Proxy(function () {}, { get: (_t, k) => (k === "then" ? undefined : () => el()), apply: () => el() });
export class View {}
export const div = el, svg = el, image = el, h_flex = el, v_flex = el;
export class InputState { constructor() { this.value = ""; } }
export const Input = el;
