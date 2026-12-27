"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const API_PATH = "/app/packages/api/dist/index.cjs";
const AGENTS_GRAPH_PATH = "/app/node_modules/@librechat/agents/dist/cjs/graphs/Graph.cjs";
const AGENTS_TOOL_CONTENT_PATH = "/app/node_modules/@librechat/agents/dist/cjs/utils/toolContent.cjs";
const AGENT_CLIENT_PATH = "/app/api/server/controllers/agents/client.js";
const LOCAL_IMAGES_PATH = "/app/api/server/services/Files/Local/images.js";
const SERVER_PATH = "/app/api/server/index.js";
const LOCAL_CRUD_PATH = "/app/api/server/services/Files/Local/crud.js";
const FILE_PROCESS_PATH = "/app/api/server/services/Files/process.js";
const DATA_SCHEMAS_PATH = "/app/packages/data-schemas/dist/index.cjs";

const WEB_CLIENT_ROOT = "/app/client/dist";
const WEB_CLIENT_ENTRY_NAME = "index.mzaNYiXh.js";
const WEB_CLIENT_ENTRY_PATH = path.join(WEB_CLIENT_ROOT, "assets", WEB_CLIENT_ENTRY_NAME);

const SANDBOX_ATTACHMENTS_MODULE = 'require("/app/libre-box/sandbox-attachments.js")';

