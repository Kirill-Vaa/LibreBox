"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const API_PATH = "/app/packages/api/dist/index.cjs";
const AGENTS_GRAPH_PATH = "/app/node_modules/@librechat/agents/dist/cjs/graphs/Graph.cjs";
const AGENTS_TOOL_CONTENT_PATH = "/app/node_modules/@librechat/agents/dist/cjs/utils/toolContent.cjs";
const LOCAL_IMAGES_PATH = "/app/api/server/services/Files/Local/images.js";
const SERVER_PATH = "/app/api/server/index.js";
const LOCAL_CRUD_PATH = "/app/api/server/services/Files/Local/crud.js";
const AGENT_CLIENT_PATH = "/app/api/server/controllers/agents/client.js";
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
        search: "const projectServingArtifacts = (candidate, provider, clientOptions, maxChars) => {",
        after: "maxChars = 2e7;",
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
        replacement: `
          const getImageUrl = (block) => typeof block?.image_url === "string" ? block.image_url : block?.image_url?.url;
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
          };
        `,
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "const projectServingArtifacts = (candidate, provider, clientOptions, maxChars) => {",
        replacement: `
          const hasServingArtifact = (message) => message instanceof _langchain_core_messages.ToolMessage && message.artifact?.content?.length > 0;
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
              if (keptCount > 0 && (imageCount > 20 || imageChars > 2e7)) break;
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
          const projectBatchArtifacts = (candidate, provider, clientOptions, maxChars) => {
        `,
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "let artifactBaseMessages;",
        after: "agentContext.servedArtifactTokens = 0;",
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "if (lastMessageY instanceof _langchain_core_messages.ToolMessage) {",
        replacement: "if (finalMessages.some(hasServingArtifact)) {",
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "const projection = measureProviderPayload(artifactCandidate);",
        after: `
          if (projection.fits) agentContext.servedArtifactTokens = countServedArtifactTokens(artifactCandidate);
          finalMessages = dropServingArtifacts(finalMessages);
        `,
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "finalMessages = projectProviderReferences(applyProviderMessageTransforms(artifactBaseMessages));",
        before: "agentContext.servedArtifactTokens = 0;",
      },
      {
        path: AGENTS_GRAPH_PATH,
        search: "projectServingArtifacts(boundedSource, fallbackProvider, fallbackClientOptions, fallbackToolResultChars)",
        replacement: "projectServingArtifacts(boundedSource, fallbackProvider, fallbackClientOptions, fallbackToolResultChars, measureFallback)",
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
        search: "staleJobTimeout: options?.staleJobTimeout ?? 12e5",
        replacement: "staleJobTimeout: options?.staleJobTimeout ?? 9e7",
      },
    ],
  },
  {
    name: "Image originals are kept for the sandbox",
    edits: [
      {
        path: LOCAL_IMAGES_PATH,
        search: "await fs.promises.unlink(inputFilePath);",
        before: `await ${SANDBOX_ATTACHMENTS_MODULE}.saveImageOriginal(req, file_id, inputBuffer);`,
      },
    ],
  },
  {
    name: "Sandbox-only uploads skip the model limits",
    edits: [
      {
        path: SERVER_PATH,
        search: "app.use('/api/files', await routes.files.initialize());",
        before: `${SANDBOX_ATTACHMENTS_MODULE}.registerOnServer(app);`,
      },
      {
        path: API_PATH,
        search: "/** Filter files based on individual file size and MIME type */",
        before: `if (files.some(${SANDBOX_ATTACHMENTS_MODULE}.isSandboxOnlyFile)) return ${SANDBOX_ATTACHMENTS_MODULE}.filterModelFiles(files, (modelFiles) => filterFilesByEndpointRuntimeConfig(appConfig, { ...params, files: modelFiles }));`,
      },
      {
        path: API_PATH,
        search: "const bytes = file.bytes ?? 0;",
        replacement: `const bytes = ${SANDBOX_ATTACHMENTS_MODULE}.countedBytes(file);`,
      },
      {
        path: API_PATH,
        search: "total += file.bytes ?? 0;",
        replacement: `total += ${SANDBOX_ATTACHMENTS_MODULE}.countedBytes(file);`,
      },
      {
        path: LOCAL_CRUD_PATH,
        search: "const filepath = stripCacheBust(requestedFilepath);",
        after: `if (filepath.startsWith("/attachments/")) return await ${SANDBOX_ATTACHMENTS_MODULE}.openSandboxFileStream(filepath);`,
      },
      {
        path: API_PATH,
        search: "const cleanFilepath = stripCacheBust(file.filepath);",
        after: 'if (cleanFilepath.startsWith("/attachments/")) return;',
      },
    ],
  },
  {
    name: "Chat attachments reach the sandbox",
    edits: [
      {
        path: AGENT_CLIENT_PATH,
        search: "const formattedMessages = orderedMessages.map((message, i) => {",
        before: `const sandboxContexts = await ${SANDBOX_ATTACHMENTS_MODULE}.prepare({ client: this, messages: orderedMessages, getFiles: db.getFiles });`,
      },
      {
        path: AGENT_CLIENT_PATH,
        search: "history.format(message, i,",
        replacement: `history.format(${SANDBOX_ATTACHMENTS_MODULE}.withSandboxContext(message, sandboxContexts), i,`,
      },
      {
        path: API_PATH,
        search: "if (pseudo.fileContext) prependFileContext(formatted, pseudo.fileContext);",
        after: `prependFileContext(formatted, await ${SANDBOX_ATTACHMENTS_MODULE}.describeFiles(client, fileDocs));`,
      },
    ],
  },
  {
    name: "Deleted files and chats leave the sandbox",
    edits: [
      {
        path: FILE_PROCESS_PATH,
        search: "deleteFiles: db.deleteFiles,",
        replacement: `deleteFiles: ${SANDBOX_ATTACHMENTS_MODULE}.withOriginalCleanup(db.deleteFiles),`,
      },
      {
        path: DATA_SCHEMAS_PATH,
        search: "const deleteConvoResult = {",
        before: `await ${SANDBOX_ATTACHMENTS_MODULE}.removeConversations(deletedConversations.map((conversation) => conversation.conversationId));`,
      },
    ],
  },
  {
    name: "Browser and Files links in the sidebar",
    edits: [
      {
        path: WEB_CLIENT_ENTRY_PATH,
        search: "function DO({links:e,expanded:t=!0,",
        replacement: `
          import { ia as LibreBoxGlobe, _a as LibreBoxFolder } from "./vendor.CTOaDf6F.js";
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
          function DO({links:e,expanded:t=!0,
        `,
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
  {
    name: "Sandbox upload button and drop destination",
    edits: [
      {
        path: WEB_CLIENT_ENTRY_PATH,
        search: "function kS({children:e,className:t}){let{isOver:n,canDrop:r,drop:i}=Uf(),",
        replacement: `
          import { Vn as LibreBoxUpload } from "./vendor.CTOaDf6F.js";
          import { Ub as libreBoxIsRetiredEndpoint, mp as useLibreBoxChatContext } from "./chat-boot.BN4_2JeI.js";
          import { a as useLibreBoxDrop, i as LIBRE_BOX_NATIVE_FILE } from "./react-interactions.DPyNNI65.js";
          const LIBRE_BOX_SANDBOX = "libre-box-sandbox";
          const LIBRE_BOX_UPLOAD_LABEL = "Upload to the sandbox";
          function LibreBoxUploadButton({ disabled }) {
            return (0, $.jsx)(Zr, {
              description: LIBRE_BOX_UPLOAD_LABEL,
              disabled,
              render: (0, $.jsx)(Qs, {
                label: LIBRE_BOX_UPLOAD_LABEL,
                size: "md",
                shape: "theme",
                className: "group",
                disabled,
                onClick: () => window.libreBoxSandboxUpload.openPicker(),
                "data-testid": "composer-libre-box-upload",
                children: (0, $.jsx)(LibreBoxUpload, { className: "size-5 text-text-secondary group-hover:text-text-primary", "aria-hidden": "true" }),
              }),
            });
          }
          function useLibreBoxDragHelpers() {
            const { conversation } = useLibreBoxChatContext();
            const { openModal } = $h();
            const isReadOnly = libreBoxIsRetiredEndpoint(conversation?.endpoint) || libreBoxIsRetiredEndpoint(conversation?.endpointType);
            const [{ canDrop, isOver }, drop] = useLibreBoxDrop(() => ({
              accept: [LIBRE_BOX_NATIVE_FILE],
              drop: (item, monitor) => {
                if (!isReadOnly && !monitor.didDrop() && item.files.length > 0) openModal(item.files);
              },
              canDrop: () => !isReadOnly,
              collect: (monitor) => ({ isOver: monitor.isOver({ shallow: true }), canDrop: monitor.canDrop() }),
            }), [isReadOnly, openModal]);
            return { canDrop, isOver, drop };
          }
          function kS({children:e,className:t}){let{isOver:n,canDrop:r,drop:i}=useLibreBoxDragHelpers(),
        `,
      },
      {
        path: WEB_CLIENT_ENTRY_PATH,
        search: '(0,$.jsx)(`span`,{ref:te,className:`shrink-0`,"data-icon-motion":`off`,children:(0,$.jsx)(uw,{',
        replacement: '(0,$.jsxs)(`span`,{ref:te,className:`flex shrink-0 items-center gap-1.5`,"data-icon-motion":`off`,children:[(0,$.jsx)(uw,{',
      },
      {
        path: WEB_CLIENT_ENTRY_PATH,
        search: "canAttach:f,anchorRef:p})}),",
        replacement: "canAttach:f,anchorRef:p}),(0,$.jsx)(LibreBoxUploadButton,{disabled:t||H})]}),",
      },
      {
        path: WEB_CLIENT_ENTRY_PATH,
        search: "{getOptions:d}=Qh(),f=xg(),",
        replacement: "{getOptions:d,isConfigResolved:libreBoxIsConfigResolved,isUnifiedMode:libreBoxIsUnifiedMode,uploadsDisabled:libreBoxAreUploadsDisabled}=Qh(),f=xg(),",
      },
      {
        path: WEB_CLIENT_ENTRY_PATH,
        search: "m=t=>{switch(t){case al.file_search:",
        replacement: `
          m=t=>{
            if (t === LIBRE_BOX_SANDBOX) return { label: LIBRE_BOX_UPLOAD_LABEL, icon: (0, $.jsx)(LibreBoxUpload, { className: "icon-md" }) };
            if (libreBoxIsUnifiedMode) return { label: "Attach to the message", icon: (0, $.jsx)(ie, { className: "icon-md" }) };
            switch(t){case al.file_search:
        `,
      },
      {
        path: WEB_CLIENT_ENTRY_PATH,
        search: "h=(0,Q.useMemo)(()=>d(n),[d,n]);return t?",
        replacement: `
          h = (0, Q.useMemo)(() => {
            if (libreBoxAreUploadsDisabled || !libreBoxIsConfigResolved) return [LIBRE_BOX_SANDBOX];
            return [...(libreBoxIsUnifiedMode ? [undefined] : d(n)), LIBRE_BOX_SANDBOX];
          }, [d, n, libreBoxAreUploadsDisabled, libreBoxIsConfigResolved, libreBoxIsUnifiedMode]);return t?
        `,
      },
      {
        path: WEB_CLIENT_ENTRY_PATH,
        search: "onClick:()=>{f(n,e),r()},",
        replacement: "onClick:()=>{e===LIBRE_BOX_SANDBOX?window.libreBoxSandboxUpload.addFiles(n):f(n,e),r()},",
      },
    ],
  },
];

const indentCode = (code, lineIndent) => {
  const lines = code.replace(/^\n|\n *$/g, "").split("\n");
  const indentWidths = lines.map((line) => line.search(/\S/));
  const baseWidth = Math.min(...indentWidths.filter((width) => width !== -1));
  const indentUnit = lineIndent.includes("\t") ? "\t" : "  ";
  return lines.map((line, index) => (indentWidths[index] === -1 ? "" : `${lineIndent}${indentUnit.repeat((indentWidths[index] - baseWidth) / 2)}${line.trimStart()}`)).join("\n");
};

const applyEdit = (source, matchIndex, { search, before, after, replacement }) => {
  const matchEnd = matchIndex + search.length;
  const lineStart = source.lastIndexOf("\n", matchIndex) + 1;
  const [lineIndent] = source.slice(lineStart, matchEnd).match(/^[\t ]*/);

  if (before !== undefined) {
    return `${source.slice(0, lineStart)}${indentCode(before, lineIndent)}\n${source.slice(lineStart)}`;
  }
  if (after !== undefined) {
    const nextLineStart = source.indexOf("\n", matchEnd) + 1;
    return `${source.slice(0, nextLineStart)}${indentCode(after, lineIndent)}\n${source.slice(nextLineStart)}`;
  }
  return `${source.slice(0, matchIndex)}${indentCode(replacement, lineIndent).trimStart()}${source.slice(matchEnd)}`;
};

const patchedSources = new Map();
const failedEdits = [];
for (const patch of patches) {
  let hasFailedEdit = false;
  for (const [editIndex, edit] of patch.edits.entries()) {
    const source = patchedSources.get(edit.path) ?? (fs.existsSync(edit.path) ? fs.readFileSync(edit.path, "utf8") : "");
    const matchIndex = source.indexOf(edit.search);
    const hasSecondMatch = matchIndex !== -1 && source.includes(edit.search, matchIndex + 1);
    if (matchIndex === -1 || hasSecondMatch) {
      failedEdits.push(`${patch.name}, edit ${editIndex + 1}: expected one match in ${edit.path}, found ${hasSecondMatch ? "several" : "none"}`);
      hasFailedEdit = true;
      continue;
    }
    patchedSources.set(edit.path, applyEdit(source, matchIndex, edit));
  }
  if (!hasFailedEdit) {
    console.log(`Applied patch: ${patch.name}`);
  }
}

if (failedEdits.length > 0) {
  console.error(`LibreChat changed the patched code, update services/librechat/apply-patches.js:\n${failedEdits.join("\n")}`);
  process.exit(1);
}

for (const [filePath, source] of patchedSources) {
  fs.writeFileSync(filePath, source);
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