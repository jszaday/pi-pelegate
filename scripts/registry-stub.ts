// A throwaway npm registry on loopback for `scripts/pack-smoke.ts`: it accepts `npm publish` and
// serves what was published back to `npm install`, so the smoke test sees the manifest npm actually
// uploads (#217). Nothing is proxied; a package that was not published here is a 404. State lives in
// memory and dies with the process.
//   node scripts/registry-stub.ts    prints "listening <url>" on stdout once it accepts requests
import { createServer } from "node:http";

interface Packument {
  name: string;
  versions: Record<string, { dist?: Record<string, unknown> }>;
  _attachments?: Record<string, { data: string }>;
  [key: string]: unknown;
}

const packages = new Map<string, Packument>();
const tarballs = new Map<string, Buffer>();

const server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (chunk: Buffer) => chunks.push(chunk));
  req.on("end", () => {
    const path = decodeURIComponent(req.url ?? "/");
    const send = (status: number, body: unknown, type = "application/json") => {
      res.writeHead(status, { "content-type": type });
      res.end(type === "application/json" ? JSON.stringify(body) : (body as Buffer));
    };
    if (req.method === "PUT") {
      const doc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Packument;
      // One version and its tarball per publish.
      const [attachment] = Object.values(doc._attachments ?? {});
      const [version] = Object.keys(doc.versions);
      if (!attachment || !version)
        return send(400, { error: "expected one version and its tarball" });
      tarballs.set(`${doc.name}@${version}`, Buffer.from(attachment.data, "base64"));
      const previous = packages.get(doc.name);
      const { _attachments, ...rest } = doc;
      packages.set(doc.name, { ...rest, versions: { ...previous?.versions, ...doc.versions } });
      return send(201, { ok: true });
    }
    if (path.startsWith("/-/tarball/")) {
      const tarball = tarballs.get(path.slice("/-/tarball/".length));
      return tarball
        ? send(200, tarball, "application/octet-stream")
        : send(404, { error: "not found" });
    }
    const doc = packages.get(path.slice(1));
    if (!doc) return send(404, { error: "not found" });
    const { port } = server.address() as { port: number };
    const versions = Object.fromEntries(
      Object.entries(doc.versions).map(([version, manifest]) => {
        const tarball = `http://127.0.0.1:${port}/-/tarball/${encodeURIComponent(`${doc.name}@${version}`)}`;
        return [version, { ...manifest, dist: { ...manifest.dist, tarball } }];
      }),
    );
    return send(200, { ...doc, versions });
  });
});

server.listen(0, "127.0.0.1", () => {
  const { port } = server.address() as { port: number };
  console.log(`listening http://127.0.0.1:${port}/`);
});
