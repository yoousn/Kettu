import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";

const ASAR_BLOCK_SIZE = 4 * 1024 * 1024;
const PATCH_MARKER_REL = "out/.kettu-custom-patch.json";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(SCRIPT_DIR, "..");
const BUILT_OUT_DIR = path.join(REPO_DIR, "out");
const KETTU_RESOURCES = process.env.KETTU_RESOURCES_DIR || "G:\\AI\\kettu\\resources";
const LIVE_ASAR = path.join(KETTU_RESOURCES, "app.asar");
const LIVE_UNPACKED_CHUNKS = path.join(KETTU_RESOURCES, "app.asar.unpacked", "out", "main", "chunks");

const BACKUP_ASAR = path.join(SCRIPT_DIR, "app.asar.orig");
const BACKUP_UNPACKED_CHUNKS = path.join(SCRIPT_DIR, "unpacked-orig");
const PATCHED_ASAR = path.join(SCRIPT_DIR, "app.asar.patched");
const STAGED_UNPACKED_CHUNKS = path.join(SCRIPT_DIR, "unpacked-patched");
const STAGED_UNPACKED_TREE = path.join(SCRIPT_DIR, "unpacked-tree");

function readAsarHeader(fd) {
  const pre = Buffer.alloc(16);
  fs.readSync(fd, pre, 0, 16, 0);
  const headerPickleSize = pre.readUInt32LE(4);
  const jsonLen = pre.readUInt32LE(12);
  const headerSize = headerPickleSize + 8;
  const jsonBuf = Buffer.alloc(jsonLen);
  fs.readSync(fd, jsonBuf, 0, jsonLen, 16);
  const header = JSON.parse(jsonBuf.toString("utf8"));
  return { header, headerSize };
}

function writePickleHeader(headerObj) {
  const jsonBuf = Buffer.from(JSON.stringify(headerObj), "utf8");
  const jsonLen = jsonBuf.length;
  const pad = (4 - (jsonLen % 4)) % 4;
  const stringPicklePayloadSize = 4 + jsonLen + pad;
  const headerPickleSize = 4 + stringPicklePayloadSize;
  const out = Buffer.alloc(8 + headerPickleSize);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerPickleSize, 4);
  out.writeUInt32LE(stringPicklePayloadSize, 8);
  out.writeUInt32LE(jsonLen, 12);
  jsonBuf.copy(out, 16);
  return out;
}

function computeAsarIntegrity(buf) {
  const hash = crypto.createHash("sha256").update(buf).digest("hex");
  const blocks = [];
  if (buf.length === 0) {
    blocks.push(crypto.createHash("sha256").update(Buffer.alloc(0)).digest("hex"));
  } else {
    for (let off = 0; off < buf.length; off += ASAR_BLOCK_SIZE) {
      const slice = buf.subarray(off, Math.min(off + ASAR_BLOCK_SIZE, buf.length));
      blocks.push(crypto.createHash("sha256").update(slice).digest("hex"));
    }
  }
  return {
    algorithm: "SHA256",
    hash,
    blockSize: ASAR_BLOCK_SIZE,
    blocks,
  };
}

function getNode(header, relPath) {
  let node = header;
  for (const part of relPath.split("/")) {
    node = node?.files?.[part];
    if (!node) return null;
  }
  return node;
}

function collectPackedFromHeader(node, prefix, out) {
  if (node.files) {
    for (const [k, v] of Object.entries(node.files)) {
      collectPackedFromHeader(v, prefix ? `${prefix}/${k}` : k, out);
    }
  } else if (!node.unpacked && node.offset !== undefined) {
    out.push({
      kind: "asar",
      relPath: prefix,
      node,
      origOffset: Number(node.offset),
      size: node.size,
    });
  }
}

function isExcludedOutEntry(relPath) {
  return (
    relPath === "out/daemon" ||
    relPath === "out/helpers" ||
    relPath === "out/dock-tile" ||
    relPath === "out/third-party-notices.txt"
  );
}

function isUnpackedOutFile(relPath) {
  return /^out\/main\/chunks\/router-[^/]+\.(?:js|cjs)$/.test(relPath);
}

