// `pnpm reference-server [port]`: the notes demo on the reference server, for `pnpm conformance`.
import { createDemoServer } from "../demo.ts";

const port = Number(process.argv[2] ?? 4100);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error("usage: pnpm reference-server [port]");
  process.exit(2);
}
try {
  const { url } = await createDemoServer().listen(port);
  console.log(
    `reference server at ${url} (users: Bearer ann and Bearer dan a, Bearer bob b, Bearer cat reads both)`,
  );
} catch (e) {
  console.error(`can't listen on ${port}: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
