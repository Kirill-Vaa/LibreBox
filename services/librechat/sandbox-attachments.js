"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { PassThrough, Transform } = require("stream");
const { pipeline } = require("stream/promises");
const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { logger, runAsSystem } = require("@librechat/data-schemas");
const { JWT_USER_PROJECTION, getAppConfigOptionsFromUser, isTokenRetired, isTwoFactorEnrollmentRequired, resolveLocalFile, sanitizeFilename, stripCacheBust, tenantContextMiddleware } = require("@librechat/api");
const { isMessageFileUpload } = require("librechat-data-provider");


const ATTACHMENTS_ROOT = "/app/attachments";
const CHATS_ROOT = path.join(ATTACHMENTS_ROOT, "chats");
const ORIGINALS_ROOT = path.join(ATTACHMENTS_ROOT, "files");
const STAGING_ROOT = path.join(ATTACHMENTS_ROOT, "uploads");
const SANDBOX_ROOT = "/root/data/.attachments";
const SANDBOX_TOOL_SUFFIX = "_mcp_LibreBoxMCP";
const SANDBOX_FILEPATH_PREFIX = "/attachments/";
const LOCAL_FILE_ROOTS = [
  { prefix: "/uploads/", root: "uploads" },
  { prefix: "/images/", root: "imageOutput" },
];
const CHUNK_CONTENT_TYPE = "application/octet-stream";
const MAX_UPLOAD_BYTES = 10 * 1024 ** 3;
const MAX_CHUNK_BYTES = 32 * 1024 ** 2;
const MAX_CHAT_DOWNLOAD_BYTES = 512 * 1024 ** 2;
const MAX_FILENAME_BYTES = 255;
const SESSION_CACHE_MS = 10 * 1000;
const PRUNE_DELAY_MS = 10 * 1000;
const SWEEP_DELAY_MS = 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const SWEEP_GRACE_MS = 24 * 60 * 60 * 1000;
const TEMPORARY_PREFIX = ".upload-";
const CONTEXT_HEADER = "Attachments of this message, also in the sandbox (read-only, copy one into your task folder before changing it):";
const SANDBOX_ONLY_NOTE = "uploaded to the sandbox only, so you were not sent its content";
const LINK_FALLBACK_CODES = new Set(["EPERM", "EXDEV", "EMLINK", "ENOTSUP", "EOPNOTSUPP"]);
const KEPT_DIRECTORY_CODES = new Set(["ENOENT", "ENOTEMPTY", "EEXIST"]);
const CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const FILE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MIME_TYPE_PATTERN = /^[\w.+-]+\/[\w.+-]+$/;
const USER_ID_PATTERN = /^[0-9a-f]{24}$/i;

const sessionCache = new Map();
const busyUploads = new Map();
let isSweeping = false;
let pruneTimer = null;

const isFileId = (value) => typeof value === "string" && FILE_ID_PATTERN.test(value);

const isConversationId = (value) => typeof value === "string" && CONVERSATION_ID_PATTERN.test(value);

const isSandboxOnlyFile = (file) => file?.llmDeliveryPath === "none" && typeof file.filepath === "string" && file.filepath.startsWith(SANDBOX_FILEPATH_PREFIX);

const countedBytes = (file) => (isSandboxOnlyFile(file) ? 0 : (file?.bytes ?? 0));

const filterModelFiles = (files, filterFiles) => {
  const admittedFiles = new Set(filterFiles(files.filter((file) => !isSandboxOnlyFile(file))));
  return files.filter((file) => admittedFiles.has(file) || isSandboxOnlyFile(file));
};

const originalsDirectory = (fileId) => path.join(ORIGINALS_ROOT, fileId);

const stagingPath = (userId, uploadId) => path.join(STAGING_ROOT, userId, uploadId);

const lockUpload = (uploadKey) => {
  const { promise, resolve } = Promise.withResolvers();
  busyUploads.set(uploadKey, promise);

  return () => {
    busyUploads.delete(uploadKey);
    resolve();
  };
};