function isExcludedNodeDatachannelEntry(relPath, name) {
  if (name.startsWith(".")) return true;
  if (
    relPath === "node_modules/node-datachannel/src" ||
    relPath === "node_modules/node-datachannel/CMakeLists.txt" ||
    relPath === "node_modules/node-datachannel/tsconfig.json"
  ) {
    return true;
  }
  if (/\.md$/i.test(name) || /\.config\.[^/]+$/i.test(name) || /\.map$/i.test(name)) {
    return true;
  }
  return false;
}

async function buildFsTree(dir, relPrefix, packedEntries, unpackedFiles, options = {}) {
  const isExcluded = options.isExcluded ?? (() => false);
  const isUnpacked = options.isUnpacked ?? (() => false);
  const tree = { files: {} };
  const entries = (await fsp.readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relPath = `${relPrefix}/${entry.name}`;
    const stat = entry.isSymbolicLink() ? await fsp.stat(fullPath) : null;
    const isDir = stat ? stat.isDirectory() : entry.isDirectory();
    const isFile = stat ? stat.isFile() : entry.isFile();
    if (isExcluded(relPath, entry.name, isDir)) continue;
    if (isDir) {
      tree.files[entry.name] = await buildFsTree(
        fullPath,
        relPath,
        packedEntries,
        unpackedFiles,
        options
      );
    } else if (isFile) {
      const buf = await fsp.readFile(fullPath);
      const integrity = computeAsarIntegrity(buf);
      if (isUnpacked(relPath)) {
        tree.files[entry.name] = {
          size: buf.length,
          unpacked: true,
          integrity,
        };
        unpackedFiles.push({ relPath, name: entry.name, fullPath });
      } else {
        const node = {
          size: buf.length,
          offset: "0",
          integrity,
        };
        tree.files[entry.name] = node;
        packedEntries.push({
          kind: "disk",
          relPath,
          node,
          fullPath,
          size: buf.length,
        });
      }
    }
  }
  return tree;
}

