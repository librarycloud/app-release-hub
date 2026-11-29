import { describe, it, expect, beforeAll, afterAll } from "vitest";
import Fastify from "fastify";
import path from "node:path";
import { mkdir, writeFile, rm, stat } from "node:fs/promises";
import { initSchema } from "../src/db/schema.js";
import { db } from "../src/db/index.js";
import { config } from "../src/config.js";
import publicRoutes from "../src/routes/publicRoutes.js";
import adminRoutes from "../src/routes/adminRoutes.js";
import { insertApp, upsertVersion, getVersion } from "../src/services/storageAdapter.js";
import { createManualVersion } from "../src/services/releaseService.js";
import { getSafeFilePath } from "../src/utils/pathSecurity.js";

const TEST_API_KEY = "test-regression-key";

describe("Project-wide Bugfix Regression Suite", () => {
  let app;

  beforeAll(async () => {
    config.adminApiKey = TEST_API_KEY;
    initSchema();
    app = Fastify();
    await app.register(publicRoutes);
    await app.register(adminRoutes);
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    for (const id of ["reg-manual-app", "reg-channel-app", "reg-private-ios", "reg-range-app", "reg-delete-app"]) {
      db.prepare("DELETE FROM app_devices WHERE app_id = ?").run(id);
      db.prepare("DELETE FROM patches WHERE app_id = ?").run(id);
      db.prepare("DELETE FROM versions WHERE app_id = ?").run(id);
      db.prepare("DELETE FROM apps WHERE app_id = ?").run(id);
      await rm(path.resolve(config.filesDir, id), { recursive: true, force: true }).catch(() => {});
    }
  });

  it("should parse multipart-like string booleans, empty releaseNotes, and rollout 0 in createManualVersion", async () => {
    insertApp({ appId: "reg-manual-app", name: "Reg Manual", platform: "android" });

    const v1 = await createManualVersion("reg-manual-app", {
      versionCode: 100,
      versionName: "1.0.0-(beta)+1",
      forceUpdate: "false",
      releaseNotes: "",
      rolloutPercentage: "0",
      fileUrl: "https://example.com/v1.apk",
    });

    expect(v1.forceUpdate).toBe(false);
    expect(v1.releaseNotes).toEqual([]);
    expect(v1.rolloutPercentage).toBe(0);

    // Also verify regex special characters in versionName do not crash cumulative notes
    await createManualVersion("reg-manual-app", {
      versionCode: 101,
      versionName: "1.0.1-(rc)+2",
      forceUpdate: "false",
      releaseNotes: ["[1.0.1-(rc)+2] Fixed crash", "Improved UI"],
      fileUrl: "https://example.com/v2.apk",
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/apps/reg-manual-app/version?versionCode=99",
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.versionCode).toBe(101);

    // Empty versionCode query param should not be treated as versionCode=0
    const emptyRes = await app.inject({
      method: "GET",
      url: "/api/apps/reg-manual-app/version?versionCode=",
    });
    expect(emptyRes.statusCode).toBe(200);
    expect(emptyRes.json().data.updateType).toBe("full");
  });

  it("should isolate is_latest, forceUpdate, and pruning across channels", async () => {
    insertApp({
      appId: "reg-channel-app",
      name: "Reg Channel",
      platform: "android",
      maxRetainedVersions: 2,
    });

    upsertVersion("reg-channel-app", {
      versionCode: 90,
      versionName: "0.9.0",
      channel: "stable",
      isLatest: false,
      releaseNotes: ["Stable old"],
    });
    upsertVersion("reg-channel-app", {
      versionCode: 100,
      versionName: "1.0.0",
      channel: "stable",
      isLatest: true,
      forceUpdate: false,
      releaseNotes: ["Stable release"],
    });
    upsertVersion("reg-channel-app", {
      versionCode: 200,
      versionName: "2.0.0-beta",
      channel: "beta",
      isLatest: true,
      forceUpdate: true,
      releaseNotes: ["Beta release"],
    });

    // Stable client upgrading 90 -> 100 should not inherit beta's forceUpdate or notes
    const stableCheck = await app.inject({
      method: "GET",
      url: "/api/apps/reg-channel-app/version?versionCode=90&channel=stable&policy=fallback_full",
    });
    expect(stableCheck.statusCode).toBe(200);
    expect(stableCheck.json().data.forceUpdate).toBe(false);
    expect(stableCheck.json().data.versionCode).toBe(100);

    // Rollback in beta should not clear stable's is_latest
    upsertVersion("reg-channel-app", {
      versionCode: 190,
      versionName: "1.9.0-beta",
      channel: "beta",
      isLatest: false,
    });
    const rbRes = await app.inject({
      method: "POST",
      url: "/admin/apps/reg-channel-app/versions/190/rollback",
      headers: { "x-api-key": TEST_API_KEY },
    });
    expect(rbRes.statusCode).toBe(200);
    expect(getVersion("reg-channel-app", 100).is_latest).toBe(1);
    expect(getVersion("reg-channel-app", 190).is_latest).toBe(1);
    expect(getVersion("reg-channel-app", 200).is_latest).toBe(0);

    // Creating a new beta version triggers pruneOldVersions (maxRetainedVersions=2),
    // which must NEVER delete stable's is_latest=1 (vc=100) even though vc=100 < vc=190/200/210
    await createManualVersion("reg-channel-app", {
      versionCode: 210,
      versionName: "2.1.0-beta",
      channel: "beta",
      fileUrl: "https://example.com/210.apk",
    });
    expect(getVersion("reg-channel-app", 100)).not.toBeNull();
    expect(getVersion("reg-channel-app", 100).is_latest).toBe(1);
  });

  it("should enforce clientToken on electron update and iOS plist and append token to plist URL", async () => {
    insertApp({
      appId: "reg-private-ios",
      name: "Private iOS",
      platform: "ios",
      isPrivate: true,
      clientToken: "secret-ios-token",
    });
    upsertVersion("reg-private-ios", {
      versionCode: 10,
      versionName: "1.0.0",
      isLatest: true,
      fileUrl: "/api/apps/reg-private-ios/releases/release-v10.ipa",
    });

    const unauthElectron = await app.inject({
      method: "GET",
      url: "/api/apps/reg-private-ios/update/darwin/1",
    });
    expect(unauthElectron.statusCode).toBe(403);

    const authElectron = await app.inject({
      method: "GET",
      url: "/api/apps/reg-private-ios/update/darwin/1?token=secret-ios-token",
    });
    expect(authElectron.statusCode).toBe(200);
    expect(authElectron.json().url).toContain("token=secret-ios-token");

    const unauthPlist = await app.inject({
      method: "GET",
      url: "/api/apps/reg-private-ios/install.plist",
    });
    expect(unauthPlist.statusCode).toBe(403);

    const authPlist = await app.inject({
      method: "GET",
      url: "/api/apps/reg-private-ios/install.plist?token=secret-ios-token",
    });
    expect(authPlist.statusCode).toBe(200);
    expect(authPlist.body).toContain("release-v10.ipa?token=secret-ios-token");
  });

  it("should validate Range headers safely and preserve APK headers under Nginx accel", async () => {
    insertApp({ appId: "reg-range-app", name: "Range App", platform: "android" });
    const relDir = getSafeFilePath("reg-range-app", "releases");
    await mkdir(relDir, { recursive: true });
    await writeFile(path.join(relDir, "release-v1.apk"), Buffer.from("0123456789"));

    for (const badRange of ["bytes=abc-def", "bytes=8-2", "bytes=99-100", "bytes=-0"]) {
      const badRes = await app.inject({
        method: "GET",
        url: "/api/apps/reg-range-app/releases/release-v1.apk",
        headers: { range: badRange },
      });
      expect(badRes.statusCode).toBe(416);
    }

    const suffixRes = await app.inject({
      method: "GET",
      url: "/api/apps/reg-range-app/releases/release-v1.apk",
      headers: { range: "bytes=-4" },
    });
    expect(suffixRes.statusCode).toBe(206);
    expect(suffixRes.body).toBe("6789");

    const prevAccel = config.enableNginxAccel;
    config.enableNginxAccel = true;
    try {
      const accelRes = await app.inject({
        method: "GET",
        url: "/api/apps/reg-range-app/releases/release-v1.apk",
      });
      expect(accelRes.statusCode).toBe(200);
      expect(accelRes.headers["content-type"]).toBe("application/vnd.android.package-archive");
      expect(accelRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(accelRes.headers["x-accel-redirect"]).toContain("/reg-range-app/releases/release-v1.apk");

      const missingAccel = await app.inject({
        method: "GET",
        url: "/api/apps/reg-range-app/releases/missing.apk",
      });
      expect(missingAccel.statusCode).toBe(404);
    } finally {
      config.enableNginxAccel = prevAccel;
    }
  });

  it("should return 404 on missing app, clean up files on delete, and surface webhook test errors", async () => {
    const missingUpdate = await app.inject({
      method: "PATCH",
      url: "/admin/apps/non-existent-app",
      headers: { "x-api-key": TEST_API_KEY },
      payload: { name: "New" },
    });
    expect(missingUpdate.statusCode).toBe(404);

    insertApp({ appId: "reg-delete-app", name: "Delete App", platform: "android" });
    const relDir = getSafeFilePath("reg-delete-app", "releases");
    await mkdir(relDir, { recursive: true });
    await writeFile(path.join(relDir, "release-v1.apk"), Buffer.from("apk-data"));

    // Webhook test without configured URL should return 400 instead of silent 200
    const badWebhookRes = await app.inject({
      method: "POST",
      url: "/admin/apps/reg-delete-app/webhook/test",
      headers: { "x-api-key": TEST_API_KEY },
      payload: {},
    });
    expect(badWebhookRes.statusCode).toBe(400);

    const delRes = await app.inject({
      method: "DELETE",
      url: "/admin/apps/reg-delete-app",
      headers: { "x-api-key": TEST_API_KEY },
    });
    expect(delRes.statusCode).toBe(200);

    await expect(stat(path.resolve(config.filesDir, "reg-delete-app"))).rejects.toThrow();
  });
});