const inodeKey = (stats) => `${stats.dev}:${stats.ino}`;

const formatBytes = (bytes) => {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  return `${unitIndex === 0 ? value : value.toFixed(1)} ${units[unitIndex]}`;
};

const readDirectory = async (directory) => {
  try {
    return await fs.promises.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      return [];
    }
    throw error;
  }
};

const statEntry = async (entryPath) => {
  try {
    return await fs.promises.lstat(entryPath);
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
};

const removeEmptyDirectory = async (directory) => {
  try {
    await fs.promises.rmdir(directory);
  } catch (error) {
    if (!KEPT_DIRECTORY_CODES.has(error.code)) {
      logger.warn(`Failed to remove the empty folder ${directory}: ${error.message}`);
    }
  }
};

const findOriginal = async (fileId) => {
  if (!isFileId(fileId)) {
    return null;
  }

  const entries = await readDirectory(originalsDirectory(fileId));
  const original = entries.find((entry) => entry.isFile() && !entry.name.startsWith(TEMPORARY_PREFIX));
  return original ? path.join(originalsDirectory(fileId), original.name) : null;
};

const storeOriginal = async (fileId, filename, writeTemporaryFile) => {
  const existingPath = await findOriginal(fileId);
  if (existingPath) {
    return existingPath;
  }

  const directory = originalsDirectory(fileId);
  const temporaryPath = path.join(directory, `${TEMPORARY_PREFIX}${crypto.randomUUID()}`);
  const originalPath = path.join(directory, filename);
  await fs.promises.mkdir(directory, { recursive: true });

  try {
    await writeTemporaryFile(temporaryPath);
    try {
      await fs.promises.link(temporaryPath, originalPath);
    } catch (error) {
      if (LINK_FALLBACK_CODES.has(error.code)) {
        await fs.promises.rename(temporaryPath, originalPath);
      } else if (error.code !== "EEXIST") {
        throw error;
      }
    }
    return originalPath;
  } finally {
    await fs.promises.rm(temporaryPath, { force: true });
    await removeEmptyDirectory(directory);
  }
};

const removeOriginals = async (fileIds) => {
  for (const fileId of fileIds) {
    if (!isFileId(fileId)) {
      continue;
    }
    try {
      await fs.promises.rm(originalsDirectory(fileId), { recursive: true, force: true });
    } catch (error) {
      logger.warn(`Failed to remove the original of file ${fileId}: ${error.message}`);
    }
  }
};

const saveImageOriginal = async (request, fileId, buffer) => {
  if (!isMessageFileUpload(request.body?.message_file) || !isFileId(fileId)) {
    return;
  }

  try {
    await storeOriginal(fileId, sanitizeFilename(request.file?.originalname || "image"), (temporaryPath) => fs.promises.writeFile(temporaryPath, buffer));
  } catch (error) {
    logger.warn(`Failed to keep the original of image ${fileId}: ${error.message}`);
  }
};

const authenticate = async (request, models) => {
  const refreshToken = request.cookies?.refreshToken;
  if (!refreshToken || request.cookies?.token_provider === "openid") {
    return null;
  }

  const cachedSession = sessionCache.get(refreshToken);
  if (cachedSession && cachedSession.expiresAt > Date.now()) {
    return cachedSession.user;
  }
  sessionCache.delete(refreshToken);

  let payload;
  try {
    payload = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET, { algorithms: ["HS256"] });
  } catch (error) {
    if (error instanceof jwt.JsonWebTokenError) {
      return null;
    }
    throw error;
  }
  if (typeof payload?.id !== "string" || !USER_ID_PATTERN.test(payload.id) || typeof payload.exp !== "number") {
    return null;
  }

  const session = await runAsSystem(() => models.findSession({ userId: payload.id, refreshToken }));
  const user = session ? await runAsSystem(() => models.getUserById(payload.id, JWT_USER_PROJECTION)) : null;
  if (!user || user.agentTriggerDeletionStartedAt != null || isTwoFactorEnrollmentRequired(user)) {
    return null;
  }
  if (isTokenRetired({ issuedAt: payload.iat, issuedAtMs: payload.issuedAtMs }, user)) {
    return null;
  }

  const authenticatedUser = { ...user, id: user._id.toString() };
  const now = Date.now();
  for (const [token, entry] of sessionCache) {
    if (entry.expiresAt <= now) {
      sessionCache.delete(token);
    }
  }
  sessionCache.set(refreshToken, { user: authenticatedUser, expiresAt: now + SESSION_CACHE_MS });
  return authenticatedUser;
};

