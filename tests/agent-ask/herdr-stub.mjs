// A stand-in for Herdr's "herdr" module, driven by the tests through globalThis.__herdr. It never runs a
// program, never talks to Herdr and never touches a terminal.
const H = (globalThis.__herdr ??= { store: new Map(), terminals: [], agents: [], focused: null, notices: [], execCalls: [] });
export const shared = (k) => H.store.get(k) ?? null;
export const setShared = (k, v) => { H.store.set(k, JSON.parse(JSON.stringify(v))); };
export const readTextFile = async () => { throw new Error("no file in tests"); };
export const appHome = () => "/nonexistent/herdr-app";
export const terminals = () => H.terminals;
export const agents = () => H.agents;
export const spaces = () => [];
export const focused = () => H.focused;
export const exec = (...a) => H.exec(...a);
export const hc = (...a) => H.hc(...a);
export const notify = (n) => { H.notices.push(n); return null; };
export const run = () => null;
export const theme = () => new Proxy({}, { get: (_t, k) => String(k) });
export const layout = () => ({});
export const settings = () => ({});
export const window = () => ({ visible: true });
export const nextCommand = () => new Promise(() => {});
