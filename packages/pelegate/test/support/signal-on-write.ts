// Preloaded (`node --import`) into a CLI process under test: when the process writes to an open file it
// gets the signal PELEGATE_TEST_SIGNAL after half of the text, however fast the machine is. With
// PELEGATE_TEST_NO_LINKS the file system has no hard links.

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const signal = process.env.PELEGATE_TEST_SIGNAL as NodeJS.Signals;
const write = fs.writeFileSync;
fs.writeFileSync = (target, data, options) => {
  if (typeof target !== "number") return write(target, data, options);
  const text = String(data);
  const half = Math.floor(text.length / 2);
  write(target, text.slice(0, half));
  process.kill(process.pid, signal);
  write(target, text.slice(half));
};
if (process.env.PELEGATE_TEST_NO_LINKS !== undefined)
  fs.linkSync = () => {
    throw Object.assign(new Error("no hard links"), { code: "EPERM" });
  };
syncBuiltinESMExports();
