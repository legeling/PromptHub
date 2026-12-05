import { describe, expect, it } from "vitest";
import {
  generationTransferApproved,
  generationTransferTarget,
} from "@prompthub/shared/utils/generation-transfer-scope";
import {
  mergePortableRendererSettings,
  portableRendererSettings,
} from "@prompthub/core/renderer-settings-codec";
import { SNAPSHOT_DEVICE_SETTINGS } from "@prompthub/core/workspace-snapshot-policy";

describe("automatic generation transfer consent", () => {
  it("binds WebDAV consent to the endpoint and account without including the password", () => {
    const settings = {
      webdavUrl: "https://files.test/team/",
      webdavUsername: "a",
    };
    const target = generationTransferTarget("webdav", settings);
    expect(target?.label).toContain("/team");
    expect(generationTransferApproved("webdav", settings)).toBe(false);
    const approved = {
      ...settings,
      generationTransferApprovals: { webdav: target?.token },
    };
    const rotated = {
      ...approved,
      webdavUrl: "https://files.test/team",
      webdavPassword: "rotated",
    };
    expect(generationTransferApproved("webdav", rotated)).toBe(true);
    expect(
      generationTransferApproved("webdav", {
        ...approved,
        webdavUsername: "a ",
      }),
    ).toBe(false);
    expect(
      generationTransferApproved("webdav", {
        ...approved,
        webdavUrl: "https://files.test/other",
      }),
    ).toBe(false);
    expect(
      generationTransferTarget("webdav", {
        webdavUrl: "https://a:b@files.test/",
      }),
    ).toBeNull();
  });

  it("binds S3 consent to the specific storage location and access identity", () => {
    const settings = {
      s3Endpoint: "http://localhost:3987",
      s3Region: "local",
      s3Bucket: "backup",
      s3BackupPrefix: "/old/",
      s3AccessKeyId: "example-account",
    };
    const target = generationTransferTarget("s3", settings);
    expect(target?.label).toBe("http://localhost:3987/backup/old");
    const approved = {
      ...settings,
      generationTransferApprovals: { s3: target?.token },
    };
    expect(
      generationTransferApproved("s3", { ...approved, s3BackupPrefix: "old" }),
    ).toBe(true);
    for (const key of [
      "s3AccessKeyId",
      "s3Bucket",
      "s3Region",
      "s3BackupPrefix",
    ] as const) {
      expect(
        generationTransferApproved("s3", { ...approved, [key]: "other" }),
      ).toBe(false);
    }
  });

  it("uses the self-hosted snapshot account and the canonical Web origin", () => {
    const settings = {
      selfHostedSyncUrl: "https://example.test/team/api/data?view=list#backup",
      selfHostedSyncUsername: "user",
    };
    const target = generationTransferTarget("self-hosted", settings);
    expect(target?.label).toBe("https://example.test/team (user)");
    const approved = {
      ...settings,
      generationTransferApprovals: { "self-hosted": target?.token },
    };
    expect(
      generationTransferApproved("self-hosted", {
        ...approved,
        selfHostedSyncUrl: "https://example.test/team",
      }),
    ).toBe(true);
    expect(
      generationTransferApproved("self-hosted", {
        ...approved,
        selfHostedSyncUsername: "other",
      }),
    ).toBe(false);
  });

  it("excludes local consent from portable settings and full workspace snapshots", () => {
    const original = { generationTransferApprovals: { webdav: "local" } };
    const incoming = { generationTransferApprovals: { s3: "foreign" } };
    expect(portableRendererSettings(original)).not.toHaveProperty(
      "generationTransferApprovals",
    );
    expect(mergePortableRendererSettings({}, incoming)).not.toHaveProperty(
      "generationTransferApprovals",
    );
    expect(mergePortableRendererSettings(original, incoming)).toMatchObject(
      original,
    );
    expect(SNAPSHOT_DEVICE_SETTINGS.has("generationTransferApprovals")).toBe(
      true,
    );
  });
});
