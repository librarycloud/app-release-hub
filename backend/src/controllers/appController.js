import { createReadStream, createWriteStream } from "node:fs";
import { stat, mkdir, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import { config } from "../config.js";
import {
  getApp, recordSyncResult, recordAppCheck, recordReleaseDownload, recordPatchDownload, 
  getAppStats, getGlobalStats, recordDeviceActive, exportAllAppsConfig, importAppsConfig,
  getAppDevices, deleteAppDevice
} from "../services/storageAdapter.js";
import {
  getAllApps, getAppById, registerApp, updateAppConfig, removeApp
} from "../services/appRegistryService.js";
import {
  syncLatestRelease, syncHistoricalReleases, generatePatchBetweenVersions, 
  generateAllMissingPatchesForVersion, deleteReleaseVersion, createManualVersion,
  previewLatestRelease, rollbackToVersion
} from "../services/releaseService.js";
import { getVersionForClient, getPatchMatrix, updateVersionConfig } from "../services/versionService.js";
import { getDownloadUrl, getFileMeta, saveFile } from "../services/storageProvider.js";
import { sendWebhookNotification } from "../services/notificationService.js";
import { checkBsdiffAvailable } from "../services/patchService.js";
import {
  getSafeAppDir,
  getSafeFilePath,
  assertSafeLocalPath,
  sanitizeAppId,
  sanitizeFilename,
  sanitizeSubDir,
} from "../utils/pathSecurity.js";

function ok(reply, data, message = "ok") {
  return reply.send({ code: 0, message, data });
}

function appFilesDir(appId) { return getSafeAppDir(appId); }

async function requireApp(appId, reply) {
  let safeId;
  try {
    safeId = sanitizeAppId(appId);
  } catch (err) {
    reply.code(400).send({ code: 400, message: err.message });
    return null;
  }
  const app = getAppById(safeId);
  if (!app) {
    reply.code(404).send({ code: 404, message: `App "${safeId}" 不存在` });
    return null;
  }
  return app;
}

function validateClientToken(app, request) {
  if (!app.isPrivate) return true;
  const rawToken = request.headers["x-client-token"] || request.query.token;
  const token = Array.isArray(rawToken) ? rawToken[0] : String(rawToken || "");
  const expected = String(app.clientToken || "");
  if (!token || !expected) return false;
  const bufA = Buffer.from(token, "utf8");
  const bufB = Buffer.from(expected, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function appendClientToken(url, app) {
  if (!url || !app?.isPrivate || !app?.clientToken) return url;
  if (/[?&]token=/.test(url)) return url;
  const tokenQuery = `token=${encodeURIComponent(app.clientToken)}`;
  return url.includes("?") ? `${url}&${tokenQuery}` : `${url}?${tokenQuery}`;
}

// ─── Public ──────────────────────────────────────────────────────────────────

export async function clientVersionController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;

  if (!validateClientToken(app, request)) {
    return reply.code(403).send({ code: 403, message: "无权访问此私有 App" });
  }

  try { recordAppCheck(appId); } catch {}
  reply.header("Cache-Control", "no-store, no-cache, must-revalidate").header("Pragma", "no-cache");
  const currentVersionCode = request.query.versionCode || request.query.currentVersionCode;
  const policy = request.query.policy;
  const channel = request.query.channel || "stable";
  const deviceId = request.query.deviceId || request.headers["x-device-id"] || "";
  const deviceModel = request.query.deviceModel || request.headers["x-device-model"] || "";
  const osVersion = request.query.osVersion || request.headers["x-os-version"] || "";

  if (deviceId) {
    try {
      recordDeviceActive(appId, deviceId, {
        platform: app.platform,
        deviceModel,
        osVersion,
        versionCode: Number(currentVersionCode) || null,
      });
    } catch {}
  }

  const versionData = await getVersionForClient(appId, { currentVersionCode, policy, channel, deviceId });
  if (versionData && app.isPrivate && app.clientToken) {
    if (versionData.downloadUrl) versionData.downloadUrl = appendClientToken(versionData.downloadUrl, app);
    if (versionData.patchUrl) versionData.patchUrl = appendClientToken(versionData.patchUrl, app);
    if (versionData.fallbackUrl) versionData.fallbackUrl = appendClientToken(versionData.fallbackUrl, app);
    if (versionData.apkUrl) versionData.apkUrl = appendClientToken(versionData.apkUrl, app);
    if (versionData.fallbackApkUrl) versionData.fallbackApkUrl = appendClientToken(versionData.fallbackApkUrl, app);
  }

  return ok(reply, versionData);
}

export async function getShareInfoController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;

  if (app.isPrivate && !validateClientToken(app, request)) {
    return reply.send({
      code: 403,
      message: "该 App 已开启私有保护，请输入访问 Token",
      data: {
        isPrivate: true,
        requireAuth: true,
        appId: app.appId,
        name: app.name,
        platform: app.platform,
      },
    });
  }

  const channel = request.query.channel || "stable";
  const versionData = await getVersionForClient(appId, { channel, policy: "fallback_full" });

  const tokenParam = app.isPrivate && app.clientToken ? `?token=${encodeURIComponent(app.clientToken)}` : "";
  const iosPlistUrl = app.platform === "ios" ? `/api/apps/${appId}/install.plist${tokenParam}` : null;
  const rawDownloadUrl = versionData ? (versionData.downloadUrl || versionData.fallbackUrl || "") : "";

  return ok(reply, {
    appId: app.appId,
    name: app.name,
    platform: app.platform,
    isPrivate: app.isPrivate,
    channel,
    hasRelease: Boolean(versionData),
    version: versionData ? {
      versionName: versionData.versionName,
      versionCode: versionData.versionCode,
      size: versionData.size || versionData.fallbackSize || 0,
      sha256: versionData.sha256 || versionData.targetApkSha256 || "",
      publishedAt: versionData.publishedAt,
      releaseNotes: versionData.releaseNotes || [],
      downloadUrl: appendClientToken(rawDownloadUrl, app),
      iosPlistUrl,
    } : null,
  });
}

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || typeof rangeHeader !== "string") return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return { invalid: true };
  const [, startStr, endStr] = match;
  if (startStr === "" && endStr === "") return { invalid: true };

  if (startStr === "") {
    // Suffix range: bytes=-N
    const suffixLen = Number(endStr);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0 || totalSize <= 0) return { invalid: true };
    const start = Math.max(0, totalSize - suffixLen);
    return { start, end: totalSize - 1 };
  }

  const start = Number(startStr);
  const end = endStr !== "" ? Number(endStr) : totalSize - 1;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end >= totalSize || start > end) {
    return { invalid: true };
  }
  return { start, end };
}

