// The hc event connection drops and comes back with nothing changed: the reconnect snapshot and the
// list that follows it (#366).
import { statusEventScenario } from "../status-event-scenario.ts";

export default statusEventScenario({
  name: "status-reconnect",
  unit: "hc reconnect",
  event: async ({ w }) => {
    w.hc.disconnect();
    w.hc.reconnect();
  },
});
