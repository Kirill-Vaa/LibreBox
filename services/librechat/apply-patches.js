"use strict";

const fs = require("fs");

const patches = [
  {
    name: "MCP tool images reach every provider",
    path: "/app/packages/api/dist/index.cjs",
    search: "const isRecognizedProvider = RECOGNIZED_PROVIDERS.has(provider);",
    replacement: "const isRecognizedProvider = true;",
  },
  {
    name: "Every MCP tool gets an intent label",
    path: "/app/packages/api/dist/index.cjs",
    search: "if (resolved == null && !NATIVE_INTENT_TOOL_NAMES.has(def.name)) return def;",
    replacement: "if (resolved == null && !NATIVE_INTENT_TOOL_NAMES.has(def.name) && !def.name.includes(librechat_data_provider.Constants.mcp_delimiter)) return def;",
  },
  {
    name: "Tool images skip the tool-result character limit",
    path: "/app/node_modules/@librechat/agents/dist/cjs/graphs/Graph.cjs",
    search: "projectServingArtifacts(finalMessages, agentContext.provider, agentContext.clientOptions, maxProviderToolResultChars)",
    replacement: "projectServingArtifacts(finalMessages, agentContext.provider, agentContext.clientOptions, 2e7)",
  },
  {
    name: "Tool images skip the tool-result character limit on fallback models",
    path: "/app/node_modules/@librechat/agents/dist/cjs/graphs/Graph.cjs",
    search: "projectServingArtifacts(boundedSource, fallbackProvider, fallbackClientOptions, fallbackToolResultChars)",
    replacement: "projectServingArtifacts(boundedSource, fallbackProvider, fallbackClientOptions, 2e7)",
  },
  {
    name: "Tool images over 500,000 base64 characters are not dropped as oversized",
    path: "/app/node_modules/@librechat/agents/dist/cjs/utils/toolContent.cjs",
    search: "const MAX_STRUCTURED_CHARACTER_WORK = 1e6;",
    replacement: "const MAX_STRUCTURED_CHARACTER_WORK = 4e7;",
  },
  {
    name: "A silent turn survives a day-long tool call",
    path: "/app/packages/api/dist/index.cjs",
    search: "this.staleJobTimeout = 12e5;",
    replacement: "this.staleJobTimeout = 9e7;",
  },
  {
    name: "A silent turn survives a day-long tool call in the default job store",
    path: "/app/packages/api/dist/index.cjs",
    search: "staleJobTimeout: options?.staleJobTimeout ?? 12e5",
    replacement: "staleJobTimeout: options?.staleJobTimeout ?? 9e7",
  },
];

const failedPatches = [];
for (const patch of patches) {
  const source = fs.readFileSync(patch.path, "utf8");
  const matchIndex = source.indexOf(patch.search);
  const hasSecondMatch = matchIndex !== -1 && source.includes(patch.search, matchIndex + 1);
  if (matchIndex === -1 || hasSecondMatch) {
    failedPatches.push(`${patch.name}: expected one match in ${patch.path}, found ${hasSecondMatch ? "several" : "none"}`);
    continue;
  }
  fs.writeFileSync(patch.path, `${source.slice(0, matchIndex)}${patch.replacement}${source.slice(matchIndex + patch.search.length)}`);
  console.log(`Applied patch: ${patch.name}`);
}

if (failedPatches.length > 0) {
  console.error(`LibreChat changed the patched code, update services/librechat/apply-patches.js:\n${failedPatches.join("\n")}`);
  process.exit(1);
}