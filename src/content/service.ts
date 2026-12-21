import * as FileSystem from "expo-file-system/legacy";
import { Platform } from "react-native";
import {
  CONTENT_MANIFEST_TIMEOUT_MS,
  CONTENT_MANIFEST_URL,
  CONTENT_SCHEMA_VERSION,
} from "../constants/Content";
import { parseContentPack } from "./parse";
import { readCachedContent, writeCachedContent } from "./storage";
import { setContentPack } from "./store";
import type { ContentManifest, ContentPack } from "../types";

export type ContentProgress = (fraction: number) => void;

export interface BootstrapResult {
  pack: ContentPack;
  updated: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

function resolveContentUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  try {
    return new URL(url, CONTENT_MANIFEST_URL).toString();
  } catch {
    return `${CONTENT_MANIFEST_URL.replace(/[^/]*$/, "")}${url}`;
  }
}

function validateManifest(manifest: ContentManifest): void {
  if (manifest?.schemaVersion !== CONTENT_SCHEMA_VERSION) {
    throw new Error("Unsupported content manifest schema.");
  }
  if (
    typeof manifest.contentVersion !== "string" ||
    typeof manifest.packUrl !== "string" ||
    typeof manifest.packSize !== "number" ||
    typeof manifest.packSha256 !== "string"
  ) {
    throw new Error("The content manifest is incomplete.");
  }
}

async function fetchContentManifestOnce(): Promise<ContentManifest> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CONTENT_MANIFEST_TIMEOUT_MS);
  const separator = CONTENT_MANIFEST_URL.includes("?") ? "&" : "?";
  const url = `${CONTENT_MANIFEST_URL}${separator}_=${Date.now()}`;

  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(`Content server returned ${response.status}.`);
    }

    const manifest = (await response.json()) as ContentManifest;
    validateManifest(manifest);
    return manifest;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("Timed out contacting the content server.");
    }
    throw new Error(errorMessage(error));
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchContentManifest(): Promise<ContentManifest> {
  try {
    return await fetchContentManifestOnce();
  } catch (firstError) {
    // One retry absorbs transient network failures (redirect hiccups,
    // connection resets) that otherwise leave the app stuck on the
    // content gate even though a second attempt would succeed.
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      return await fetchContentManifestOnce();
    } catch {
      throw firstError;
    }
  }
}

function assertPackSize(byteLength: number, manifest: ContentManifest): void {
  if (manifest.packSize > 0 && byteLength !== manifest.packSize) {
    throw new Error("Content download was incomplete.");
  }
}

function byteLengthOf(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).length;
  }
  return unescape(encodeURIComponent(text)).length;
}

async function fetchPackViaFetch(
  packUrl: string,
  manifest: ContentManifest,
  onProgress?: ContentProgress
): Promise<string> {
  const response = await fetch(packUrl);
  if (!response.ok) {
    throw new Error(`Content download failed (${response.status}).`);
  }
  const text = await response.text();
  assertPackSize(byteLengthOf(text), manifest);
  onProgress?.(1);
  return text;
}

async function fetchPackViaFileSystem(
  packUrl: string,
  manifest: ContentManifest,
  cacheDirectory: string,
  onProgress?: ContentProgress
): Promise<string> {
  const dir = `${cacheDirectory}content/`;
  const tempFile = `${dir}download.json`;
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  await FileSystem.deleteAsync(tempFile, { idempotent: true });

  try {
    const download = FileSystem.createDownloadResumable(
      packUrl,
      tempFile,
      {},
      ({ totalBytesWritten, totalBytesExpectedToWrite }) => {
        if (totalBytesExpectedToWrite > 0) {
          onProgress?.(totalBytesWritten / totalBytesExpectedToWrite);
        }
      }
    );
    const result = await download.downloadAsync();
    if (!result) throw new Error("Content download was interrupted.");
    // The native module writes the response body regardless of status, so a
    // 404/redirect-error page would otherwise surface only as a misleading
    // size mismatch. Fail explicitly with the HTTP status instead.
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`Content download failed (${result.status}).`);
    }

    const info = await FileSystem.getInfoAsync(result.uri);
    if (!info.exists || info.isDirectory) {
      throw new Error("Content download did not produce a file.");
    }
    if (typeof info.size === "number") {
      assertPackSize(info.size, manifest);
    }

    return await FileSystem.readAsStringAsync(result.uri);
  } finally {
    await FileSystem.deleteAsync(tempFile, { idempotent: true });
  }
}

