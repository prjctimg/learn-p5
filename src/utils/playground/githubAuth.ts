import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { Platform } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { GitHubAuthState, GitHubUser } from "../../types";

WebBrowser.maybeCompleteAuthSession();

const TOKEN_KEY = "playground_github_token";
const USER_KEY = "playground_github_user";

// Public GitHub OAuth App client ID for Learn P5 (Device Flow enabled).
// Configure via EXPO_PUBLIC_GITHUB_CLIENT_ID.
export const GITHUB_CLIENT_ID = process.env.EXPO_PUBLIC_GITHUB_CLIENT_ID ?? "";

const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL = "https://api.github.com/user";

export type DeviceFlowStart = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresIn: number;
  interval: number;
};

async function secureGet(key: string): Promise<string | null> {
  if (Platform.OS === "web") return AsyncStorage.getItem(key);
  try { return await SecureStore.getItemAsync(key); } catch { return AsyncStorage.getItem(key); }
}
async function secureSet(key: string, value: string): Promise<void> {
  if (Platform.OS === "web") { await AsyncStorage.setItem(key, value); return; }
  try { await SecureStore.setItemAsync(key, value); } catch { await AsyncStorage.setItem(key, value); }
}
async function secureDelete(key: string): Promise<void> {
  if (Platform.OS === "web") { await AsyncStorage.removeItem(key); return; }
  try { await SecureStore.deleteItemAsync(key); } catch { await AsyncStorage.removeItem(key); }
}

export async function loadGitHubAuth(): Promise<GitHubAuthState | null> {
  try {
    const token = await secureGet(TOKEN_KEY);
    const userRaw = await secureGet(USER_KEY);
    if (!token || !userRaw) return null;
    return { accessToken: token, user: JSON.parse(userRaw) as GitHubUser };
  } catch {
    return null;
  }
}

export async function saveGitHubAuth(auth: GitHubAuthState): Promise<void> {
  await secureSet(TOKEN_KEY, auth.accessToken);
  await secureSet(USER_KEY, JSON.stringify(auth.user));
}

export async function clearGitHubAuth(): Promise<void> {
  await secureDelete(TOKEN_KEY).catch(() => {});
  await secureDelete(USER_KEY).catch(() => {});
}

export async function fetchGitHubUser(accessToken: string): Promise<GitHubUser> {
  const res = await fetch(GITHUB_USER_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!res.ok) throw new Error(`GitHub user fetch failed: ${res.status}`);
  const data = await res.json();
  return { login: data.login, name: data.name, avatarUrl: data.avatar_url };
}

export async function startGitHubDeviceFlow(): Promise<DeviceFlowStart> {
  if (!GITHUB_CLIENT_ID) {
    throw new Error("GitHub sign-in is not configured.");
  }
  const res = await fetch(GITHUB_DEVICE_CODE_URL, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: GITHUB_CLIENT_ID,
      scope: "gist read:user",
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    throw new Error(data.error_description || data.error || `GitHub device flow failed: ${res.status}`);
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri || "https://github.com/login/device",
    verificationUriComplete: data.verification_uri_complete,
    expiresIn: data.expires_in ?? 900,
    interval: data.interval ?? 5,
  };
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function pollGitHubDeviceFlow(
  start: DeviceFlowStart,
  opts?: { signal?: { cancelled: boolean }; onPending?: () => void }
): Promise<GitHubAuthState> {
  const deadline = Date.now() + start.expiresIn * 1000;
  let intervalMs = Math.max(5, start.interval) * 1000;

  while (Date.now() < deadline) {
    if (opts?.signal?.cancelled) throw new Error("Sign-in cancelled.");
    await sleep(intervalMs);
    if (opts?.signal?.cancelled) throw new Error("Sign-in cancelled.");

    const res = await fetch(GITHUB_TOKEN_URL, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: GITHUB_CLIENT_ID,
        device_code: start.deviceCode,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    });
    const data = await res.json().catch(() => ({}));

    if (data.access_token) {
      const accessToken = String(data.access_token);
      const user = await fetchGitHubUser(accessToken);
      const auth = { accessToken, user };
      await saveGitHubAuth(auth);
      return auth;
    }

    if (data.error === "authorization_pending") {
      opts?.onPending?.();
      continue;
    }
    if (data.error === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    if (data.error === "expired_token") {
      throw new Error("GitHub sign-in expired. Please try again.");
    }
    if (data.error === "access_denied") {
      throw new Error("GitHub sign-in was cancelled.");
    }
    if (data.error) {
      throw new Error(data.error_description || data.error || "GitHub sign-in failed.");
    }
  }

  throw new Error("GitHub sign-in timed out. Please try again.");
}

export async function signInWithGitHubDeviceFlow(
  opts?: { signal?: { cancelled: boolean }; onCode?: (start: DeviceFlowStart) => void }
): Promise<GitHubAuthState> {
  const start = await startGitHubDeviceFlow();
  opts?.onCode?.(start);

  const url = start.verificationUriComplete || start.verificationUri;
  try {
    await WebBrowser.openBrowserAsync(url);
  } catch {
    // If browser open fails, the user can still use the code shown in UI.
  }

  return pollGitHubDeviceFlow(start, opts);
}
