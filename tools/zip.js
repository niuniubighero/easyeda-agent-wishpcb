'use strict';
/**
 * 最小 zip 解压。只用 Node 内置 zlib，不调 unzip / tar / PowerShell。
 *
 * 为什么要自己实现：
 * - Windows 上不保证有 unzip（Git Bash 有，cmd / PowerShell 没有）
 * - `tar -xf` 能解 zip，但对编码和路径穿越的处理随平台变
 * - 官方立创 skill 包只有 3 个文件，解析中央目录足够，不需要完整 zip 库
 *
 * 不支持：zip64（>4GB 或 >65535 项）、加密、非 deflate/store 的压缩方式。
 * 遇到就明确报错，不猜。
 */

const zlib = require('zlib');

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

/** 从尾部回扫找中央目录结尾。注释最长 65535，所以最多回扫这么多。 */
function findEocd(buf) {
  const start = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= start; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

/**
 * @param {Buffer} buf zip 字节
 * @returns {{name:string, data:Buffer}[]}
 */
function unzip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('不是有效的 zip（体积过小）');
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('不是有效的 zip（找不到中央目录结尾）');

  const total = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (total === 0xffff || cdOffset === 0xffffffff) throw new Error('不支持 zip64 包');

  const out = [];
  let p = cdOffset;
  for (let i = 0; i < total; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN_SIG) {
      throw new Error(`中央目录损坏（第 ${i + 1} 项）`);
    }
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const rawSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const cmtLen = buf.readUInt16LE(p + 32);
    const locOff = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + cmtLen;

    if (locOff + 30 > buf.length || buf.readUInt32LE(locOff) !== LOC_SIG) {
      throw new Error('本地文件头损坏：' + name);
    }
    const lNameLen = buf.readUInt16LE(locOff + 26);
    const lExtraLen = buf.readUInt16LE(locOff + 28);
    const dataStart = locOff + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > buf.length) throw new Error('数据区越界：' + name);

    const comp = buf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) data = Buffer.from(comp);
    else if (method === 8) data = zlib.inflateRawSync(comp);
    else throw new Error(`不支持的压缩方式 ${method}：${name}`);
    if (rawSize && data.length !== rawSize) {
      throw new Error(`解压长度不符（期望 ${rawSize}，实际 ${data.length}）：${name}`);
    }
    out.push({ name, data });
  }
  return out;
}

/**
 * 把包内相对路径落到 root 下，拒绝绝对路径与 ..，防止压缩包写到目标目录外。
 */
function safeJoin(root, name) {
  const norm = String(name).replace(/\\/g, '/');
  if (/^([A-Za-z]:|\/)/.test(norm)) throw new Error('拒绝绝对路径：' + name);
  const parts = norm.split('/').filter((x) => x && x !== '.');
  if (parts.some((x) => x === '..')) throw new Error('拒绝路径穿越：' + name);
  return require('path').join(root, ...parts);
}

module.exports = { unzip, safeJoin };
