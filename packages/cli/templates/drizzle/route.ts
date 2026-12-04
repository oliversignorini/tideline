import { sync } from "@/lib/tideline/server";

// tideline's pull, push and stream (lib/tideline/server.ts): the URL the browser's client opens on.
export const dynamic = "force-dynamic";
export const GET = (req: Request) => sync().GET(req);
export const POST = (req: Request) => sync().POST(req);
