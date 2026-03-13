import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@mariozechner/pi-ai";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

const PROVIDER_NAME = "kimi-coder";
const KIMI_CODE_CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
const OAUTH_HOST = "https://auth.kimi.com";
const BASE_URL = "https://api.kimi.com/coding/v1";
const USER_AGENT = "KimiCLI/1.5";
const TOKEN_REFRESH_BUFFER_SECONDS = 300;
const MIN_VALIDITY_SECONDS = 60;

const KIMI_CLI_CREDENTIALS_PATH = path.join(os.homedir(), ".kimi", "credentials", "kimi-code.json");
const PI_AUTH_PATH = path.join(os.homedir(), ".pi", "agent", "auth.json");

type KimiToken = {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  scope?: string;
  token_type?: string;
};

type DeviceAuthorization = {
  user_code: string;
  device_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in?: number | null;
  interval?: number;
};

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function hasEnoughLifetime(expiresAtSeconds: number, minimumSeconds: number): boolean {
  return expiresAtSeconds > nowSeconds() + minimumSeconds;
}

function loadJsonFile<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf-8")) as T;
  } catch {
    return null;
  }
}

function writeJsonFile(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf-8",
    mode: 0o600,
  });
}

function loadKimiCliToken(): KimiToken | null {
  const token = loadJsonFile<KimiToken>(KIMI_CLI_CREDENTIALS_PATH);
  if (!token?.access_token || !token?.refresh_token || !token?.expires_at) return null;
  return token;
}

function saveKimiCliToken(token: KimiToken): void {
  writeJsonFile(KIMI_CLI_CREDENTIALS_PATH, token);
}

function syncPiAuthFromKimiCli(): boolean {
  const token = loadKimiCliToken();
  if (!token || !hasEnoughLifetime(token.expires_at, MIN_VALIDITY_SECONDS)) return false;

  try {
    const authData = loadJsonFile<Record<string, unknown>>(PI_AUTH_PATH) ?? {};
    authData[PROVIDER_NAME] = {
      type: "oauth",
      access: token.access_token,
      refresh: token.refresh_token,
      expires: token.expires_at * 1000,
    };
    writeJsonFile(PI_AUTH_PATH, authData);
    return true;
  } catch {
    return false;
  }
}

async function requestDeviceAuthorization(): Promise<DeviceAuthorization> {
  const response = await fetch(`${OAUTH_HOST}/api/oauth/device_authorization`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: KIMI_CODE_CLIENT_ID }),
  });

  if (!response.ok) {
    throw new Error(`Device authorization failed (${response.status}): ${await response.text()}`);
  }

  return (await response.json()) as DeviceAuthorization;
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Login cancelled"));
      return;
    }

    const timeout = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timeout);
        reject(new Error("Login cancelled"));
      },
      { once: true },
    );
  });
}

async function pollForToken(auth: DeviceAuthorization, signal?: AbortSignal): Promise<KimiToken> {
  const intervalSeconds = Math.max(Number(auth.interval ?? 5), 1);
  const maxAttempts = auth.expires_in ? Math.ceil(Number(auth.expires_in) / intervalSeconds) : 120;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    await sleep(intervalSeconds * 1000, signal);

    const response = await fetch(`${OAUTH_HOST}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: KIMI_CODE_CLIENT_ID,
        device_code: auth.device_code,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      }),
    });

    const data = (await response.json()) as Record<string, unknown>;

    if (response.ok && typeof data.access_token === "string") {
      const expiresIn = Number(data.expires_in ?? 3600);
      return {
        access_token: String(data.access_token),
        refresh_token: String(data.refresh_token ?? ""),
        expires_at: nowSeconds() + expiresIn,
        scope: typeof data.scope === "string" ? data.scope : "kimi-code",
        token_type: typeof data.token_type === "string" ? data.token_type : "Bearer",
      };
    }

    const error = typeof data.error === "string" ? data.error : "";
    if (error === "expired_token") {
      throw new Error("Device code expired. Please try again.");
    }
    if (error === "access_denied") {
      throw new Error("Authorization denied.");
    }
  }

  throw new Error("Login timed out. Please try again.");
}

async function refreshAccessToken(refreshToken: string): Promise<KimiToken> {
  const response = await fetch(`${OAUTH_HOST}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: KIMI_CODE_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
  });

  const data = (await response.json()) as Record<string, unknown>;
  if (!response.ok) {
    const message =
      typeof data.error_description === "string"
        ? data.error_description
        : `Token refresh failed (${response.status})`;
    throw new Error(message);
  }

  const expiresIn = Number(data.expires_in ?? 3600);
  return {
    access_token: String(data.access_token),
    refresh_token: typeof data.refresh_token === "string" ? data.refresh_token : refreshToken,
    expires_at: nowSeconds() + expiresIn,
    scope: typeof data.scope === "string" ? data.scope : "kimi-code",
    token_type: typeof data.token_type === "string" ? data.token_type : "Bearer",
  };
}