const respondAfterBody = (request, response, status, body) => {
  const respond = () => {
    request.off("end", respond);
    request.off("close", respond);
    request.off("error", respond);
    if (!response.headersSent && !response.destroyed) {
      response.status(status).json(body);
    }
  };

  if (request.readableEnded || request.destroyed) {
    respond();
    return;
  }

  request.once("end", respond);
  request.once("close", respond);
  request.once("error", respond);
  request.resume();
};

const stagedSize = async (userId, uploadId) => (await statEntry(stagingPath(userId, uploadId)))?.size ?? 0;

const limitBytes = (maxBytes) => {
  let receivedBytes = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      receivedBytes += chunk.length;
      if (receivedBytes > maxBytes) {
        const message = `The chunk goes past the ${formatBytes(MAX_UPLOAD_BYTES)} file limit or the ${formatBytes(MAX_CHUNK_BYTES)} chunk limit`;
        callback(Object.assign(new Error(message), { status: 413 }));
        return;
      }
      callback(null, chunk);
    },
  });
};

const appendChunk = async (request, targetPath, maxBytes) => {
  const input = new PassThrough();
  const closeInput = () => {
    if (!request.readableEnded) {
      input.destroy(new Error("The chunk request ended prematurely"));
    }
  };
  const failInput = (error) => input.destroy(error);

  request.once("close", closeInput);
  request.once("error", failInput);
  try {
    const writeChunk = pipeline(input, limitBytes(maxBytes), fs.createWriteStream(targetPath, { flags: "a" }));
    request.pipe(input);
    if (request.destroyed) {
      closeInput();
    }
    await writeChunk;
  } finally {
    request.unpipe(input);
    request.off("close", closeInput);
    request.off("error", failInput);
  }
};

const receiveChunk = async (request, response) => {
  const userId = request.user.id;
  const uploadId = request.query.upload;
  const offset = Number(request.query.offset);
  const contentLength = request.get("content-length");
  const declaredLength = contentLength === undefined ? null : Number(contentLength);

  if (!isFileId(uploadId) || !Number.isSafeInteger(offset) || offset < 0) {
    return respondAfterBody(request, response, 400, { message: "The upload id or offset is invalid" });
  }
  if (request.get("content-type") !== undefined && !request.is(CHUNK_CONTENT_TYPE)) {
    return respondAfterBody(request, response, 415, { message: `Send each chunk as ${CHUNK_CONTENT_TYPE}` });
  }
  if (declaredLength !== null && !(Number.isSafeInteger(declaredLength) && declaredLength > 0 && declaredLength <= MAX_CHUNK_BYTES)) {
    return respondAfterBody(request, response, 413, { message: `A chunk must hold 1 byte to ${formatBytes(MAX_CHUNK_BYTES)}` });
  }

  const uploadKey = `${userId}/${uploadId}`;
  if (busyUploads.has(uploadKey)) {
    return respondAfterBody(request, response, 409, { offset: await stagedSize(userId, uploadId), message: "Another chunk of this upload is still being stored" });
  }
  const unlockUpload = lockUpload(uploadKey);
  try {
    const stagedBytes = await stagedSize(userId, uploadId);
    if (stagedBytes !== offset) {
      return respondAfterBody(request, response, 409, { offset: stagedBytes, message: "The upload continues at another offset" });
    }
    if (offset + (declaredLength ?? 1) > MAX_UPLOAD_BYTES) {
      return respondAfterBody(request, response, 413, { message: `Files over ${formatBytes(MAX_UPLOAD_BYTES)} cannot be uploaded to the sandbox` });
    }

    const targetPath = stagingPath(userId, uploadId);
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await appendChunk(request, targetPath, Math.min(MAX_CHUNK_BYTES, MAX_UPLOAD_BYTES - offset));
    } catch (error) {
      if (error.status === 413) {
        return respondAfterBody(request, response, 413, { message: error.message });
      }
      throw error;
    }
    response.json({ offset: await stagedSize(userId, uploadId) });
  } catch (error) {
    logger.warn(`Sandbox upload ${uploadId} of user ${userId} lost the chunk at offset ${offset}: ${error.message}`);
    return respondAfterBody(request, response, 500, { message: "The chunk could not be stored" });
  } finally {
    unlockUpload();
  }
};

