import { View, div } from "gpui-kit";

// Holds the frames the Devices pane shows while a session runs (deleted when it ends). Herdr
// refreshes images only in folders that are mods, and a write in the Devices mod's own folder would
// reload it, so the frames live here. This mod shows nothing and is in no layout.
export default class DevicesFrames extends View {
  render() {
    return div();
  }
}
