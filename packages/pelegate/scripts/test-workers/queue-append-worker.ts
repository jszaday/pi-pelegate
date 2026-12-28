// Child-process helper (kept outside test/ so node --test does not run it as a test) for the
// claude-queue concurrency test: appends `count` injections tagged `<tag>:<i>` to the queue in
// `<directory>` through its own FileQueue, so two workers race on sequence allocation as the MCP
// server and a Stop hook do. Arguments: <directory> <anchor> <tag> <count>.

import { FileQueue, parseInjection } from "../../src/adapters/claude-queue.ts";

const [directory, anchor, tag, count] = process.argv.slice(2) as [string, string, string, string];
const queue = new FileQueue({ directory, anchor, parse: parseInjection });
for (let i = 0; i < Number(count); i++)
  queue.append({ text: `${tag}:${i}`, mode: "prompt", at: i });
