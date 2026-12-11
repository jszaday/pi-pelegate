import { bytes, section } from "../fields.ts";

export const transcriptSection = section({
  maxBytes: bytes({
    default: 16384,
    minimum: 1024,
    maximum: 1048576,
    description: "Most bytes one read_agent_transcript call returns.",
  }),
  toolResultMaxBytes: bytes({
    default: 4096,
    minimum: 256,
    maximum: 1048576,
    description: "Most bytes of a single tool result shown in a transcript.",
  }),
  sessionFileMaxBytes: bytes({
    default: 67108864,
    minimum: 1048576,
    maximum: 1073741824,
    description:
      "Most bytes of a session file the transcript reader reads; a larger file is read from its tail, and the window's partial first line is dropped.",
  }),
});