async function serveFileWithRange(request, reply, appId, subDir, filename, recordStatFn) {
  const app = await requireApp(appId, reply);
  if (!app) return;

  if (!validateClientToken(app, request)) {
    return reply.code(403).send({ code: 403, message: "无权下载此私有 App" });
  }

  let safeSubDir, safeFilename;
  try {
    safeSubDir = sanitizeSubDir(subDir);
    safeFilename = sanitizeFilename(filename);
  } catch (err) {
    return reply.code(400).send({ code: 400, message: err.message });
  }

  const meta = await getFileMeta(app.appId, safeSubDir, safeFilename);
  if (!meta.exists) return reply.code(404).send({ code: 404, message: "文件不存在" });

  const range = request.headers.range;
  const parsedRange = range ? parseByteRange(range, meta.size) : null;
  if (parsedRange?.invalid) {
    return reply.code(416).header("Content-Range", `bytes */${meta.size}`).send();
  }

  const isFirstChunk = !parsedRange || parsedRange.start === 0;
  if (isFirstChunk && request.method === "GET") {
    try { recordStatFn(app.appId, safeFilename); } catch {}
  }

  if (config.storageType === "s3") {
    const url = await getDownloadUrl(app.appId, safeSubDir, safeFilename, app.isPrivate);
    return reply.redirect(302, url);
  }

  reply.header("Accept-Ranges", "bytes");
  reply.header("Content-Disposition", `attachment; filename="${safeFilename}"`);
  reply.header("X-Content-Type-Options", "nosniff");
  reply.header("Cache-Control", "public, max-age=2592000, immutable");
  if (safeFilename.toLowerCase().endsWith(".apk")) {
    reply.header("Content-Type", "application/vnd.android.package-archive");
  } else {
    reply.header("Content-Type", "application/octet-stream");
  }

  if (config.enableNginxAccel) {
    return reply
      .header("X-Accel-Redirect", `${config.nginxInternalPathPrefix}/${app.appId}/${safeSubDir}/${safeFilename}`)
      .send();
  }

  const safeFilePath = assertSafeLocalPath(meta.path);
  const size = meta.size;

  if (parsedRange) {
    const { start, end } = parsedRange;
    reply
      .code(206)
      .header("Content-Range", `bytes ${start}-${end}/${size}`)
      .header("Content-Length", end - start + 1);
    return reply.send(createReadStream(safeFilePath, { start, end }));
  }

  reply.header("Content-Length", size);
  return reply.send(createReadStream(safeFilePath));
}

