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
    name: "Tool images stay visible for the whole turn",
    edits: [
      {
        path: AGENTS_GRAPH_PATH,
        search: "usageMetadata: agentContext.currentUsage,",
        replacement: "usageMetadata: agentContext.servedArtifactTokens > 0 && agentContext.currentUsage?.input_tokens > 0 ? { ...agentContext.currentUsage, input_tokens: Math.max(1, agentContext.currentUsage.input_tokens - Math.round(agentContext.servedArtifactTokens / 1.05)) } : agentContext.currentUsage,",
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "const measureProviderPayload = contextPressure.measure;",
        replacement: `const getImageUrl = (block) => typeof block?.image_url === "string" ? block.image_url : block?.image_url?.url;
			const artifactImageUrls = new Set(messagesToUse.flatMap((message) => message instanceof _langchain_core_messages.ToolMessage && Array.isArray(message.artifact?.content) ? message.artifact.content.map(getImageUrl).filter(Boolean) : []));
			const countServedArtifactTokens = (candidate) => {
				if (agentContext.tokenCounter == null || artifactImageUrls.size === 0) return 0;
				const imageBlocks = candidate.flatMap((message) => Array.isArray(message.content) ? message.content.filter((block) => artifactImageUrls.has(getImageUrl(block))) : []);
				return imageBlocks.length > 0 ? agentContext.tokenCounter(new _langchain_core_messages.HumanMessage({ content: imageBlocks })) : 0;
			};
			const measureProviderPayload = (candidate, options) => {
				const projection = contextPressure.measure(candidate, options);
				const usageRatio = contextUsage?.calibrationRatio ?? agentContext.calibrationRatio;
				if (projection.projectedMessageTokens == null || !(usageRatio > 1)) return projection;
				const projectedMessageTokens = Math.max(0, projection.projectedMessageTokens - Math.round(countServedArtifactTokens(candidate) * (usageRatio - 1)));
				return { ...projection, projectedMessageTokens, fits: projectedMessageTokens <= projection.availableMessageTokens };
			};`,
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "const projectServingArtifacts = (candidate, provider, clientOptions, maxChars) => {",
        replacement: `const hasServingArtifact = (message) => message instanceof _langchain_core_messages.ToolMessage && message.artifact?.content?.length > 0;
			const dropServingArtifacts = (candidate) => {
				if (!candidate.some(hasServingArtifact)) return candidate;
				return trackProviderMessageOrigins(candidate, candidate.map((message) => hasServingArtifact(message) ? require_toolContent.cloneToolMessageWithContent(message, message.content, { ...message.artifact, content: [] }) : message));
			};
			const projectServingArtifacts = (candidate, provider, clientOptions, maxChars, measure = measureProviderPayload) => {
				if (!candidate.some(hasServingArtifact)) return candidate;
				const segments = [];
				let segmentStart = 0;
				for (let i = 0; i < candidate.length; i++) {
					const isBatchEnd = candidate[i] instanceof _langchain_core_messages.ToolMessage && !(candidate[i + 1] instanceof _langchain_core_messages.ToolMessage);
					if (!isBatchEnd && i < candidate.length - 1) continue;
					segments.push(candidate.slice(segmentStart, i + 1));
					segmentStart = i + 1;
				}
				const artifactSegments = segments.filter((segment) => segment.some(hasServingArtifact));
				let keptCount = 0;
				let imageCount = 0;
				let imageChars = 0;
				for (const segment of [...artifactSegments].reverse()) {
					for (const message of segment) {
						if (!hasServingArtifact(message) || !Array.isArray(message.artifact.content)) continue;
						imageCount += message.artifact.content.length;
						imageChars += require_toolContent.getToolContentCharLength(message.artifact.content);
					}
					if (keptCount > 0 && (imageCount > 20 || imageChars > maxChars)) break;
					keptCount++;
				}
				const lastDroppableCount = artifactSegments.length - 1;
				let droppedCount = Math.min(lastDroppableCount, Math.ceil((artifactSegments.length - keptCount) / 5) * 5);
				while (true) {
					const droppedSegments = new Set(artifactSegments.slice(0, droppedCount));
					const projected = segments.flatMap((segment) => droppedSegments.has(segment) ? dropServingArtifacts(segment) : dropServingArtifacts(projectBatchArtifacts(segment, provider, clientOptions, maxChars)));
					if (droppedCount >= lastDroppableCount || measure(projected).fits) return projected;
					droppedCount = Math.min(lastDroppableCount, droppedCount + 5);
				}
			};
			const projectBatchArtifacts = (candidate, provider, clientOptions, maxChars) => {`,
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "let artifactBaseMessages;",
        replacement: "let artifactBaseMessages;\n\t\t\tagentContext.servedArtifactTokens = 0;",
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "if (lastMessageY instanceof _langchain_core_messages.ToolMessage) {",
        replacement: "if (finalMessages.some(hasServingArtifact)) {",
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "const projection = measureProviderPayload(artifactCandidate);",
        replacement: "const projection = measureProviderPayload(artifactCandidate);\n\t\t\t\t\tif (projection.fits) agentContext.servedArtifactTokens = countServedArtifactTokens(artifactCandidate);\n\t\t\t\t\tfinalMessages = dropServingArtifacts(finalMessages);",
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "finalMessages = projectProviderReferences(applyProviderMessageTransforms(artifactBaseMessages));",
        replacement: "agentContext.servedArtifactTokens = 0;\n\t\t\t\t\tfinalMessages = projectProviderReferences(applyProviderMessageTransforms(artifactBaseMessages));",
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "projectServingArtifacts(boundedSource, fallbackProvider, fallbackClientOptions, 2e7)",
        replacement: "projectServingArtifacts(boundedSource, fallbackProvider, fallbackClientOptions, 2e7, measureFallback)",
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "transformFallback(boundedSource)",
        replacement: "transformFallback(dropServingArtifacts(boundedSource))",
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