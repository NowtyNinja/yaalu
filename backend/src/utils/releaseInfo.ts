import fs from 'fs';
import path from 'path';

export interface ApkAssetInfo {
  filename: string;
  filePath: string;
  version: string;
  sizeBytes: number;
  sizeMb: string;
  downloadUrl: string;
}

export interface ReleaseInfo {
  version: string;
  arm64: Omit<ApkAssetInfo, 'filePath'> | null;
  arm32: Omit<ApkAssetInfo, 'filePath'> | null;
}

function parseVersionParts(filename: string): number[] {
  const match = filename.match(/v?(\d+)\.(\d+)\.(\d+)/i);
  if (!match) return [0, 0, 0];
  return [parseInt(match[1], 10), parseInt(match[2], 10), parseInt(match[3], 10)];
}

function compareVersionsDesc(a: string, b: string): number {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  for (let i = 0; i < 3; i++) {
    if (pb[i] !== pa[i]) return pb[i] - pa[i];
  }
  return b.localeCompare(a);
}

function scanApkCandidates(is32Bit: boolean): ApkAssetInfo | null {
  const searchDirs = [
    path.resolve(__dirname, '../../releases'),
    path.resolve(__dirname, '../../../'),
  ];

  const candidates: string[] = [];
  for (const dir of searchDirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        if (!file.toLowerCase().endsWith('.apk')) continue;
        const lower = file.toLowerCase();
        const isLegacy32 = lower.includes('32bit') || lower.includes('armeabi-v7a');
        if (is32Bit === isLegacy32) {
          candidates.push(path.join(dir, file));
        }
      }
    } catch (_) {}
  }

  candidates.sort((a, b) => compareVersionsDesc(path.basename(a), path.basename(b)));

  for (const filePath of candidates) {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      const filename = path.basename(filePath);
      const parts = parseVersionParts(filename);
      const version = parts.some((n) => n > 0) ? parts.join('.') : '1.0.17';
      return {
        filename,
        filePath,
        version,
        sizeBytes: stat.size,
        sizeMb: (stat.size / (1024 * 1024)).toFixed(1),
        downloadUrl: is32Bit ? `/download-apk?arch=32&v=${version}` : `/download-apk?v=${version}`,
      };
    } catch (_) {}
  }

  return null;
}

/** Resolve the latest Android APK asset for 64-bit (default) or 32-bit downloads. */
export function resolveApkAsset(is32Bit: boolean): ApkAssetInfo | null {
  const primary = scanApkCandidates(is32Bit);
  if (primary) return primary;
  return is32Bit ? scanApkCandidates(false) : null;
}

/** Return public release metadata (version and file sizes) for the download page. */
export function getReleaseInfo(): ReleaseInfo {
  const arm64 = resolveApkAsset(false);
  const arm32 = scanApkCandidates(true);

  const stripPath = (asset: ApkAssetInfo | null) => {
    if (!asset) return null;
    const { filePath: _ignored, ...publicFields } = asset;
    return publicFields;
  };

  return {
    version: arm64?.version || arm32?.version || '1.0.17',
    arm64: stripPath(arm64),
    arm32: stripPath(arm32),
  };
}
