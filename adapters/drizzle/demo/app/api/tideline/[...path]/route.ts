// tideline's routes under /api/tideline: the base URL the client and `pnpm conformance` point at.
import { drizzle } from "drizzle-orm/node-postgres";

import { createDemo } from "../../../../src/demo.ts";

const demo = createDemo(drizzle(process.env.DATABASE_URL!));

export const GET = demo.GET;
export const POST = demo.POST;
