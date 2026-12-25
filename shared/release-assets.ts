/**
 * Release 资产命名单一事实源（2026-12-25，自下个版本起生效）。
 *
 * 旧名（Windows `-x64-full.zip`、macOS `-darwin-unpacked.tar.gz`、
 * Linux `-linux-unpacked.tar.gz`）里的 `x64-full` / `darwin` / `unpacked`
 * 对普通用户不友好；新名一眼能分清 Windows / macOS / Linux：
 *
 *   · OPC-Agent-<version>-windows-x64.zip
 *   · OPC-Agent-<version>-macos.tar.gz
 *   · OPC-Agent-<version>-linux.tar.gz
 *
 * `app-<version>.asar` 与 `latest.json` 是应用内更新的信任锚，保持不变。
 *
 * ## 旧名兼容（一个版本周期）
 *
 * 客户端解析 `latest.json` 时不按文件名匹配 full.zip：只读 `assets.full.url`
 * 与 `assets.full.name`，校验 `checkAssetName()`（安全单段文件名 + `.zip`）
 * 与 sha512。因此 v1.0.34 及更早的旧客户端能直接升级到采用新名的版本。
 *
 * 反向兜底（新客户端给 ≤1.0.0 旧公钥客户端拼手动更新直链）按版本号保留
 * 旧名一个周期：≤ `FULL_ZIP_LEGACY_LAST_VERSION` 仍用旧名，之后用新名。
 * 这样回滚到旧版本 Release 时链接也不会指错。
 */

import { compareVersions } from './update-manifest.js';

/** 旧名兼容截止版本（含）；下一个版本起 full.zip 使用新名 */
export const FULL_ZIP_LEGACY_LAST_VERSION = '1.0.34';

export function fullZipAssetName(version: string): string {
  return `OPC-Agent-${version}-windows-x64.zip`;
}

export function legacyFullZipAssetName(version: string): string {
  return `OPC-Agent-${version}-x64-full.zip`;
}

export function macosArchiveAssetName(version: string): string {
  return `OPC-Agent-${version}-macos.tar.gz`;
}

export function linuxArchiveAssetName(version: string): string {
  return `OPC-Agent-${version}-linux.tar.gz`;
}

/** 兼容旧名一个版本周期：旧版本（含 v1.0.34）按旧名，之后按新名 */
export function fullZipNameForVersion(version: string): string {
  try {
    return compareVersions(version, FULL_ZIP_LEGACY_LAST_VERSION) <= 0
      ? legacyFullZipAssetName(version)
      : fullZipAssetName(version);
  } catch {
    // 版本号不合法时不猜旧名，直接用新名（调用方本就先校验过 SemVer）
    return fullZipAssetName(version);
  }
}