async function fetchPackText(
  manifest: ContentManifest,
  onProgress?: ContentProgress
): Promise<string> {
  const packUrl = resolveContentUrl(manifest.packUrl);
  const cacheDirectory = FileSystem.cacheDirectory;
  const useFileSystem = Platform.OS !== "web" && !!cacheDirectory;

  if (!useFileSystem) {
    return fetchPackViaFetch(packUrl, manifest, onProgress);
  }

  try {
    return await fetchPackViaFileSystem(packUrl, manifest, cacheDirectory, onProgress);
  } catch (nativeError) {
    // Fall back to the JS fetch transport: the two stacks fail differently
    // (e.g. native redirect handling vs. the networking module), so a pack
    // that cannot be fetched one way often succeeds the other.
    try {
      return await fetchPackViaFetch(packUrl, manifest, onProgress);
    } catch (fetchError) {
      throw new Error(
        `Content download failed (${errorMessage(nativeError)}; retry: ${errorMessage(fetchError)}).`
      );
    }
  }
}

interface BundledSeed {
  raw: string;
  contentVersion: string;
  packSha256: string;
}

function loadBundledSeed(): BundledSeed | null {
  try {
    // Lazy require: the generated module embeds the full pack (~5 MB) and
    // must not be parsed on every launch — only when the cache is empty and
    // the network download failed. Missing/empty seed (bundle-content could
    // not fetch at build time) simply means "no fallback".
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("./pack.generated") as {
      BUNDLED_PACK_RAW?: unknown;
      BUNDLED_PACK_VERSION?: unknown;
      BUNDLED_PACK_SHA256?: unknown;
    } | null;
    if (!mod || typeof mod.BUNDLED_PACK_RAW !== "string" || mod.BUNDLED_PACK_RAW.length === 0) {
      return null;
    }
    return {
      raw: mod.BUNDLED_PACK_RAW,
      contentVersion: typeof mod.BUNDLED_PACK_VERSION === "string" ? mod.BUNDLED_PACK_VERSION : "",
      packSha256: typeof mod.BUNDLED_PACK_SHA256 === "string" ? mod.BUNDLED_PACK_SHA256 : "",
    };
  } catch {
    return null;
  }
}

async function loadBundledSeedPack(): Promise<ContentPack | null> {
  const seed = loadBundledSeed();
  if (!seed) return null;
  try {
    return await writeCachedContent(seed.raw, {
      contentVersion: seed.contentVersion || "bundled",
      packSha256: seed.packSha256,
    });
  } catch {
    // Caching is best-effort (e.g. storage full); booting offline matters more.
    try {
      return parseContentPack(seed.raw);
    } catch {
      return null;
    }
  }
}

async function seedOrThrow(error: unknown): Promise<BootstrapResult> {
  const seedPack = await loadBundledSeedPack();
  if (seedPack) {
    setContentPack(seedPack);
    return { pack: seedPack, updated: false };
  }
  throw error;
}

function isCachedContentCurrent(
  cached: ContentPack | null,
  manifest: ContentManifest
): cached is ContentPack {
  return Boolean(
    cached &&
      cached.contentVersion === manifest.contentVersion &&
      (!manifest.packSha256 || cached.packSha256 === manifest.packSha256)
  );
}

async function downloadAndCommitContent(
  manifest: ContentManifest,
  onProgress?: ContentProgress
): Promise<ContentPack> {
  const rawPack = await fetchPackText(manifest, onProgress);
  const pack = await writeCachedContent(rawPack, {
    contentVersion: manifest.contentVersion,
    packSha256: manifest.packSha256 ?? "",
  });
  return pack;
}

export async function bootstrapContent(
  onProgress?: ContentProgress
): Promise<BootstrapResult> {
  const cached = await readCachedContent();
  let manifest: ContentManifest;

  try {
    manifest = await fetchContentManifest();
  } catch (error) {
    if (cached) {
      setContentPack(cached);
      return { pack: cached, updated: false };
    }
    return seedOrThrow(error);
  }

  if (isCachedContentCurrent(cached, manifest)) {
    setContentPack(cached);
    return { pack: cached, updated: false };
  }

  try {
    const pack = await downloadAndCommitContent(manifest, onProgress);
    setContentPack(pack);
    return { pack, updated: !!cached };
  } catch (error) {
    if (cached) {
      setContentPack(cached);
      return { pack: cached, updated: false };
    }
    return seedOrThrow(error);
  }
}

export async function checkForContentUpdate(
  current: ContentPack,
  onProgress?: ContentProgress
): Promise<ContentPack | null> {
  const manifest = await fetchContentManifest();
  if (isCachedContentCurrent(current, manifest)) {
    return null;
  }

  const pack = await downloadAndCommitContent(manifest, onProgress);
  setContentPack(pack);
  return pack;
}