const finishUpload = async (request, response, { models, getAppConfig, getRetentionExpiry }) => {
  const userId = request.user.id;
  const { upload: uploadId, name, size, type, conversationId, isTemporary } = request.body ?? {};

  if (!isFileId(uploadId) || typeof name !== "string" || !Number.isSafeInteger(size) || size < 0 || size > MAX_UPLOAD_BYTES) {
    return response.status(400).json({ message: "The upload id, name or size is invalid" });
  }

  const uploadKey = `${userId}/${uploadId}`;
  if (busyUploads.has(uploadKey)) {
    return response.status(409).json({ offset: await stagedSize(userId, uploadId), message: "A chunk of this upload is still being stored" });
  }
  const unlockUpload = lockUpload(uploadKey);
  try {
    const sourcePath = stagingPath(userId, uploadId);
    if (size === 0 && !(await statEntry(sourcePath))) {
      await fs.promises.mkdir(path.dirname(sourcePath), { recursive: true });
      await fs.promises.writeFile(sourcePath, "");
    }

    const stagedBytes = await stagedSize(userId, uploadId);
    if (stagedBytes !== size) {
      return response.status(409).json({ offset: stagedBytes, message: "The upload is not complete yet" });
    }

    const fileId = crypto.randomUUID();
    const filename = sanitizeFilename(name || "file");
    await storeOriginal(fileId, filename, async (temporaryPath) => {
      try {
        await fs.promises.link(sourcePath, temporaryPath);
      } catch (error) {
        if (!LINK_FALLBACK_CODES.has(error.code)) {
          throw error;
        }
        await fs.promises.copyFile(sourcePath, temporaryPath);
      }
    });

    let record;
    try {
      request.body = { conversationId: isConversationId(conversationId) && conversationId !== "new" ? conversationId : undefined, isTemporary: isTemporary === true };
      request.config = await getAppConfig(getAppConfigOptionsFromUser(request.user));
      const mimeType = typeof type === "string" && MIME_TYPE_PATTERN.test(type) ? type.toLowerCase() : "application/octet-stream";
      const isImage = mimeType.startsWith("image/");
      record = await models.createFile(
        {
          user: userId,
          file_id: fileId,
          bytes: stagedBytes,
          filename,
          filepath: `${SANDBOX_FILEPATH_PREFIX}${userId}/${fileId}/${encodeURIComponent(filename)}`,
          type: isImage ? "application/octet-stream" : mimeType,
          source: "local",
          context: "message_attachment",
          llmDeliveryPath: "none",
          metadata: { destinationChosen: true, ...(isImage && { routingMimeType: mimeType }) },
          tenantId: request.user.tenantId,
          ...(await getRetentionExpiry(request)),
        },
        true,
      );
    } catch (error) {
      await removeOriginals([fileId]);
      throw error;
    }

    try {
      await fs.promises.rm(sourcePath, { force: true });
    } catch (error) {
      logger.warn(`Failed to remove staged upload ${uploadId} of user ${userId}: ${error.message}`);
    }
    response.json({ message: "File uploaded to the sandbox", ...record });
  } catch (error) {
    logger.error(`Failed to finish sandbox upload ${uploadId} of user ${userId}: ${error.message}`);
    if (!response.headersSent) {
      response.status(500).json({ message: "The upload could not be stored" });
    }
  } finally {
    unlockUpload();
  }
};

