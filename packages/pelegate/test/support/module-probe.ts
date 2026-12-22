// Preloaded (`node --import`) into a CLI process under test: records the URL of every module the
// process loads, in the file named by PELEGATE_TEST_MODULES, and makes the module whose path ends with
// PELEGATE_TEST_FAIL_MODULE fail to load, as a broken install would.

import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";

const record = process.env.PELEGATE_TEST_MODULES;
const fail = process.env.PELEGATE_TEST_FAIL_MODULE;

registerHooks({
  load(url, context, nextLoad) {
    if (fail !== undefined && url.endsWith(fail)) throw new Error(`broken module ${fail}`);
    if (record !== undefined && url.startsWith("file:")) appendFileSync(record, `${url}\n`);
    return nextLoad(url, context);
  },
});