export async function serveReleaseController(request, reply) {
  return serveFileWithRange(request, reply, request.params.appId, "releases", request.params.filename, recordReleaseDownload);
}


export async function electronUpdateController(request, reply) {
  const { appId, currentVersion } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;

  if (!validateClientToken(app, request)) {
    return reply.code(403).send({ code: 403, message: "无权访问此私有 App" });
  }

  const channel = request.query.channel || "stable";
  const result = await getVersionForClient(appId, { currentVersionCode: currentVersion, policy: "fallback_full", channel });
  
  if (!result || !result.hasUpdate) {
    return reply.code(204).send(); // 204 No Content for Electron autoUpdater when no update
  }

  // Construct absolute URL safely (prevent double baseUrl if result.downloadUrl already resolved)
  const downloadUrl = appendClientToken(ensureAbsoluteUrl(result.downloadUrl, request), app);

  return reply.send({
    name: result.versionName || result.versionCode,
    notes: Array.isArray(result.releaseNotes) ? result.releaseNotes.join("\n") : result.releaseNotes,
    pub_date: result.publishedAt ? new Date(result.publishedAt).toISOString() : new Date().toISOString(),
    url: downloadUrl
  });
}

function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function ensureAbsoluteUrl(url, request) {
  if (!url) return "";
  if (/^https?:\/\//i.test(url)) return url;
  const baseUrl = (config.downloadBaseUrl || `${request.protocol}://${request.hostname}`).replace(/\/+$/, "");
  const cleanPath = url.startsWith("/") ? url : `/${url}`;
  return `${baseUrl}${cleanPath}`;
}

export async function iosManifestController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;

  if (!validateClientToken(app, request)) {
    return reply.code(403).send({ code: 403, message: "无权访问此私有 App" });
  }

  const channel = request.query.channel || "stable";
  const result = await getVersionForClient(appId, { policy: "fallback_full", channel });
  if (!result || !result.downloadUrl) {
    return reply.code(404).send("No iOS version available");
  }

  const downloadUrl = appendClientToken(ensureAbsoluteUrl(result.downloadUrl, request), app);
  const bundleId = escapeXml(app.bundleId || app.bundleIdentifier || appId);
  const bundleVersion = escapeXml(result.versionName || result.versionCode);
  const title = escapeXml(app.name);
  
  const manifest = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>items</key>
    <array>
        <dict>
            <key>assets</key>
            <array>
                <dict>
                    <key>kind</key>
                    <string>software-package</string>
                    <key>url</key>
                    <string>${escapeXml(downloadUrl)}</string>
                </dict>
            </array>
            <key>metadata</key>
            <dict>
                <key>bundle-identifier</key>
                <string>${bundleId}</string>
                <key>bundle-version</key>
                <string>${bundleVersion}</string>
                <key>kind</key>
                <string>software</string>
                <key>title</key>
                <string>${title}</string>
            </dict>
        </dict>
    </array>
</dict>
</plist>`;

  reply.header('Content-Type', 'text/xml');
  return reply.send(manifest);
}

export async function servePatchController(request, reply) {
  return serveFileWithRange(request, reply, request.params.appId, "patches", request.params.filename, recordPatchDownload);
}

// ─── Admin ───────────────────────────────────────────────────────────────────

export async function listAppsController(_request, reply) { return ok(reply, getAllApps()); }

export async function createAppController(request, reply) {
  const data = request.body || {};
  const app = registerApp(data);
  return reply.code(201).send({ code: 0, message: "App 注册成功", data: app });
}

export async function updateAppController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;
  const updated = updateAppConfig(app.appId, request.body || {});
  return ok(reply, updated, "App 配置已更新");
}

export async function deleteAppController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;
  await removeApp(app.appId);
  return ok(reply, null, `App "${app.appId}" 已删除`);
}

export async function syncReleaseController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;
  const token = config.resolveGithubToken(appId);
  try {
    const result = await syncLatestRelease(appId, {
      githubRepo: app.githubRepo,
      githubApiUrl: app.githubApiUrl,
      token,
      platform: app.platform,
      assetPattern: app.assetPattern,
    });
    recordSyncResult(appId);
    return ok(reply, result, "Release 已同步");
  } catch (err) {
    recordSyncResult(appId, { error: err.message });
    throw err;
  }
}

export async function patchMatrixController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;
  return ok(reply, await getPatchMatrix(appId));
}

export async function generatePatchController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;
  const { fromVersionCode, targetVersionCode } = request.body || {};
  const result = await generatePatchBetweenVersions(appId, fromVersionCode, targetVersionCode);
  return ok(reply, result, "差分补丁已生成");
}

export async function generateAllPatchesController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;
  const { targetVersionCode } = request.body || {};
  const result = await generateAllMissingPatchesForVersion(appId, targetVersionCode, null);
  return ok(reply, result, `已生成 ${result.generatedCount} 个差分补丁`);
}

export async function syncAllAppsController(_request, reply) {
  const { runAutoSyncCycle } = await import("../services/autoSyncService.js");
  const result = await runAutoSyncCycle({ forceAll: true });
  return ok(reply, result, "全部自动同步任务已触发");
}

export async function updateVersionController(request, reply) {
  const { appId, versionCode } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;
  const result = await updateVersionConfig(appId, versionCode, request.body || {});
  return ok(reply, result, "版本配置已更新");
}

export async function deleteVersionController(request, reply) {
  const { appId, versionCode } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;
  const result = await deleteReleaseVersion(appId, versionCode);
  return ok(reply, result, `版本 v${versionCode} 及关联差分包已删除`);
}

export async function syncHistoryReleasesController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;
  const { limit = 50, autoGeneratePatches = false } = request.body || {};
  const result = await syncHistoricalReleases(appId, { limit, autoGeneratePatches });
  return ok(reply, result, `已同步历史版本 (导入 ${result.importedCount} 个，跳过 ${result.skippedCount} 个)`);
}

export async function createVersionController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;

  if (request.isMultipart()) {
    const parts = request.parts();
    const fields = {};
    let tempFilePath = null;
    let originalFilename = null;

    try {
      for await (const part of parts) {
        if (part.type === "file") {
          if (tempFilePath) await rm(tempFilePath, { force: true }).catch(() => {});
          originalFilename = sanitizeFilename(part.filename);
          const uploadDir = getSafeFilePath(app.appId, "uploads");
          await mkdir(uploadDir, { recursive: true });
          const ext = path.extname(originalFilename || "");
          const cleanExt = /^[a-zA-Z0-9.]+$/.test(ext) ? ext : "";
          const tmpName = sanitizeFilename(`.upload-${Date.now()}-${Math.random().toString(36).slice(2)}${cleanExt}`);
          tempFilePath = getSafeFilePath(app.appId, "uploads", tmpName);
          await pipeline(part.file, createWriteStream(tempFilePath));
        } else {
          fields[part.fieldname] = part.value;
        }
      }

      const fileInfo = tempFilePath ? { filePath: tempFilePath, originalFilename } : null;
      const result = await createManualVersion(app.appId, fields, fileInfo);
      return reply.code(201).send({ code: 0, message: "版本创建成功", data: result });
    } catch (err) {
      if (tempFilePath) await rm(tempFilePath, { force: true }).catch(() => {});
      throw err;
    }
  } else {
    const result = await createManualVersion(app.appId, request.body || {}, null);
    return reply.code(201).send({ code: 0, message: "版本创建成功", data: result });
  }
}

export async function uploadPatchController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;

  if (!request.isMultipart()) return reply.code(400).send({code:400, message:"需要表单上传文件"});
  
  const parts = request.parts();
  const fields = {};
  let tempFilePath = null;
  
  try {
    for await (const part of parts) {
      if (part.type === "file") {
        const uploadDir = getSafeFilePath(app.appId, "uploads");
        await mkdir(uploadDir, { recursive: true });
        const tmpName = sanitizeFilename(`patch-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
        tempFilePath = getSafeFilePath(app.appId, "uploads", tmpName);
        await pipeline(part.file, createWriteStream(tempFilePath));
      } else {
        fields[part.fieldname] = part.value;
      }
    }
    
    if (!fields.fromVersionCode || !fields.targetVersionCode || !tempFilePath) {
      throw new Error("参数不完整 (fromVersionCode, targetVersionCode, file)");
    }
    
    const patchFileName = sanitizeFilename(`patch-v${fields.fromVersionCode}-to-v${fields.targetVersionCode}.patch`);
    await saveFile(app.appId, "patches", patchFileName, tempFilePath);
    
    // We can also trigger a manual upsertPatch here, but releaseService generates the DB record.
    // For manual patch upload, we'd need to insert it manually.
    const { computeFileSha256 } = await import("../services/patchService.js");
    const { upsertPatch } = await import("../services/storageAdapter.js");
    
    const sha256 = await computeFileSha256(tempFilePath);
    const size = (await stat(tempFilePath)).size;
    
    upsertPatch(app.appId, {
      fromVersionCode: Number(fields.fromVersionCode),
      targetVersionCode: Number(fields.targetVersionCode),
      patchFile: patchFileName,
      patchUrl: `/api/apps/${app.appId}/patches/${patchFileName}`,
      patchSha256: sha256,
      patchSize: size
    });
    
    return ok(reply, null, "补丁上传成功");
  } finally {
    if (tempFilePath) await rm(tempFilePath, {force:true}).catch(()=>{});
  }
}