const cancelUpload = async (request, response, models) => {
  const userId = request.user.id;
  const { upload: uploadId, file: fileId } = request.query;

  try {
    if (isFileId(uploadId)) {
      const uploadKey = `${userId}/${uploadId}`;
      while (busyUploads.has(uploadKey)) {
        await busyUploads.get(uploadKey);
      }
      const unlockUpload = lockUpload(uploadKey);
      try {
        await fs.promises.rm(stagingPath(userId, uploadId), { force: true });
      } finally {
        unlockUpload();
      }
    }

    if (isFileId(fileId)) {
      const [file] = (await models.getFiles({ file_id: fileId, user: userId })) ?? [];
      if (isSandboxOnlyFile(file) && !(file.usage > 0)) {
        await models.deleteFileByFilter({ file_id: file.file_id, user: userId });
        await removeOriginals([file.file_id]);
      }
    }

    response.status(204).end();
  } catch (error) {
    logger.error(`Failed to cancel a sandbox upload of user ${userId}: ${error.message}`);
    response.status(500).json({ message: "The upload could not be removed" });
  }
};

const createUploadRouter = () => {
  const { getAppConfig } = require("~/server/services/Config");
  const { getRetentionExpiry } = require("~/server/services/Files/retention");
  const middleware = require("~/server/middleware");
  const models = require("~/models");
  const router = express.Router();

  router.use(middleware.requireSameOrigin);
  router.use(async (request, response, next) => {
    if (request.get("X-LibreBox-Upload") !== "1") {
      return respondAfterBody(request, response, 400, { message: "Missing the X-LibreBox-Upload header" });
    }
    try {
      request.user = await authenticate(request, models);
    } catch (error) {
      logger.error(`Failed to check the session of a sandbox upload: ${error.message}`);
      return respondAfterBody(request, response, 503, { message: "The session cannot be checked right now, try again shortly" });
    }
    if (!request.user) {
      return respondAfterBody(request, response, 401, { message: "Sign in to LibreChat again to upload files" });
    }
    next();
  });
  router.use(middleware.checkBan);
  router.use(middleware.uaParser);
  router.use(tenantContextMiddleware);

  router.put("/", receiveChunk);
  router.post("/", (request, response) => finishUpload(request, response, { models, getAppConfig, getRetentionExpiry }));
  router.delete("/", (request, response) => cancelUpload(request, response, models));

  return router;
};

const openSandboxFileStream = async (filepath) => {
  const fileId = stripCacheBust(filepath).split("/")[3];
  const originalPath = await findOriginal(fileId);
  if (!originalPath) {
    throw Object.assign(new Error(`The sandbox file ${fileId} is missing`), { code: "ENOENT" });
  }

  const { size } = await fs.promises.stat(originalPath);
  if (size > MAX_CHAT_DOWNLOAD_BYTES) {
    throw new Error(`The sandbox file ${fileId} is ${formatBytes(size)}, over the ${formatBytes(MAX_CHAT_DOWNLOAD_BYTES)} chat download limit, so download it from Files`);
  }
  return fs.createReadStream(originalPath);
};

