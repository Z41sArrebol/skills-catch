import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  const year = Math.max(1980, d.getFullYear());
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { dosTime, dosDate };
}

export function sanitizeZipPath(p) {
  return String(p || "")
    .replace(/\\/g, "/")
    .split("/")
    .filter((seg) => seg && seg !== "." && seg !== ".." && !/^[A-Za-z]:$/.test(seg))
    .join("/")
    .slice(0, 240);
}

export function buildZip(files, { modifiedAt = new Date() } = {}) {
  const { dosTime, dosDate } = dosDateTime(modifiedAt);
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  let count = 0;

  for (const f of files) {
    const cleanPath = sanitizeZipPath(f.path);
    if (!cleanPath) continue;
    const nameBuf = Buffer.from(cleanPath, "utf8");
    const data = Buffer.isBuffer(f.content) ? f.content : Buffer.from(String(f.content ?? ""), "utf8");
    const crc = crc32(data);
    const compressed = zlib.deflateRawSync(data, { level: 6 });
    const method = compressed.length < data.length ? 8 : 0;
    const stored = method === 8 ? compressed : data;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    localParts.push(local, nameBuf, stored);
    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + stored.length;
    count++;
  }

  const centralBuf = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuf, end]);
}

export function safeZipEntryName(rawName) {
  const s = String(rawName || "").replace(/\\/g, "/");
  if (!s || s.startsWith("/") || /^[A-Za-z]:/.test(s) || s.includes("\0")) return null;
  const parts = s.split("/");
  if (parts.some((p) => p === "..")) return null;
  const clean = parts.filter((p) => p && p !== ".").join("/");
  return clean.length <= 300 ? clean : null;
}

// Extract an in-memory zip archive into destDir with strict traversal, symlink,
// entry-count and decompressed-size limits. Returns extracted file metadata.
export function extractZipSafe(buf, destDir, {
  maxEntries = 10000, maxTotalBytes = 200 * 1024 * 1024, maxEntryBytes = 64 * 1024 * 1024,
} = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw Object.assign(new Error("ZIP 内容为空或过短"), { code: "ZIP_INVALID" });
  let eocd = -1;
  const minEocd = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw Object.assign(new Error("未找到 ZIP 目录结构"), { code: "ZIP_INVALID" });
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw Object.assign(new Error("不支持 ZIP64 超大归档"), { code: "ZIP64_UNSUPPORTED" });
  }
  if (cdOffset + cdSize > buf.length || count > maxEntries) {
    throw Object.assign(new Error(`ZIP 条目数超过上限（${count}/${maxEntries}）`), { code: "ZIP_TOO_MANY_ENTRIES" });
  }

  fs.mkdirSync(destDir, { recursive: true });
  const rootResolved = path.resolve(destDir);
  let offset = cdOffset;
  let totalBytes = 0;
  const files = [];
  for (let i = 0; i < count; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) {
      throw Object.assign(new Error("ZIP 中央目录损坏"), { code: "ZIP_INVALID" });
    }
    const method = buf.readUInt16LE(offset + 10);
    const crc = buf.readUInt32LE(offset + 16);
    const compSize = buf.readUInt32LE(offset + 20);
    const uncompSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const extAttrs = buf.readUInt32LE(offset + 38);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    offset += 46 + nameLen + extraLen + commentLen;

    const unixMode = (extAttrs >>> 16) & 0xffff;
    if ((unixMode & 0o170000) === 0o120000) {
      throw Object.assign(new Error(`ZIP 包含符号链接，已拒绝：${name}`), { code: "ZIP_SYMLINK_BLOCKED" });
    }
    const safeRel = safeZipEntryName(name);
    if (!safeRel) {
      throw Object.assign(new Error(`ZIP 包含非法路径：${name.slice(0, 80)}`), { code: "ZIP_PATH_ESCAPE" });
    }
    if (name.endsWith("/")) continue;
    if (uncompSize > maxEntryBytes || totalBytes + uncompSize > maxTotalBytes) {
      throw Object.assign(new Error(`ZIP 解压体积超过上限（>${Math.round(maxTotalBytes / 1048576)}MB）`), { code: "ZIP_TOO_LARGE" });
    }
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw Object.assign(new Error("ZIP 本地文件头损坏"), { code: "ZIP_INVALID" });
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) throw Object.assign(new Error("ZIP 数据越界"), { code: "ZIP_INVALID" });
    const raw = buf.subarray(dataStart, dataEnd);
    const content = method === 0 ? raw : (method === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: maxEntryBytes }) : null);
    if (!content) throw Object.assign(new Error(`不支持的 ZIP 压缩方法 ${method}`), { code: "ZIP_METHOD_UNSUPPORTED" });
    if (content.length !== uncompSize || crc32(content) !== crc) {
      throw Object.assign(new Error(`ZIP 条目 CRC 校验失败：${safeRel}`), { code: "ZIP_CRC_MISMATCH" });
    }
    const targetPath = path.resolve(rootResolved, safeRel);
    if (targetPath !== rootResolved && !targetPath.startsWith(rootResolved + path.sep)) {
      throw Object.assign(new Error(`ZIP 路径逃逸：${safeRel}`), { code: "ZIP_PATH_ESCAPE" });
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content, { mode: 0o600 });
    totalBytes += content.length;
    files.push({ path: safeRel, size: content.length });
  }
  return { fileCount: files.length, totalBytes, files };
}
