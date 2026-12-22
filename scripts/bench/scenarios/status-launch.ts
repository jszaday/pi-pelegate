// A launch seen through its terminal's `created` event, before any notice names its mailbox (#366).
// The launch's own writes are not measured; the tracker's read of the new child is.
import { statusEventScenario } from "../status-event-scenario.ts";

export default statusEventScenario({
  name: "status-launch",
  unit: "launch",
  prepare: async (world, i) => {
    await world.launchAgent(world.w, { label: `launched-${i}` });
  },
  adds: (launches) => launches,
});
