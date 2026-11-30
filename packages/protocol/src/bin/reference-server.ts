// `pnpm reference-server [port]`: the notes demo on the reference server, for `pnpm conformance`.
import { createDemoServer } from "../demo.ts";

const port = Number(process.argv[2] ?? 4100);
const { url } = await createDemoServer().listen(port);
console.log(`reference server at ${url} (users: Bearer ann reads a, Bearer bob reads b)`);