const copyLibreChatFile = async (client, file) => {
  const filepath = typeof file.filepath === "string" ? stripCacheBust(file.filepath) : "";
  const location = LOCAL_FILE_ROOTS.find(({ prefix }) => filepath.startsWith(prefix));
  const root = location && client.options?.req?.config?.paths?.[location.root];
  if ((file.source ?? "local") !== "local" || !root) {
    return null;
  }

  const sourcePath = await resolveLocalFile(root, filepath.slice(location.prefix.length));
  const [ownerFolder, ...nameParts] = path.relative(root, sourcePath).split(path.sep);
  if (ownerFolder !== String(file.user) || nameParts.length === 0) {
    return null;
  }

  const storedName = path.parse(sanitizeFilename(file.filename || path.basename(sourcePath)));
  const extension = location.root === "imageOutput" ? path.extname(sourcePath) : storedName.ext;
  try {
    return await storeOriginal(file.file_id, `${storedName.name}${extension}`, (temporaryPath) => fs.promises.copyFile(sourcePath, temporaryPath));
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
};

const openChatFolder = async (conversationId) => {
  const directory = path.join(CHATS_ROOT, conversationId);
  await fs.promises.mkdir(directory, { recursive: true });

  const namesByInode = new Map();
  const takenNames = new Set();
  for (const entry of await readDirectory(directory)) {
    takenNames.add(entry.name);
    const stats = entry.isFile() ? await statEntry(path.join(directory, entry.name)) : null;
    if (stats) {
      namesByInode.set(inodeKey(stats), entry.name);
    }
  }

  return { directory, namesByInode, takenNames };
};

const copyName = (stem, extension, copyNumber) => {
  const numberSuffix = copyNumber === 1 ? "" : `-${copyNumber}`;
  const extensionCharacters = Array.from(extension);
  let extensionBytes = Buffer.byteLength(extension);
  while (extensionBytes + numberSuffix.length > MAX_FILENAME_BYTES) {
    extensionBytes -= Buffer.byteLength(extensionCharacters.pop());
  }

  const stemCharacters = Array.from(stem);
  let stemBytes = Buffer.byteLength(stem);
  while (stemBytes + numberSuffix.length + extensionBytes > MAX_FILENAME_BYTES) {
    stemBytes -= Buffer.byteLength(stemCharacters.pop());
  }

  return `${stemCharacters.join("")}${numberSuffix}${extensionCharacters.join("")}`;
};

const linkOriginal = async (folder, originalPath) => {
  const stats = await fs.promises.stat(originalPath);
  const originalInode = inodeKey(stats);
  const linkedName = folder.namesByInode.get(originalInode);

  if (linkedName) {
    return { name: linkedName, size: stats.size };
  }

  const extension = path.extname(originalPath);
  const stem = path.basename(originalPath, extension);
  for (let copyNumber = 1; ; copyNumber += 1) {
    const name = copyName(stem, extension, copyNumber);
    if (folder.takenNames.has(name)) {
      continue;
    }
    folder.takenNames.add(name);
    const linkPath = path.join(folder.directory, name);
    try {
      await fs.promises.link(originalPath, linkPath);
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }
      const existing = await statEntry(linkPath);
      if (!existing || inodeKey(existing) !== originalInode) {
        continue;
      }
    }
    folder.namesByInode.set(originalInode, name);
    return { name, size: stats.size };
  }
};

const isSandboxTool = (tool) => {
  const name = typeof tool === "string" ? tool : tool?.name;
  return typeof name === "string" && name.endsWith(SANDBOX_TOOL_SUFFIX);
};

const usesSandbox = (client) => {
  const agents = [client.options?.agent, ...(client.agentConfigs?.values() ?? [])];
  return agents.some((agent) => [...(agent?.tools ?? []), ...(agent?.toolDefinitions ?? [])].some(isSandboxTool));
};

const describeFile = (file, size) => {
  const mimeType = file.metadata?.routingMimeType ?? file.type ?? "";
  const notes = [MIME_TYPE_PATTERN.test(mimeType) ? mimeType : "unknown type", formatBytes(size)];
  if (isSandboxOnlyFile(file)) {
    notes.push(SANDBOX_ONLY_NOTE);
  }
  return notes.join(", ");
};

