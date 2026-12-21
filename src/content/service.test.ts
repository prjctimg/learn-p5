import { describe, expect, it, jest, beforeEach } from "@jest/globals";
import { bootstrapContent } from "./service";
import type { ContentPack } from "../types";

let mockSeedRaw = "";
const mockDownloadAsync = jest.fn<() => Promise<{ uri: string; status: number }>>();
const mockGetInfoAsync = jest.fn<() => Promise<{ exists: boolean; isDirectory: boolean; size: number }>>();
const mockReadAsStringAsync = jest.fn<() => Promise<string>>();
const mockReadCachedContent = jest.fn<() => Promise<ContentPack | null>>();

jest.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///cache/",
  makeDirectoryAsync: jest.fn(async () => {}),
  deleteAsync: jest.fn(async () => {}),
  getInfoAsync: (...args: unknown[]) => mockGetInfoAsync(...(args as [])),
  readAsStringAsync: (...args: unknown[]) => mockReadAsStringAsync(...(args as [])),
  createDownloadResumable: () => ({ downloadAsync: () => mockDownloadAsync() }),
}));

jest.mock("./storage", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { parseContentPack } = require("./parse");
  return {
    readCachedContent: () => mockReadCachedContent(),
    writeCachedContent: async (raw: string, meta: { packSha256: string }) => {
      const pack = parseContentPack(raw) as ContentPack;
      pack.packSha256 = meta.packSha256;
      return pack;
    },
  };
});

jest.mock(
  "./pack.generated",
  () => ({
    get BUNDLED_PACK_RAW() {
      return mockSeedRaw;
    },
    BUNDLED_PACK_VERSION: "bundled-seed",
    BUNDLED_PACK_SHA256: "seed-sha",
  }),
  { virtual: true }
);

function validPack(overrides: Partial<ContentPack> = {}): ContentPack {
  return {
    schemaVersion: 2,
    contentVersion: "v2",
    generatedAt: new Date().toISOString(),
    p5Assets: {},
    courses: [],
    reference: {
      byName: {},
      functionNames: [],
      metadata: {
        generatedAt: new Date().toISOString(),
        p5Version: "2.4.0-rc.1",
        symbolCount: 0,
      },
    },
    ...overrides,
  };
}

const packRaw = JSON.stringify(validPack());
const packBytes = Buffer.byteLength(packRaw, "utf8");
const manifest = {
  schemaVersion: 2,
  contentVersion: "v2",
  packUrl: "pack.json",
  packSize: packBytes,
  packSha256: "abc",
};

function mockFetchManifestOk() {
  global.fetch = jest.fn(async (url: unknown) => {
    if (String(url).includes("manifest.json")) {
      return { ok: true, status: 200, json: async () => manifest } as Response;
    }
    return {
      ok: true,
      status: 200,
      text: async () => packRaw,
    } as Response;
  }) as typeof fetch;
}

describe("bootstrapContent", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSeedRaw = "";
    mockReadCachedContent.mockResolvedValue(null);
    mockDownloadAsync.mockResolvedValue({ uri: "file:///cache/content/download.json", status: 200 });
    mockGetInfoAsync.mockResolvedValue({ exists: true, isDirectory: false, size: packBytes });
    mockReadAsStringAsync.mockResolvedValue(packRaw);
  });

  it("returns a current cached pack without downloading", async () => {
    mockFetchManifestOk();
    mockReadCachedContent.mockResolvedValue(
      validPack({ contentVersion: "v2", packSha256: "abc" })
    );

    const result = await bootstrapContent();
    expect(result.pack.contentVersion).toBe("v2");
    expect(result.updated).toBe(false);
    expect(mockDownloadAsync).not.toHaveBeenCalled();
  });

  it("falls back to fetch when the native download returns an HTTP error", async () => {
    mockFetchManifestOk();
    mockDownloadAsync.mockResolvedValue({
      uri: "file:///cache/content/download.json",
      status: 404,
    });

    const result = await bootstrapContent();
    expect(result.pack.contentVersion).toBe("v2");
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining("pack.json")
    );
  });

  it("boots from the bundled seed when every download fails", async () => {
    mockSeedRaw = JSON.stringify(validPack({ contentVersion: "bundled-seed" }));
    global.fetch = jest.fn(async () => {
      throw new Error("Network request failed");
    }) as typeof fetch;

    const result = await bootstrapContent();
    expect(result.pack.contentVersion).toBe("bundled-seed");
    expect(result.updated).toBe(false);
  });

  it("uses the cached pack when the manifest cannot be fetched", async () => {
    mockReadCachedContent.mockResolvedValue(
      validPack({ contentVersion: "cached", packSha256: "old" })
    );
    global.fetch = jest.fn(async () => {
      throw new Error("Network request failed");
    }) as typeof fetch;

    const result = await bootstrapContent();
    expect(result.pack.contentVersion).toBe("cached");
  });

  it("throws when downloads fail and there is no cache or seed", async () => {
    global.fetch = jest.fn(async () => {
      throw new Error("Network request failed");
    }) as typeof fetch;

    await expect(bootstrapContent()).rejects.toThrow(/network request failed/i);
  });
});
