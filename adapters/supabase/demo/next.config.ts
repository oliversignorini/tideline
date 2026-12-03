import type { NextConfig } from "next";

// The workspace packages ship TypeScript source.
const config: NextConfig = {
  transpilePackages: ["@tideline/supabase", "@tideline/protocol"],
  // The repo has its own AGENTS.md; next dev would write another here.
  agentRules: false,
};

export default config;
