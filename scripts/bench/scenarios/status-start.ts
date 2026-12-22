// The status tracker's start with hc answering: its own read, the subscribe snapshot and the list
// that follows it (#366). The tracker is stopped, unmeasured, before each start.
import { statusEventScenario } from "../status-event-scenario.ts";

export default statusEventScenario({
  name: "status-start",
  unit: "tracker start",
  prepare: ({ tracker }) => tracker.stop(),
  event: ({ tracker }) => tracker.start(),
});