const patches = [
  {
    name: "MCP tool images reach every provider",
    edits: [
      {
        path: API_PATH,
        search: "const isRecognizedProvider = RECOGNIZED_PROVIDERS.has(provider) || isOptedInEndpoint;",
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
  {
    name: "Chat attachments reach the sandbox",
    edits: [
      {
        path: AGENT_CLIENT_PATH,
        search: "const formattedMessages = orderedMessages.map((message, i) => {",
        replacement: `const sandboxContexts = await ${SANDBOX_ATTACHMENTS_MODULE}.prepare({ client: this, messages: orderedMessages, getFiles: db.getFiles });\n    const formattedMessages = orderedMessages.map((message, i) => {`,
      },
      {
        path: AGENT_CLIENT_PATH,
        search: "history.format(message, i, this.message_file_map?.[message.messageId] ?? message.files);",
        replacement: `history.format({ ...message, fileContext: [sandboxContexts.get(message.messageId), message.fileContext].filter(Boolean).join("\\n") }, i, this.message_file_map?.[message.messageId] ?? message.files);`,
      },
      {
        path: API_PATH,
        search: "\tif (pseudo.fileContext) prependFileContext(formatted, pseudo.fileContext);",
        replacement: `\tif (pseudo.fileContext) prependFileContext(formatted, pseudo.fileContext);\n\tconst sandboxContext = await ${SANDBOX_ATTACHMENTS_MODULE}.describeFiles(client, fileDocs);\n\tif (sandboxContext) prependFileContext(formatted, sandboxContext);`,
      },
    ],
  },
  {
    name: "Image originals are kept for the sandbox",
    edits: [
      {
        path: LOCAL_IMAGES_PATH,
        search: "  await fs.promises.unlink(inputFilePath);\n  const filepath = toLocalUrlPath('images', req.user.id, fileName);",
        replacement: `  await ${SANDBOX_ATTACHMENTS_MODULE}.saveImageOriginal(req, file_id, inputBuffer);\n  await fs.promises.unlink(inputFilePath);\n  const filepath = toLocalUrlPath('images', req.user.id, fileName);`,
      },
    ],
  },
  {
    name: "Sandbox-only uploads skip the model limits",
    edits: [
      {
        path: SERVER_PATH,
        search: "  app.use('/api/files', await routes.files.initialize());",
        replacement: `  app.use(
    "/api/sandbox-upload",
    ${SANDBOX_ATTACHMENTS_MODULE}.createUploadRouter({
      getAppConfig,
      getRetentionExpiry: require("~/server/services/Files/retention").getRetentionExpiry,
      middleware: require("~/server/middleware"),
      models: require("~/models"),
    }),
  );
  app.use('/api/files', await routes.files.initialize());`,
      },
      {
        path: API_PATH,
        search: "\t/** Filter files based on individual file size and MIME type */\n\tlet filteredFiles = files;",
        replacement: `\tif (files.some(${SANDBOX_ATTACHMENTS_MODULE}.isSandboxOnlyFile)) {
\t\tconst admittedFiles = new Set(filterFilesByEndpointRuntimeConfig(appConfig, {
\t\t\t...params,
\t\t\tfiles: files.filter((file) => !${SANDBOX_ATTACHMENTS_MODULE}.isSandboxOnlyFile(file))
\t\t}));
\t\treturn files.filter((file) => admittedFiles.has(file) || ${SANDBOX_ATTACHMENTS_MODULE}.isSandboxOnlyFile(file));
\t}
\t/** Filter files based on individual file size and MIME type */
\tlet filteredFiles = files;`,
      },
      {
        path: API_PATH,
        search: "\t\tconst bytes = file.bytes ?? 0;\n\t\tif (totalSizeLimit != null && totalSizeLimit > 0 && consumed + bytes > totalSizeLimit) continue;",
        replacement: `\t\tconst bytes = ${SANDBOX_ATTACHMENTS_MODULE}.countedBytes(file);\n\t\tif (totalSizeLimit != null && totalSizeLimit > 0 && consumed + bytes > totalSizeLimit) continue;`,
      },
      {
        path: API_PATH,
        search: "\t\ttotal += file.bytes ?? 0;",
        replacement: `\t\ttotal += ${SANDBOX_ATTACHMENTS_MODULE}.countedBytes(file);`,
      },
      {
        path: LOCAL_CRUD_PATH,
        search: "    const filepath = stripCacheBust(requestedFilepath);\n    if (filepath.includes('/uploads/')) {",
        replacement: `    const filepath = stripCacheBust(requestedFilepath);
    if (filepath.startsWith("/attachments/")) {
      return await ${SANDBOX_ATTACHMENTS_MODULE}.openSandboxFileStream(filepath);
    }
    if (filepath.includes('/uploads/')) {`,
      },
      {
        path: API_PATH,
        search: "\t\tif (!subfolder && base === librechat_data_provider.EModelEndpoint.agents) {",
        replacement: `\t\tif (cleanFilepath.startsWith("/attachments/")) return;\n\t\tif (!subfolder && base === librechat_data_provider.EModelEndpoint.agents) {`,
      },
    ],
  },
  {
    name: "Deleted files and chats leave the sandbox",
    edits: [
      {
        path: FILE_PROCESS_PATH,
        search: "      deleteFiles: db.deleteFiles,",
        replacement: `      deleteFiles: ${SANDBOX_ATTACHMENTS_MODULE}.withOriginalCleanup(db.deleteFiles),`,
      },
      {
        path: DATA_SCHEMAS_PATH,
        search: "\t\t\treturn {\n\t\t\t\t...deleteConvoResult,\n\t\t\t\tmessages: deleteMessagesResult,\n\t\t\t\tconversationIds\n\t\t\t};",
        replacement: `\t\t\tawait ${SANDBOX_ATTACHMENTS_MODULE}.removeConversations(deletedConversations.map((conversation) => conversation.conversationId));
\t\t\treturn {
\t\t\t\t...deleteConvoResult,
\t\t\t\tmessages: deleteMessagesResult,
\t\t\t\tconversationIds
\t\t\t};`,
      },
      {
        path: SERVER_PATH,
        search: "  const expiredFileSweep = startExpiredFileSweep({ appConfig, loadAppConfig: getAppConfig });",
        replacement: `  const expiredFileSweep = startExpiredFileSweep({ appConfig, loadAppConfig: getAppConfig });\n  ${SANDBOX_ATTACHMENTS_MODULE}.startSweep();`,
      },
    ],
  },
  {
    name: "Browser and Files links in the sidebar",
    edits: [
      {
        path: WEB_CLIENT_ENTRY_PATH,
        search: "function DO({links:e,expanded:t=!0,",
        replacement: `import { ia as LibreBoxGlobe, _a as LibreBoxFolder } from "./vendor.CTOaDf6F.js";
const libreBoxLinks = [
  { id: "browser", label: "Browser", url: "/browser/", icon: LibreBoxGlobe, motion: "custom-gear" },
  { id: "files", label: "Files", url: "/files/", icon: LibreBoxFolder, motion: "folders" },
];
function LibreBoxLinks({ side, variant = "nav", showLabels = false }) {
  return libreBoxLinks.map(({ id, label, url, icon, motion }) => (0, $.jsx)(Zr, {
    side,
    description: label,
    enabled: !showLabels,
    render: (0, $.jsx)(q, {
      asChild: true,
      variant,
      size: showLabels ? "nav-row" : "icon",
      className: showLabels ? "w-full shrink-0" : "h-9 w-9 max-w-full shrink-0",
      children: (0, $.jsxs)("a", {
        href: url,
        target: "_blank",
        rel: "noopener noreferrer",
        "data-testid": "nav-panel-libre-box-" + id,
        "aria-label": label,
        children: [
          (0, $.jsx)(icon, { className: "h-5 w-5 shrink-0", "aria-hidden": "true", "data-icon-motion": motion }),
          variant === "nav" && (0, $.jsx)("span", { "data-sidebar-navigation-label": "", "aria-hidden": !showLabels, children: label }),
        ],
      }),
    }),
  }, id));
}
function DO({links:e,expanded:t=!0,`,
      },
      {
        path: WEB_CLIENT_ENTRY_PATH,
        search: "(0,$.jsx)(`div`,{className:`shrink-0`,children:(0,$.jsx)(Q.Suspense,",
        replacement: "(0,$.jsx)(`div`,{className:`flex shrink-0 flex-col gap-1`,children:(0,$.jsx)(LibreBoxLinks,{side:d,showLabels:s})}),(0,$.jsx)(`div`,{className:`shrink-0`,children:(0,$.jsx)(Q.Suspense,",
      },
      {
        path: WEB_CLIENT_ENTRY_PATH,
        search: "(0,$.jsx)(aO,{mobile:!0}),",
        replacement: "(0,$.jsx)(aO,{mobile:!0}),(0,$.jsx)(LibreBoxLinks,{side:`bottom`,variant:`ghost`}),",
      },
    ],
  },
];

const failedEdits = [];
for (const patch of patches) {
  let hasFailedEdit = false;
  for (const [editIndex, edit] of patch.edits.entries()) {
    const source = fs.existsSync(edit.path) ? fs.readFileSync(edit.path, "utf8") : "";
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

const compressors = { ".gz": zlib.gzipSync, ".br": zlib.brotliCompressSync };

const writeWebClientFile = (filePath, content) => {
  fs.writeFileSync(filePath, content);
  for (const [extension, compress] of Object.entries(compressors)) {
    const compressedPath = `${filePath}${extension}`;
    if (fs.existsSync(compressedPath)) {
      fs.writeFileSync(compressedPath, compress(content));
    }
  }
};

const webClientEntry = fs.readFileSync(WEB_CLIENT_ENTRY_PATH);
const entryHash = crypto.createHash("sha256").update(webClientEntry).digest("hex").slice(0, 8);
const patchedEntryName = `index.${entryHash}.js`;
const patchedEntryPath = path.join(WEB_CLIENT_ROOT, "assets", patchedEntryName);

for (const extension of ["", ...Object.keys(compressors)]) {
  fs.renameSync(`${WEB_CLIENT_ENTRY_PATH}${extension}`, `${patchedEntryPath}${extension}`);
}
writeWebClientFile(patchedEntryPath, webClientEntry);

for (const filename of ["index.html", "sw.js"]) {
  const filePath = path.join(WEB_CLIENT_ROOT, filename);
  const source = fs.readFileSync(filePath, "utf8");
  if (!source.includes(WEB_CLIENT_ENTRY_NAME)) {
    throw new Error(`${filePath} does not reference ${WEB_CLIENT_ENTRY_NAME}`);
  }
  writeWebClientFile(filePath, source.replaceAll(WEB_CLIENT_ENTRY_NAME, patchedEntryName));
}

console.log(`Renamed ${WEB_CLIENT_ENTRY_NAME} to ${patchedEntryName}`);