const describeFiles = async (client, files, folderCache = {}) => {
  const conversationId = client?.conversationId;
  if (!Array.isArray(files) || files.length === 0 || !isConversationId(conversationId) || !usesSandbox(client)) {
    return null;
  }

  const lines = [];
  const describedIds = new Set();
  for (const file of files) {
    if (!isFileId(file?.file_id) || describedIds.has(file.file_id)) {
      continue;
    }
    describedIds.add(file.file_id);
    try {
      const originalPath = (await findOriginal(file.file_id)) ?? (await copyLibreChatFile(client, file));
      if (!originalPath) {
        continue;
      }
      folderCache.folder ??= await openChatFolder(conversationId);
      const { name, size } = await linkOriginal(folderCache.folder, originalPath);
      lines.push(`- ${SANDBOX_ROOT}/${conversationId}/${name} (${describeFile(file, size)})`);
    } catch (error) {
      logger.warn(`Failed to place file ${file.file_id} of conversation ${conversationId} in the sandbox: ${error.message}`);
    }
  }

  return lines.length > 0 ? [CONTEXT_HEADER, ...lines].join("\n") : null;
};

const prepare = async ({ client, messages, getFiles }) => {
  const contexts = new Map();
  const user = client.options?.req?.user;
  if (!user?.id || !usesSandbox(client)) {
    return contexts;
  }

  const latestMessage = messages.at(-1);
  const submittedIds = (client.options.req.body?.files ?? []).map((file) => file?.file_id);
  const idsByMessage = new Map();
  for (const message of messages) {
    if (!message?.isCreatedByUser) {
      continue;
    }
    const references = message === latestMessage && submittedIds.length > 0 ? submittedIds : (message.files ?? []).map((file) => file?.file_id);
    const fileIds = [...new Set(references.filter(isFileId))];
    if (fileIds.length > 0) {
      idsByMessage.set(message.messageId, fileIds);
    }
  }

  const allFileIds = [...new Set([...idsByMessage.values()].flat())];
  if (allFileIds.length === 0) {
    return contexts;
  }

  try {
    const ownerFilter = { file_id: { $in: allFileIds }, user: user.id, ...(user.tenantId && { tenantId: user.tenantId }) };
    const filesById = new Map(((await getFiles(ownerFilter)) ?? []).map((file) => [file.file_id, file]));
    const folderCache = {};
    for (const [messageId, fileIds] of idsByMessage) {
      const context = await describeFiles(client, fileIds.map((fileId) => filesById.get(fileId)).filter(Boolean), folderCache);
      if (context) {
        contexts.set(messageId, context);
      }
    }
  } catch (error) {
    logger.warn(`Failed to look up the attachments of conversation ${client.conversationId}: ${error.message}`);
  }

  return contexts;
};

const withSandboxContext = (message, contexts) => ({ ...message, fileContext: [contexts.get(message.messageId), message.fileContext].filter(Boolean).join("\n") });

const removeConversations = async (conversationIds) => {
  for (const conversationId of conversationIds ?? []) {
    if (!isConversationId(conversationId)) {
      continue;
    }
    try {
      await fs.promises.rm(path.join(CHATS_ROOT, conversationId), { recursive: true, force: true });
    } catch (error) {
      logger.warn(`Failed to remove the sandbox attachments of conversation ${conversationId}: ${error.message}`);
    }
  }
};

const listDirectoryIds = async (directory, isValidId) => {
  const entries = await readDirectory(directory);
  return entries.filter((entry) => entry.isDirectory() && isValidId(entry.name)).map((entry) => entry.name);
};

const listOriginalInodes = async () => {
  const inodes = new Set();
  for (const fileId of await listDirectoryIds(ORIGINALS_ROOT, isFileId)) {
    const directory = originalsDirectory(fileId);
    for (const entry of await readDirectory(directory)) {
      const stats = await statEntry(path.join(directory, entry.name));
      if (stats) {
        inodes.add(inodeKey(stats));
      }
    }
  }
  return inodes;
};