async function loginKimiCoder(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
  const existing = loadKimiCliToken();
  if (existing && hasEnoughLifetime(existing.expires_at, MIN_VALIDITY_SECONDS)) {
    syncPiAuthFromKimiCli();
    process.env.KIMI_CODER_API_KEY = existing.access_token;
    return {
      access: existing.access_token,
      refresh: existing.refresh_token,
      expires: existing.expires_at * 1000,
    };
  }

  const auth = await requestDeviceAuthorization();
  callbacks.onAuth({
    url: auth.verification_uri_complete || auth.verification_uri,
    instructions: `Device code: ${auth.user_code}`,
  });

  const token = await pollForToken(auth, callbacks.signal);
  saveKimiCliToken(token);
  syncPiAuthFromKimiCli();
  process.env.KIMI_CODER_API_KEY = token.access_token;

  return {
    access: token.access_token,
    refresh: token.refresh_token,
    expires: token.expires_at * 1000,
  };
}

async function refreshKimiCoderToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
  const diskToken = loadKimiCliToken();
  if (diskToken && diskToken.access_token !== credentials.access && hasEnoughLifetime(diskToken.expires_at, TOKEN_REFRESH_BUFFER_SECONDS)) {
    syncPiAuthFromKimiCli();
    process.env.KIMI_CODER_API_KEY = diskToken.access_token;
    return {
      access: diskToken.access_token,
      refresh: diskToken.refresh_token,
      expires: diskToken.expires_at * 1000,
    };
  }

  const token = await refreshAccessToken(credentials.refresh);
  saveKimiCliToken(token);
  syncPiAuthFromKimiCli();
  process.env.KIMI_CODER_API_KEY = token.access_token;

  return {
    access: token.access_token,
    refresh: token.refresh_token,
    expires: token.expires_at * 1000,
  };
}

function getApiKey(credentials: OAuthCredentials): string {
  return credentials.access;
}

export default function (pi: ExtensionAPI) {
  let importedCliCredentials = false;
  const cliToken = loadKimiCliToken();
  if (!process.env.KIMI_CODER_API_KEY && cliToken && hasEnoughLifetime(cliToken.expires_at, MIN_VALIDITY_SECONDS)) {
    process.env.KIMI_CODER_API_KEY = cliToken.access_token;
    importedCliCredentials = true;
  }
  syncPiAuthFromKimiCli();

  pi.registerProvider(PROVIDER_NAME, {
    baseUrl: BASE_URL,
    apiKey: "KIMI_CODER_API_KEY",
    api: "openai-completions",
    headers: {
      "User-Agent": USER_AGENT,
    },
    models: [
      {
        id: "kimi-for-coding",
        name: "Kimi for Coding (K2.5)",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 262144,
        maxTokens: 32768,
        compat: {
          thinkingFormat: "zai",
          maxTokensField: "max_tokens",
          supportsDeveloperRole: false,
          supportsStore: false,
        },
      },
      {
        id: "kimi-k2.5",
        name: "Kimi K2.5",
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 262144,
        maxTokens: 32768,
        compat: {
          thinkingFormat: "zai",
          maxTokensField: "max_tokens",
          supportsDeveloperRole: false,
          supportsStore: false,
        },
      },
    ],
    oauth: {
      name: "Kimi Coder (Kimi Coding Plan)",
      login: loginKimiCoder,
      refreshToken: refreshKimiCoderToken,
      getApiKey,
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    if (importedCliCredentials && ctx.hasUI) {
      ctx.ui.notify("Kimi Coder: using imported kimi-cli credentials", "info");
    }

    const token = loadKimiCliToken();
    if (!token?.refresh_token) return;
    if (hasEnoughLifetime(token.expires_at, TOKEN_REFRESH_BUFFER_SECONDS)) return;

    try {
      const refreshed = await refreshAccessToken(token.refresh_token);
      saveKimiCliToken(refreshed);
      syncPiAuthFromKimiCli();
      process.env.KIMI_CODER_API_KEY = refreshed.access_token;
      if (ctx.hasUI) {
        ctx.ui.notify("Kimi Coder: token refreshed", "info");
      }
    } catch {
      if (ctx.hasUI) {
        ctx.ui.notify("Kimi Coder: token refresh failed, run /login kimi-coder", "warning");
      }
    }
  });

  let refreshInterval: ReturnType<typeof setInterval> | null = null;

  pi.on("agent_start", async () => {
    if (refreshInterval) return;
    refreshInterval = setInterval(async () => {
      const token = loadKimiCliToken();
      if (!token?.refresh_token) return;
      if (hasEnoughLifetime(token.expires_at, TOKEN_REFRESH_BUFFER_SECONDS)) return;
      try {
        const refreshed = await refreshAccessToken(token.refresh_token);
        saveKimiCliToken(refreshed);
        syncPiAuthFromKimiCli();
        process.env.KIMI_CODER_API_KEY = refreshed.access_token;
      } catch {
        // retry later
      }
    }, 10 * 60 * 1000);
  });

  pi.on("session_shutdown", async () => {
    if (refreshInterval) {
      clearInterval(refreshInterval);
      refreshInterval = null;
    }
  });
}
