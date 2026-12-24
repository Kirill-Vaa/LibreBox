"use strict";

const fs = require("fs");

const API_PATH = "/app/packages/api/dist/index.cjs";
const AGENTS_GRAPH_PATH = "/app/node_modules/@librechat/agents/dist/cjs/graphs/Graph.cjs";
const AGENTS_TOOL_CONTENT_PATH = "/app/node_modules/@librechat/agents/dist/cjs/utils/toolContent.cjs";

const patches = [
  {
    name: "MCP tool images reach every provider",
    edits: [
      {
        path: API_PATH,
        search: "const isRecognizedProvider = RECOGNIZED_PROVIDERS.has(provider);",
        replacement: "const isRecognizedProvider = true;",
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: 'require_llm.isOpenAILike(provider) && provider !== "deepseek" || require_llm.isGoogleLike(provider)',
        replacement: "require_llm.isOpenAILike(provider) || require_llm.isGoogleLike(provider)",
      },
    ],
  },
  {
    name: "Large tool images are not dropped",
    edits: [
      {
        path: AGENTS_GRAPH_PATH,
        search: "projectServingArtifacts(finalMessages, agentContext.provider, agentContext.clientOptions, maxProviderToolResultChars)",
        replacement: "projectServingArtifacts(finalMessages, agentContext.provider, agentContext.clientOptions, 2e7)",
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "projectServingArtifacts(boundedSource, fallbackProvider, fallbackClientOptions, fallbackToolResultChars)",
        replacement: "projectServingArtifacts(boundedSource, fallbackProvider, fallbackClientOptions, 2e7)",
      },
      {
        path: AGENTS_TOOL_CONTENT_PATH,
        search: "const MAX_STRUCTURED_CHARACTER_WORK = 1e6;",
        replacement: "const MAX_STRUCTURED_CHARACTER_WORK = 4e7;",
      },
    ],
  },
  {
    name: "Every MCP tool gets an intent label",
    edits: [
      {
        path: API_PATH,
        search: "if (resolved == null && !NATIVE_INTENT_TOOL_NAMES.has(def.name)) return def;",
        replacement: "if (resolved == null && !NATIVE_INTENT_TOOL_NAMES.has(def.name) && !def.name.includes(librechat_data_provider.Constants.mcp_delimiter)) return def;",
      },
    ],
  },
  {
    name: "A silent turn survives a day-long tool call",
    edits: [
      {
        path: API_PATH,
        search: "this.staleJobTimeout = 12e5;",
        replacement: "this.staleJobTimeout = 9e7;",
      },
      {
        path: API_PATH,
        search: "staleJobTimeout: options?.staleJobTimeout ?? 12e5",
        replacement: "staleJobTimeout: options?.staleJobTimeout ?? 9e7",
      },
    ],
  },
];

const failedEdits = [];
for (const patch of patches) {
  let hasFailedEdit = false;
  for (const [editIndex, edit] of patch.edits.entries()) {
    const source = fs.readFileSync(edit.path, "utf8");
    const matchIndex = source.indexOf(edit.search);
    const hasSecondMatch = matchIndex !== -1 && source.includes(edit.search, matchIndex + 1);
    if (matchIndex === -1 || hasSecondMatch) {
      failedEdits.push(`${patch.name}, edit ${editIndex + 1}: expected one match in ${edit.path}, found ${hasSecondMatch ? "several" : "none"}`);
      hasFailedEdit = true;
      continue;
    }
    fs.writeFileSync(edit.path, `${source.slice(0, matchIndex)}${edit.replacement}${source.slice(matchIndex + edit.search.length)}`);
  }
  if (!hasFailedEdit) {
    console.log(`Applied patch: ${patch.name}`);
  }
}

if (failedEdits.length > 0) {
  console.error(`LibreChat changed the patched code, update services/librechat/apply-patches.js:\n${failedEdits.join("\n")}`);
  process.exit(1);
}