const sweepStaging = async (isStale) => {
  for (const userEntry of await readDirectory(STAGING_ROOT)) {
    const userDirectory = path.join(STAGING_ROOT, userEntry.name);
    for (const entry of await readDirectory(userDirectory)) {
      const entryPath = path.join(userDirectory, entry.name);
      const stats = await statEntry(entryPath);
      if (stats && isStale(stats) && !busyUploads.has(`${userEntry.name}/${entry.name}`)) {
        await fs.promises.rm(entryPath, { recursive: true, force: true });
      }
    }
    await removeEmptyDirectory(userDirectory);
  }
};

const sweepOriginals = async (isStale) => {
  const fileIds = await listDirectoryIds(ORIGINALS_ROOT, isFileId);
  if (fileIds.length === 0) {
    return;
  }

  const knownFileIds = new Set(await runAsSystem(() => mongoose.models.File.distinct("file_id", { file_id: { $in: fileIds } }).exec()));
  for (const fileId of fileIds) {
    const stats = await statEntry(originalsDirectory(fileId));
    if (stats && !knownFileIds.has(fileId) && isStale(stats)) {
      await removeOriginals([fileId]);
    }
  }
};

const sweepChats = async (isStale) => {
  const conversationIds = await listDirectoryIds(CHATS_ROOT, isConversationId);
  if (conversationIds.length === 0) {
    return;
  }

  const knownConversationIds = new Set(await runAsSystem(() => mongoose.models.Conversation.distinct("conversationId", { conversationId: { $in: conversationIds } }).exec()));
  const liveInodes = await listOriginalInodes();
  const orphanLinks = [];
  for (const conversationId of conversationIds) {
    const directory = path.join(CHATS_ROOT, conversationId);
    const stats = await statEntry(directory);
    if (!stats) {
      continue;
    }
    if (!knownConversationIds.has(conversationId) && isStale(stats)) {
      await removeConversations([conversationId]);
      continue;
    }
    for (const entry of await readDirectory(directory)) {
      const linkPath = path.join(directory, entry.name);
      const linkStats = await statEntry(linkPath);
      if (linkStats && !liveInodes.has(inodeKey(linkStats))) {
        orphanLinks.push(linkPath);
      }
    }
  }
  if (orphanLinks.length === 0) {
    return;
  }

  const currentInodes = await listOriginalInodes();
  for (const linkPath of orphanLinks) {
    const linkStats = await statEntry(linkPath);
    if (linkStats && !currentInodes.has(inodeKey(linkStats))) {
      await fs.promises.rm(linkPath, { recursive: true, force: true });
    }
  }
};

const runSweep = async () => {
  if (isSweeping) {
    return;
  }

  isSweeping = true;
  const startedAt = Date.now();
  const isStale = (stats) => stats.mtimeMs < startedAt - SWEEP_GRACE_MS;
  try {
    await sweepStaging(isStale);
    await sweepOriginals(isStale);
    await sweepChats(isStale);
  } catch (error) {
    logger.warn(`Failed to clean up the sandbox attachments: ${error.message}`);
  } finally {
    isSweeping = false;
  }
};

const schedulePrune = () => {
  clearTimeout(pruneTimer);
  pruneTimer = setTimeout(runSweep, PRUNE_DELAY_MS);
  pruneTimer.unref();
};

const withOriginalCleanup = (deleteFiles) => async (...args) => {
  const result = await deleteFiles(...args);
  if (Array.isArray(result?.deletedFileIds) && result.deletedFileIds.length > 0) {
    await removeOriginals(result.deletedFileIds);
    schedulePrune();
  }
  return result;
};

const startSweep = () => {
  setTimeout(runSweep, SWEEP_DELAY_MS).unref();
  setInterval(runSweep, SWEEP_INTERVAL_MS).unref();
};

const registerOnServer = (app) => {
  app.use("/api/sandbox-upload", createUploadRouter());
  startSweep();
};

module.exports = {
  countedBytes,
  describeFiles,
  filterModelFiles,
  isSandboxOnlyFile,
  openSandboxFileStream,
  prepare,
  registerOnServer,
  removeConversations,
  saveImageOriginal,
  withOriginalCleanup,
  withSandboxContext,
};