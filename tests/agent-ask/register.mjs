// Test-only module hooks: "herdr", "gpui-kit" and "gpui-base" resolve to the stubs in this folder.
import { register } from "node:module";
register("./loader.mjs", import.meta.url);
