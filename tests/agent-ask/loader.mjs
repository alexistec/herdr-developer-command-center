const STUBS = { herdr: new URL("./herdr-stub.mjs", import.meta.url).href, "gpui-kit": new URL("./gpui-stub.mjs", import.meta.url).href, "gpui-base": new URL("./gpui-stub.mjs", import.meta.url).href };
export async function resolve(specifier, context, next) {
  return STUBS[specifier] ? { url: STUBS[specifier], shortCircuit: true } : next(specifier, context);
}