export async function testWebhookController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;
  const { webhookUrl, webhookType } = request.body || {};
  try {
    await sendWebhookNotification(appId, "test", {}, {
      throwOnError: true,
      overrideUrl: webhookUrl,
      overrideType: webhookType,
    });
    return ok(reply, null, "测试 Webhook 消息已发送");
  } catch (err) {
    return reply.code(400).send({ code: 400, message: err.message || "Webhook 测试发送失败" });
  }
}

export async function getGlobalStatsController(_request, reply) {
  const stats = getGlobalStats();
  const bsdiffAvailable = await checkBsdiffAvailable();
  return ok(reply, { ...stats, bsdiffAvailable });
}
export async function getAppStatsController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;
  return ok(reply, getAppStats(appId));
}

export async function previewReleaseController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;

  try {
    const preview = await previewLatestRelease(appId);
    return ok(reply, preview);
  } catch (err) {
    return reply.code(400).send({ code: 400, message: err.message });
  }
}

export async function rollbackVersionController(request, reply) {
  const { appId, versionCode } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;

  try {
    const result = await rollbackToVersion(appId, versionCode);
    return ok(reply, result, `已成功将版本 v${result.versionName} 设为最新生效版本`);
  } catch (err) {
    return reply.code(400).send({ code: 400, message: err.message });
  }
}

export async function exportAppsController(_request, reply) {
  const apps = exportAllAppsConfig();
  return ok(reply, apps);
}

export async function importAppsController(request, reply) {
  const appsList = request.body;
  if (!Array.isArray(appsList)) {
    return reply.code(400).send({ code: 400, message: "请求体必须为 App 配置数组" });
  }
  const result = importAppsConfig(appsList);
  return ok(reply, result, `批量导入完成: 新增 ${result.createdCount} 个，更新 ${result.updatedCount} 个`);
}

export async function listAppDevicesController(request, reply) {
  const { appId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;
  const devices = getAppDevices(appId);
  return ok(reply, devices);
}

export async function deleteAppDeviceController(request, reply) {
  const { appId, deviceId } = request.params;
  const app = await requireApp(appId, reply);
  if (!app) return;
  const success = deleteAppDevice(appId, deviceId);
  if (success) {
    return ok(reply, null, "设备已删除");
  } else {
    return reply.code(404).send({ code: 404, message: "设备未找到或已被删除" });
  }
}