async function copyDirFiles(srcDir, dstDir) {
  await fsp.rm(dstDir, { recursive: true, force: true });
  await fsp.mkdir(dstDir, { recursive: true });
  if (!fs.existsSync(srcDir)) return [];
  const copied = [];
  for (const entry of await fsp.readdir(srcDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    await fsp.copyFile(path.join(srcDir, entry.name), path.join(dstDir, entry.name));
    copied.push(entry.name);
  }
  return copied;
}

async function main() {
  if (!fs.existsSync(LIVE_ASAR)) {
    throw new Error(`Kettu app.asar not found at ${LIVE_ASAR}`);
  }
  if (!fs.existsSync(path.join(BUILT_OUT_DIR, "main", "index.js"))) {
    throw new Error(`Built output missing at ${BUILT_OUT_DIR}. Run 'pnpm build' first.`);
  }

  // Detect whether live app.asar is pristine or already patched.
  let liveIsPatched = false;
  {
    const fd = fs.openSync(LIVE_ASAR, "r");
    try {
      const { header } = readAsarHeader(fd);
      liveIsPatched = getNode(header, PATCH_MARKER_REL) !== null;
    } finally {
      fs.closeSync(fd);
    }
  }

  let baseAsar = LIVE_ASAR;
  if (liveIsPatched) {
    if (!fs.existsSync(BACKUP_ASAR)) {
      throw new Error(`Live app.asar is already patched, but backup ${BACKUP_ASAR} is missing.`);
    }
    console.log(`Live app.asar is already patched; using pristine backup ${BACKUP_ASAR}`);
    baseAsar = BACKUP_ASAR;
  } else {
    console.log(`Backing up pristine app.asar -> ${BACKUP_ASAR}`);
    await fsp.copyFile(LIVE_ASAR, BACKUP_ASAR);
    const backed = await copyDirFiles(LIVE_UNPACKED_CHUNKS, BACKUP_UNPACKED_CHUNKS);
    console.log(`Backed up ${backed.length} unpacked chunk(s) -> ${BACKUP_UNPACKED_CHUNKS}`);
  }

  const baseFd = fs.openSync(baseAsar, "r");
  try {
    const { header: baseHeader, headerSize: baseHeaderSize } = readAsarHeader(baseFd);
    const newHeader = { files: {} };
    const keptEntries = [];

    // Keep everything except 'out' and 'package.json' verbatim from the pristine official app.asar.
    for (const [topKey, topNode] of Object.entries(baseHeader.files)) {
      if (topKey === "out" || topKey === "package.json") continue;
      const cloned = JSON.parse(JSON.stringify(topNode));
      newHeader.files[topKey] = cloned;
      collectPackedFromHeader(cloned, topKey, keptEntries);
    }
    keptEntries.sort((a, b) => a.origOffset - b.origOffset);

    // Stamp package.json version from nearest upstream vX.Y.Z tag or newer release-promote commit
    // subject (e.g. "promote dev (...) to main for v0.1.93"), or KETTU_PATCH_VERSION override.
    let targetVersion = process.env.KETTU_PATCH_VERSION?.trim() || "";
    if (!targetVersion) {
      let tagVersion = "";
      let tagRef = "";
      try {
        tagRef = execSync('git describe --tags --abbrev=0 --match "v[0-9]*"', {
          cwd: REPO_DIR,
          encoding: "utf8",
        }).trim();
        tagVersion = tagRef.replace(/^v/i, "");
      } catch {}
      let promotedVersion = "";
      try {
        const range = tagRef ? `${tagRef}..HEAD` : "HEAD~20..HEAD";
        const subjects = execSync(`git log --format=%s ${range}`, {
          cwd: REPO_DIR,
          encoding: "utf8",
        });
        for (const line of subjects.split(/\r?\n/)) {
          const m = line.match(/\bfor\s+v(\d+\.\d+\.\d+)\b/i);
          if (m) {
            promotedVersion = m[1];
            break;
          }
        }
      } catch {}
      const cmpSemver = (a, b) => {
        const pa = a.split(".").map(Number);
        const pb = b.split(".").map(Number);
        for (let i = 0; i < 3; i++) {
          if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
        }
        return 0;
      };
      targetVersion =
        promotedVersion && (!tagVersion || cmpSemver(promotedVersion, tagVersion) > 0)
          ? promotedVersion
          : tagVersion;
    }
    const basePkgNode = baseHeader.files["package.json"];
    if (!basePkgNode || basePkgNode.offset === undefined) {
      throw new Error("Base app.asar is missing package.json");
    }
    const rawPkgBuf = Buffer.alloc(basePkgNode.size);
    fs.readSync(baseFd, rawPkgBuf, 0, basePkgNode.size, baseHeaderSize + Number(basePkgNode.offset));
    let pkgBuf = rawPkgBuf;
    let stampedVersion = null;
    try {
      const pkg = JSON.parse(rawPkgBuf.toString("utf8"));
      stampedVersion = pkg.version ?? null;
      if (targetVersion && pkg.version !== targetVersion) {
        console.log(`Stamping package.json version: ${pkg.version} -> ${targetVersion}`);
        pkg.version = targetVersion;
        pkgBuf = Buffer.from(JSON.stringify(pkg, null, 2) + "\n", "utf8");
        stampedVersion = targetVersion;
      }
    } catch (err) {
      console.warn("Could not parse base package.json; keeping original bytes:", err);
    }
    const pkgNode = {
      size: pkgBuf.length,
      offset: "0",
      integrity: computeAsarIntegrity(pkgBuf),
    };
    newHeader.files["package.json"] = pkgNode;

    // Build replacement 'out' subtree from E:\项目\Kettu\out
    const diskEntries = [
      {
        kind: "buffer",
        relPath: "package.json",
        node: pkgNode,
        buffer: pkgBuf,
        size: pkgBuf.length,
      },
    ];
    const unpackedFiles = [];
    const outTree = await buildFsTree(BUILT_OUT_DIR, "out", diskEntries, unpackedFiles, {
      isExcluded: (relPath) => isExcludedOutEntry(relPath),
      isUnpacked: (relPath) => isUnpackedOutFile(relPath),
    });

    // Inject runtime dependencies added after the pristine base ASAR (e.g. node-datachannel for WebRTC P2P).
    const ndcLinkPath = path.join(REPO_DIR, "node_modules", "node-datachannel");
    let injectedNodeDatachannel = false;
    if (fs.existsSync(ndcLinkPath)) {
      const nmFiles = newHeader.files.node_modules?.files;
      if (nmFiles) {
        const ndcRealDir = fs.realpathSync(ndcLinkPath);
        const ndcDepRoot = path.dirname(ndcRealDir);
        if (!nmFiles["node-datachannel"]) {
          nmFiles["node-datachannel"] = await buildFsTree(
            ndcRealDir,
            "node_modules/node-datachannel",
            diskEntries,
            unpackedFiles,
            { isExcluded: (relPath, name) => isExcludedNodeDatachannelEntry(relPath, name) }
          );
          injectedNodeDatachannel = true;
        }
        const scopedNdcDir = path.join(ndcDepRoot, "@node-datachannel");
        if (!nmFiles["@node-datachannel"] && fs.existsSync(scopedNdcDir)) {
          nmFiles["@node-datachannel"] = await buildFsTree(
            scopedNdcDir,
            "node_modules/@node-datachannel",
            diskEntries,
            unpackedFiles,
            { isUnpacked: () => true }
          );
        }
        const detectLibcDir = path.join(ndcDepRoot, "detect-libc");
        if (!nmFiles["detect-libc"] && fs.existsSync(detectLibcDir)) {
          nmFiles["detect-libc"] = await buildFsTree(
            detectLibcDir,
            "node_modules/detect-libc",
            diskEntries,
            unpackedFiles,
            { isExcluded: (_relPath, name) => /\.md$/i.test(name) || /\.d\.ts$/i.test(name) }
          );
        }
      }
    }

    // Preserve pristine out/helpers (e.g. kettu-mcp-bridge.exe, scrcpy-server) if not built locally.
    if (!outTree.files.helpers && baseHeader.files.out?.files?.helpers) {
      const clonedHelpers = JSON.parse(JSON.stringify(baseHeader.files.out.files.helpers));
      outTree.files.helpers = clonedHelpers;
      collectPackedFromHeader(clonedHelpers, "out/helpers", keptEntries);
      keptEntries.sort((a, b) => a.origOffset - b.origOffset);
    }

    // Add patch marker inside out/
    let gitHead = "unknown";
    try {
      gitHead = execSync("git rev-parse --short HEAD", { cwd: REPO_DIR, encoding: "utf8" }).trim();
    } catch {}
    const markerBuf = Buffer.from(
      JSON.stringify({ patchedAt: new Date().toISOString(), commit: gitHead }, null, 2),
      "utf8"
    );
    const markerNode = {
      size: markerBuf.length,
      offset: "0",
      integrity: computeAsarIntegrity(markerBuf),
    };
    outTree.files[".kettu-custom-patch.json"] = markerNode;
    diskEntries.push({
      kind: "buffer",
      relPath: PATCH_MARKER_REL,
      node: markerNode,
      buffer: markerBuf,
      size: markerBuf.length,
    });
    newHeader.files.out = outTree;

    // Assign sequential offsets for all packed files.
    const allEntries = [...keptEntries, ...diskEntries];
    let cursor = 0;
    for (const entry of allEntries) {
      entry.node.offset = String(cursor);
      cursor += entry.size;
    }

    const headerBuf = writePickleHeader(newHeader);
    console.log(
      `Packing ${keptEntries.length} base files + ${diskEntries.length} built files (${unpackedFiles.length} unpacked)...`
    );
    const t0 = Date.now();
    const dstFd = fs.openSync(PATCHED_ASAR, "w");
    try {
      fs.writeSync(dstFd, headerBuf, 0, headerBuf.length);
      const copyChunk = Buffer.allocUnsafe(4 * 1024 * 1024);

      for (const entry of allEntries) {
        if (entry.kind === "asar") {
          let remaining = entry.size;
          let readPos = baseHeaderSize + entry.origOffset;
          while (remaining > 0) {
            const toRead = Math.min(copyChunk.length, remaining);
            const n = fs.readSync(baseFd, copyChunk, 0, toRead, readPos);
            if (n <= 0) throw new Error(`Unexpected EOF reading ${entry.relPath}`);
            fs.writeSync(dstFd, copyChunk, 0, n);
            readPos += n;
            remaining -= n;
          }
        } else if (entry.kind === "disk") {
          const buf = fs.readFileSync(entry.fullPath);
          if (buf.length !== entry.size) {
            throw new Error(`Size changed during pack for ${entry.relPath}`);
          }
          fs.writeSync(dstFd, buf, 0, buf.length);
        } else {
          fs.writeSync(dstFd, entry.buffer, 0, entry.buffer.length);
        }
      }
    } finally {
      fs.closeSync(dstFd);
    }

    // Stage unpacked files (router chunks + native addons like @node-datachannel) preserving relative paths.
    await fsp.rm(STAGED_UNPACKED_CHUNKS, { recursive: true, force: true });
    await fsp.mkdir(STAGED_UNPACKED_CHUNKS, { recursive: true });
    await fsp.rm(STAGED_UNPACKED_TREE, { recursive: true, force: true });
    await fsp.mkdir(STAGED_UNPACKED_TREE, { recursive: true });
    for (const u of unpackedFiles) {
      const treeDst = path.join(STAGED_UNPACKED_TREE, ...u.relPath.split("/"));
      await fsp.mkdir(path.dirname(treeDst), { recursive: true });
      await fsp.copyFile(u.fullPath, treeDst);
      if (isUnpackedOutFile(u.relPath)) {
        await fsp.copyFile(u.fullPath, path.join(STAGED_UNPACKED_CHUNKS, u.name));
      }
    }

    const totalBytes = headerBuf.length + cursor;
    console.log(
      `Packed ${PATCHED_ASAR} (${(totalBytes / 1024 / 1024).toFixed(2)} MiB) in ${Date.now() - t0}ms`
    );

    // Read-back verification of key files
    const verifyFd = fs.openSync(PATCHED_ASAR, "r");
    try {
      const { header: vh, headerSize: vhs } = readAsarHeader(verifyFd);
      for (const check of [
        { rel: "out/main/index.js", disk: path.join(BUILT_OUT_DIR, "main", "index.js") },
        { rel: "out/renderer/index.html", disk: path.join(BUILT_OUT_DIR, "renderer", "index.html") },
      ]) {
        const node = getNode(vh, check.rel);
        if (!node) throw new Error(`Missing ${check.rel} in packed ASAR`);
        const readBack = Buffer.alloc(node.size);
        fs.readSync(verifyFd, readBack, 0, node.size, vhs + Number(node.offset));
        const expected = crypto.createHash("sha256").update(fs.readFileSync(check.disk)).digest("hex");
        const actual = crypto.createHash("sha256").update(readBack).digest("hex");
        if (expected !== actual || node.integrity.hash !== actual) {
          throw new Error(`Integrity mismatch on ${check.rel}`);
        }
      }
      const pkgVerifyNode = getNode(vh, "package.json");
      if (!pkgVerifyNode) throw new Error("Missing package.json in packed ASAR");
      if (stampedVersion) {
        const readPkg = Buffer.alloc(pkgVerifyNode.size);
        fs.readSync(verifyFd, readPkg, 0, pkgVerifyNode.size, vhs + Number(pkgVerifyNode.offset));
        const parsedPkg = JSON.parse(readPkg.toString("utf8"));
        if (parsedPkg.version !== stampedVersion) {
          throw new Error(`package.json version mismatch: expected ${stampedVersion}, got ${parsedPkg.version}`);
        }
        console.log(`Verified packed package.json version: ${parsedPkg.version}`);
      }
      if (injectedNodeDatachannel) {
        if (!getNode(vh, "node_modules/node-datachannel/package.json")) {
          throw new Error("Missing node_modules/node-datachannel/package.json in packed ASAR");
        }
        const nativeNode = getNode(
          vh,
          "node_modules/@node-datachannel/win32-x64-msvc/node_datachannel.node"
        );
        if (nativeNode && !nativeNode.unpacked) {
          throw new Error("node_datachannel.node must be marked unpacked in ASAR header");
        }
        console.log("Verified bundled node-datachannel + unpacked native addon entry");
      }
      console.log("ASAR read-back SHA-256 verification: PASSED");
    } finally {
      fs.closeSync(verifyFd);
    }
  } finally {
    fs.closeSync(baseFd);
  }
}

main().catch((err) => {
  console.error("PACK FAILED:", err);
  process.exit(1);
});
