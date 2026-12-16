#!/usr/bin/env node
// The `pelegate` command npm links. It sits outside src/ and dist/ so that `bin` in the source
// package.json names a file that exists in a checkout and in the packed tarball alike: `npm publish`
// uploads the source manifest (read again after postpack restores it), and a registry install links
// commands from that uploaded copy, not from the tarball's rewritten package.json (#217). A checkout
// runs the TypeScript source, so it needs no build; the tarball ships only the compiled dist/ (#60).
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const source = new URL("../src/cli/main.ts", import.meta.url);
const built = new URL("../dist/cli/main.js", import.meta.url);
const entry = [source, built].find((url) => existsSync(url));
if (!entry) {
  console.error(
    `pelegate: broken install: neither ${fileURLToPath(source)} nor ${fileURLToPath(built)} exists. Action: reinstall the package (npm install --global @jszaday/pelegate), or run npm ci in a checkout.`,
  );
  process.exit(1);
}
await import(entry.href);
