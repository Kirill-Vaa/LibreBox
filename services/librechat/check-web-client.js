"use strict";

const fs = require("fs/promises");
const path = require("path");
const { promisify } = require("util");
const vm = require("vm");
const zlib = require("zlib");

const WEB_CLIENT_ROOT = "/app/client/dist";

const decompressors = { ".gz": promisify(zlib.gunzip), ".br": promisify(zlib.brotliDecompress) };

const findMatches = (source, pattern) => [...new Set([...source.matchAll(pattern)].map((match) => match[1]))];

const findEntryPath = (indexHtml) => {
  const entryPaths = findMatches(indexHtml, /<script\b[^>]*\bsrc="\.?\/?(assets\/index\.[\w-]+\.js)"/g);
  if (entryPaths.length !== 1) {
    throw new Error(`Expected one entry script in index.html, found ${entryPaths.length}`);
  }
  return entryPaths[0];
};

const checkImports = async (entryPath) => {
  const modules = new Map();

  const readModule = async (modulePath) => new vm.SourceTextModule(await fs.readFile(modulePath, "utf8"), { identifier: modulePath });

  const loadModule = (modulePath) => {
    if (!modules.has(modulePath)) {
      modules.set(modulePath, readModule(modulePath));
    }
    return modules.get(modulePath);
  };

  const entry = await loadModule(path.join(WEB_CLIENT_ROOT, entryPath));
  await entry.link((specifier, importer) => loadModule(path.resolve(path.dirname(importer.identifier), specifier)));
  console.log(`Linked ${entryPath} with ${modules.size - 1} imported modules`);
};

const checkReferences = async (filename, references, files) => {
  if (references.length === 0) {
    throw new Error(`Found no file references in ${filename}`);
  }
  const missingFiles = references.filter((reference) => !files.has(path.normalize(reference)));
  if (missingFiles.length > 0) {
    throw new Error(`${filename} references missing files: ${missingFiles.join(", ")}`);
  }
  console.log(`Found all ${references.length} files referenced by ${filename}`);
};

const checkServiceWorker = async (serviceWorker, entryPath, files) => {
  const precachedFiles = findMatches(serviceWorker, /\burl:"([^"]+)"/g);
  await checkReferences("sw.js", precachedFiles, files);
  if (!precachedFiles.includes(entryPath)) {
    throw new Error(`sw.js does not precache ${entryPath}`);
  }
};

const checkCompressedCopies = async (files) => {
  const compressedPaths = [...files].filter((filePath) => path.extname(filePath) in decompressors);
  const staleCopies = [];
  for (const compressedPath of compressedPaths) {
    const extension = path.extname(compressedPath);
    const [compressed, original] = await Promise.all([compressedPath, compressedPath.slice(0, -extension.length)].map((filePath) => fs.readFile(path.join(WEB_CLIENT_ROOT, filePath))));
    const content = await decompressors[extension](compressed).catch((error) => {
      throw new Error(`Failed to decompress ${compressedPath}: ${error.message}`, { cause: error });
    });
    if (!content.equals(original)) {
      staleCopies.push(compressedPath);
    }
  }
  if (staleCopies.length > 0) {
    throw new Error(`Compressed copies differ from their originals: ${staleCopies.join(", ")}`);
  }
  console.log(`Compared ${compressedPaths.length} compressed copies with their originals`);
};

const checkWebClient = async () => {
  const [indexHtml, serviceWorker, directoryEntries] = await Promise.all([
    fs.readFile(path.join(WEB_CLIENT_ROOT, "index.html"), "utf8"),
    fs.readFile(path.join(WEB_CLIENT_ROOT, "sw.js"), "utf8"),
    fs.readdir(WEB_CLIENT_ROOT, { recursive: true, withFileTypes: true }),
  ]);
  const files = new Set(directoryEntries.filter((entry) => entry.isFile()).map((entry) => path.relative(WEB_CLIENT_ROOT, path.join(entry.parentPath, entry.name))));
  const entryPath = findEntryPath(indexHtml);

  const results = await Promise.allSettled([
    checkImports(entryPath),
    checkReferences("index.html", findMatches(indexHtml, /<(?:script|link)\b[^>]*\b(?:src|href)="(?!https?:|data:|\/\/)\/?([^"?#]+)/g), files),
    checkServiceWorker(serviceWorker, entryPath, files),
    checkCompressedCopies(files),
  ]);
  const failures = results.filter((result) => result.status === "rejected");
  for (const { reason } of failures) {
    console.error(`Web client check failed: ${reason.stack}`);
  }
  if (failures.length > 0) {
    process.exitCode = 1;
  }
};

checkWebClient().catch((error) => {
  console.error(`Failed to check the web client in ${WEB_CLIENT_ROOT}: ${error.stack}`);
  process.exitCode = 1;
});