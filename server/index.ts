import cors from "cors";
import express from "express";
import type { Request } from "express";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createAiLogAnalysis, isBenignLogLine, isIssueLine } from "./aiLogAnalyzer.js";
import { DeviceHistory, hour, serial } from "./deviceHistory.js";
import { createAnalysis } from "./analyzer.js";
import { extractCentralProductFromText, extractCentralVersionFromText, readCcuSnapshot } from "./ccuClient.js";
import { decodeBase64Lines, parseCollectorAddons } from "./collectorPayload.js";
import { createConfigurationBackup, restoreConfigurationBackup } from "./configurationBackup.js";
import { ensureLocalDatabaseEncryption, readLocalDatabase, updateLocalDatabase } from "./localDatabase.js";
import type { SetupDefaults } from "./localDatabase.js";
import { resolveNetworkHostnames } from "./networkIdentity.js";
import { sendNotificationSummaries, sendTestNotification } from "./notifications.js";
import { selectNewNotificationChecks } from "./notificationMonitor.js";
import type { NotificationMonitorState } from "./notificationMonitor.js";
import { checkKnownAddonUpdates, checkOfficialCcu3Release, checkOpenCcuRelease, checkRepositoryRelease, isOfficialCcu3Product, isOpenCcuFamilyProduct } from "./releases.js";
import { buildRoutingTopology, parseRadioGateways } from "./routingTopology.js";
import { normalizeDutyCycle, parseAskSinTelegram, parseRssiNoise } from "./snifferProtocol.js";
import packageInfo from "../package.json" with { type: "json" };
import type { AnalysisCheck, AnalysisHistoryEntry, CcuMasterdataPayload, CcuSnapshot, CollectorHistoryPoint, CollectorPayload, NotificationSettings, SnifferHistoryPoint, SnifferSnapshot } from "./types.js";

const app = express();
const appVersion = packageInfo.version;
const legacyCollectorToken = "homematic-analyzer-demo-token";
const port = Number(process.env.PORT ?? 3001);
const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const frontendDist = join(root, "dist");
const dataDir = join(root, ".data");
const deviceHistory = new DeviceHistory(join(dataDir, "device-history"));
const localDatabaseFile = join(dataDir, "homematic-analyzer-db.json");
const ccuMasterdataFile = join(dataDir, "ccu-masterdata.json");
const notificationSettingsFile = join(dataDir, "notification-settings.json");
const updateLogFile = join(dataDir, "update.log");
const snifferEventsFile = join(dataDir, "sniffer-events.json");
const snifferLogFile = join(dataDir, "sniffer-lines.log");

let latestCollector: CollectorPayload | undefined;
let latestCcuMasterdata: CcuMasterdataPayload | undefined;
let latestSnifferSnapshot: SnifferSnapshot | undefined;
let latestCcuSnapshot: Awaited<ReturnType<typeof readCcuSnapshot>>;
let snifferLineHistory: Array<{ raw: string; receivedAt: string }> = [];
let activeSnifferPort = "";
let snifferReader: ReturnType<typeof spawn> | undefined;
let snifferReaderBuffer = "";
let snifferReaderStartedAt: string | undefined;
let snifferReaderLastLineAt: string | undefined;
let snifferReaderLastError: string | undefined;
let snifferReaderLastExitCode: number | null | undefined;
let persistedNotificationSettings: NotificationSettings | undefined;
let notificationMonitorState: NotificationMonitorState = {};
let notificationMonitorRunning = false;
let lastHistoryAttempt = 0;
let collectorHistory: CollectorHistoryPoint[] = [];
let analysisHistory: AnalysisHistoryEntry[] = [];
let snifferHistory: SnifferHistoryPoint[] = [];
let lastPersistedSnifferHistoryAt = 0;
let snifferRestartAttempts = 0;
let snifferRestartWindowStart = 0;
let installationCollectorTokenPromise: Promise<string> | undefined;
let updateRun: {
  running: boolean;
  startedAt?: string;
  finishedAt?: string;
  exitCode?: number | null;
  error?: string;
} = { running: false };

function isPersistableCcuSnapshot(snapshot: CcuSnapshot | undefined): snapshot is CcuSnapshot {
  return Boolean(snapshot?.reachable && snapshot.counters.devices > 0 && snapshot.devices.length > 0);
}

function normalizeAnalyzerUrl(value: string | undefined) {
  const trimmed = value?.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function localNetworkAnalyzerUrl() {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) {
        return `http://${address.address}:${port}`;
      }
    }
  }
  return `http://127.0.0.1:${port}`;
}

function configuredAnalyzerUrl() {
  return normalizeAnalyzerUrl(process.env.ANALYZER_PUBLIC_URL) ?? localNetworkAnalyzerUrl();
}

function analyzerUrlFromRequest(request: Request) {
  const configured = normalizeAnalyzerUrl(process.env.ANALYZER_PUBLIC_URL);
  if (configured) return configured;

  const forwardedHost = typeof request.headers["x-forwarded-host"] === "string"
    ? request.headers["x-forwarded-host"].split(",")[0]?.trim()
    : undefined;
  const forwardedProto = typeof request.headers["x-forwarded-proto"] === "string"
    ? request.headers["x-forwarded-proto"].split(",")[0]?.trim()
    : undefined;
  const host = forwardedHost || request.get("host");
  if (!host) return configuredAnalyzerUrl();

  return `${forwardedProto || request.protocol || "http"}://${host}`.replace(/\/+$/, "");
}

function analyzerUrlFromDownloadRequest(request: Request) {
  const queryUrl = typeof request.query.url === "string" ? request.query.url.trim() : "";
  const looksLikeRelativeUrl = queryUrl.startsWith("/") || queryUrl.startsWith(".") || queryUrl.toLowerCase() === "api";

  if (queryUrl && !looksLikeRelativeUrl) {
    const normalized = normalizeAnalyzerUrl(queryUrl);
    if (normalized) {
      try {
        const parsed = new URL(normalized);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          return parsed.toString().replace(/\/+$/, "");
        }
      } catch {
      }
    }
  }

  return analyzerUrlFromRequest(request);
}

function shellSingleQuote(value: string) {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

function safeAddonValue(value: string) {
  return value.replace(/[\r\n]/g, " ").trim();
}

async function runArchiveCommand(args: string[]) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("tar", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";

    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    child.on("error", reject);
    child.on("close", (exitCode) => {
      if (exitCode === 0) {
        resolve();
        return;
      }
      reject(new Error(stderr.trim() || `tar beendet mit Code ${exitCode}`));
    });
  });
}

async function createHomematicAddonPackage(analyzerUrl: string, token: string) {
  const tempRoot = await mkdtemp(join(tmpdir(), "homematic-analyzer-addon-"));
  const packageRoot = join(tempRoot, "package");
  const addonName = "homematic-analyzer-bridge";
  const addonDir = join(packageRoot, addonName);
  const binDir = join(addonDir, "bin");
  const rcDir = join(addonDir, "rc.d");
  const wwwDir = join(addonDir, "www", addonName);
  const archivePath = join(tempRoot, `${addonName}-${appVersion}.tar.gz`);
  const cleanAnalyzerUrl = safeAddonValue(analyzerUrl);
  const cleanToken = safeAddonValue(token);
  const collectorParams = new URLSearchParams({
    url: cleanAnalyzerUrl,
    token: cleanToken,
    mode: "once",
    interval: "minute"
  });
  const collectorScriptUrl = `${cleanAnalyzerUrl}/api/collector/script?${collectorParams.toString()}`;

  try {
    await mkdir(packageRoot, { recursive: true });
    await mkdir(binDir, { recursive: true });
    await mkdir(rcDir, { recursive: true });
    await mkdir(wwwDir, { recursive: true });

    const addonConfig = [
      `ADDON_ID=${addonName}`,
      `ADDON_NAME=${shellSingleQuote("Homematic Analyzer Bridge")}`,
      `ADDON_VERSION=${appVersion}`,
      `ADDON_DESCRIPTION=${shellSingleQuote("Sendet CCU-Systemdaten an den Homematic Analyzer")}`,
      `ADDON_AUTHOR=${shellSingleQuote("Homematic Analyzer")}`,
      `ADDON_URL=${shellSingleQuote(`/addons/${addonName}/index.cgi`)}`,
      `CONFIG_URL=${shellSingleQuote(`/addons/${addonName}/index.cgi`)}`,
      ""
    ].join("\n");
    await writeFile(join(addonDir, "addon.cfg"), addonConfig);
    await writeFile(join(packageRoot, "addon.cfg"), addonConfig);

    const runnerPath = join(binDir, "homematic-analyzer-bridge.sh");
    await writeFile(runnerPath, `#!/bin/sh
ANALYZER_URL=${shellSingleQuote(cleanAnalyzerUrl)}
COLLECTOR_URL=${shellSingleQuote(collectorScriptUrl)}
LOG_FILE="/tmp/homematic-analyzer-addon.log"

echo "Homematic Analyzer Add-on: Snapshot wird übertragen an $ANALYZER_URL" > "$LOG_FILE"
if curl -fsSL "$COLLECTOR_URL" | sh >> "$LOG_FILE" 2>&1; then
  echo "Homematic Analyzer Add-on: Übertragung erfolgreich" >> "$LOG_FILE"
  exit 0
fi

echo "Homematic Analyzer Add-on: Übertragung fehlgeschlagen" >> "$LOG_FILE"
exit 1
`);
    await chmod(runnerPath, 0o755);

    const rcPath = join(rcDir, addonName);
    await writeFile(rcPath, `#!/bin/sh
ADDON_NAME="Homematic Analyzer Bridge"
ADDON_ID="${addonName}"
VERSION="${appVersion}"
CONFIG_DIR="/usr/local/etc/config/addons"
WWW_DIR="$CONFIG_DIR/www/$ADDON_ID"
CONFIG_URL="/addons/$ADDON_ID/index.cgi"
RUNNER="$CONFIG_DIR/$ADDON_ID/bin/homematic-analyzer-bridge.sh"
CRON_FILE="/usr/local/crontabs/root"
CRON_MARKER="# Homematic Analyzer Add-on Bridge"
CRON_LINE="* * * * * $RUNNER >/tmp/homematic-analyzer-addon.log 2>&1 $CRON_MARKER"

ensure_web_link() {
  if [ ! -e "/www/config/$ADDON_ID" ]; then
    mount -o remount,rw / >/dev/null 2>&1 || true
    ln -s "$WWW_DIR" "/www/config/$ADDON_ID" >/dev/null 2>&1 || true
    mount -o remount,ro / >/dev/null 2>&1 || true
  fi
}

ensure_cron_file() {
  mkdir -p "$(dirname "$CRON_FILE")"
  touch "$CRON_FILE"
}

restart_cron() {
  /etc/init.d/S48crond restart >/dev/null 2>&1 || /etc/init.d/crond restart >/dev/null 2>&1 || true
}

remove_cron() {
  ensure_cron_file
  grep -v "$CRON_MARKER" "$CRON_FILE" > "$CRON_FILE.tmp" || true
  mv "$CRON_FILE.tmp" "$CRON_FILE"
}

start_bridge() {
  ensure_web_link
  ensure_cron_file
  remove_cron
  echo "$CRON_LINE" >> "$CRON_FILE"
  restart_cron
  sh "$RUNNER" >/tmp/homematic-analyzer-addon.log 2>&1 || true
}

show_info() {
  echo "Info: <b>Homematic Analyzer Bridge</b><br>"
  echo "Info: Sendet CCU-Systemwerte, Backups und Logs an den Homematic Analyzer."
  echo "Version: $VERSION"
  echo "Name: Homematic Analyzer Bridge"
  echo "Operations: uninstall"
  echo "Config-Url: $CONFIG_URL"
}

uninstall_bridge() {
  remove_cron
  restart_cron
  if [ -e "/www/config/$ADDON_ID" ]; then
    mount -o remount,rw / >/dev/null 2>&1 || true
    rm -f "/www/config/$ADDON_ID"
    mount -o remount,ro / >/dev/null 2>&1 || true
  fi
  rm -rf "$CONFIG_DIR/$ADDON_ID" "$WWW_DIR"
  rm -f "$CONFIG_DIR/$ADDON_ID.cfg"
}

case "$1" in
  ""|start|install)
    start_bridge
    ;;
  info)
    show_info
    ;;
  stop)
    remove_cron
    restart_cron
    ;;
  uninstall)
    uninstall_bridge
    ;;
  restart)
    start_bridge
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|install|info|uninstall}"
    exit 1
    ;;
esac
`);
    await chmod(rcPath, 0o755);

    const indexPath = join(wwwDir, "index.cgi");
    await writeFile(indexPath, `#!/bin/sh
echo "Content-Type: text/html"
echo ""
cat <<'HTML'
<!doctype html>
<html lang="de">
<head>
  <meta charset="utf-8">
  <title>Homematic Analyzer Bridge</title>
  <style>body{font-family:sans-serif;margin:2rem;line-height:1.45}code{background:#eef2f7;padding:.15rem .35rem;border-radius:.35rem}</style>
</head>
<body>
  <h1>Homematic Analyzer Bridge</h1>
  <p>Das Add-on sendet Systemwerte, Backups, Logs und vorbereitete Gerätedaten an den Homematic Analyzer.</p>
  <p>Statuslog: <code>/tmp/homematic-analyzer-addon.log</code></p>
  <p>Zum rückstandslosen Entfernen das Add-on über <strong>Systemsteuerung → Zusatzsoftware</strong> deinstallieren.</p>
</body>
</html>
HTML
`);
    await chmod(indexPath, 0o755);

    const updateScriptPath = join(packageRoot, "update_script");
    await writeFile(updateScriptPath, `#!/bin/sh
ADDON_NAME="homematic-analyzer-bridge"
PACKAGE_DIR="$(cd "$(dirname "$0")" && pwd)"
SOURCE_DIR="$PACKAGE_DIR/$ADDON_NAME"
RUNTIME_DIR="/usr/local/etc/config/addons/$ADDON_NAME"
CONFIG_DIR="/usr/local/etc/config/addons"
WWW_DIR="$CONFIG_DIR/www/$ADDON_NAME"
RCD_DIR="/usr/local/etc/config/rc.d"
CFG_FILE="$CONFIG_DIR/$ADDON_NAME.cfg"
RC_FILE="$RCD_DIR/$ADDON_NAME"

echo "Homematic Analyzer Bridge: Installation startet"

if [ ! -d "$SOURCE_DIR" ]; then
  echo "Homematic Analyzer Bridge: Paketinhalt fehlt: $SOURCE_DIR"
  exit 1
fi

mkdir -p "$RUNTIME_DIR" "$CONFIG_DIR" "$WWW_DIR" "$RCD_DIR"
rm -rf "$RUNTIME_DIR/bin" "$WWW_DIR"
cp -R "$SOURCE_DIR/bin" "$RUNTIME_DIR/"
cp -R "$SOURCE_DIR/www/$ADDON_NAME" "$WWW_DIR"
cp "$SOURCE_DIR/rc.d/$ADDON_NAME" "$RC_FILE"
cp "$SOURCE_DIR/addon.cfg" "$CFG_FILE"
chmod 755 "$RUNTIME_DIR/bin/homematic-analyzer-bridge.sh" "$RC_FILE" "$WWW_DIR/index.cgi"

"$RC_FILE" install || true

echo "Homematic Analyzer Bridge: Installation abgeschlossen"
exit 0
`);
    await chmod(updateScriptPath, 0o755);
    await writeFile(join(packageRoot, "VERSION"), `${appVersion}\n`);

    await runArchiveCommand(["-czf", archivePath, "-C", packageRoot, "update_script", "VERSION", "addon.cfg", addonName]);
    return await readFile(archivePath);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

function isStoredCcuSnapshot(value: unknown): value is CcuSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as Partial<CcuSnapshot>;
  return Boolean(
    snapshot.reachable
    && typeof snapshot.collectedAt === "string"
    && Array.isArray(snapshot.devices)
    && snapshot.devices.length > 0
    && snapshot.counters
    && typeof snapshot.counters.devices === "number"
  );
}

async function getRuntimeAppVersion() {
  try {
    const rawPackageJson = await readFile(join(root, "package.json"), "utf8");
    const runtimePackageInfo = JSON.parse(rawPackageJson) as { version?: string };
    return runtimePackageInfo.version?.trim() || appVersion;
  } catch {
    return appVersion;
  }
}

function preventHttpCaching(response: express.Response) {
  response.set({
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    Pragma: "no-cache",
    Expires: "0"
  });
}

const defaultNotificationSettings: NotificationSettings = {
  telegram: { enabled: false },
  email: { enabled: false, port: 587, secure: false },
  ntfy: { enabled: false, priority: 3 },
  events: {
    critical: true,
    warning: false,
    serviceOverheat: true,
    serviceSecurity: true,
    serviceHeating: false,
    serviceActuator: false,
    serviceTypes: [],
    dutyCycle: true,
    battery: true,
    unreachable: true,
    configPending: true,
    externalAccess: true,
    sniffer: true,
    releases: true
  },
  ai: {
    enabled: false,
    provider: "openai",
    openaiModel: "gpt-4o-mini",
    geminiModel: "gemini-1.5-flash"
  }
};

const notificationSettingsSchema = z.object({
  telegram: z.object({
    enabled: z.boolean().optional(),
    botToken: z.string().max(300).optional(),
    chatId: z.string().max(120).optional()
  }).optional(),
  email: z.object({
    enabled: z.boolean().optional(),
    host: z.string().max(200).optional(),
    port: z.preprocess((value) => value === 0 || value === "" ? undefined : value, z.number().int().positive().max(65535).optional()),
    secure: z.boolean().optional(),
    user: z.string().max(200).optional(),
    password: z.string().max(300).optional(),
    from: z.string().max(300).optional(),
    to: z.string().max(300).optional()
  }).optional(),
  ntfy: z.object({
    enabled: z.boolean().optional(),
    serverUrl: z.string().max(300).optional(),
    topic: z.string().max(160).optional(),
    token: z.string().max(300).optional(),
    priority: z.preprocess((value) => value === 0 || value === "" ? undefined : value, z.number().int().min(1).max(5).optional())
  }).optional(),
  events: z.object({
    critical: z.boolean().optional(),
    warning: z.boolean().optional(),
    serviceOverheat: z.boolean().optional(),
    serviceSecurity: z.boolean().optional(),
    serviceHeating: z.boolean().optional(),
    serviceActuator: z.boolean().optional(),
    serviceTypes: z.array(z.string().max(120)).max(30).optional(),
    dutyCycle: z.boolean().optional(),
    battery: z.boolean().optional(),
    unreachable: z.boolean().optional(),
    configPending: z.boolean().optional(),
    externalAccess: z.boolean().optional(),
    sniffer: z.boolean().optional(),
    releases: z.boolean().optional()
  }).optional(),
  ai: z.object({
    enabled: z.boolean().optional(),
    provider: z.enum(["openai", "gemini"]).optional(),
    openaiApiKey: z.string().max(300).optional(),
    openaiModel: z.string().max(120).optional(),
    geminiApiKey: z.string().max(300).optional(),
    geminiModel: z.string().max(120).optional()
  }).optional()
});

const analyzeSchema = z.object({
  ccuHost: z.string().optional(),
  ccuUser: z.string().optional(),
  ccuPassword: z.string().optional(),
  xmlApiToken: z.string().optional(),
  hasCcuPassword: z.boolean().optional(),
  sshHost: z.string().optional(),
  sshUser: z.string().optional(),
  sshPassword: z.string().optional(),
  hasSshPassword: z.boolean().optional(),
  snifferEnabled: z.boolean().optional(),
  snifferPort: z.string().optional(),
  hmipRoutingEnabled: z.boolean().optional(),
  telegramEnabled: z.boolean().optional(),
  externalSystems: z.array(z.string()).optional(),
  notificationSettings: notificationSettingsSchema.optional(),
  notify: z.boolean().optional()
});

const notificationTestSchema = z.object({
  channel: z.enum(["telegram", "email", "ntfy"]),
  settings: notificationSettingsSchema.optional()
});

const collectorSchema = z.object({
  token: z.coerce.string().max(300).optional(),
  host: z.coerce.string().max(220).optional(),
  collectedAt: z.coerce.string().max(120).optional(),
  system: z.record(z.unknown()).optional(),
  logs: z.array(z.coerce.string().max(2000)).max(500).optional(),
  logsBase64: z.array(z.string().max(8000)).max(500).optional(),
  hmipLogs: z.array(z.coerce.string().max(4000)).max(250).optional(),
  hmipLogsBase64: z.array(z.string().max(8000)).max(250).optional(),
  hmipRoutingLogs: z.array(z.coerce.string().max(4000)).max(500).optional(),
  hmipRoutingLogsBase64: z.array(z.string().max(8000)).max(500).optional(),
  hmipRoutingConfig: z.array(z.coerce.string().max(1000)).max(500).optional(),
  hmipRoutingConfigBase64: z.array(z.string().max(4000)).max(500).optional(),
  deviceFirmware: z.array(z.coerce.string().max(1000)).max(500).optional(),
  deviceFirmwareBase64: z.array(z.string().max(4000)).max(500).optional(),
  radioGateways: z.array(z.coerce.string().max(1000)).max(50).optional(),
  radioGatewaysBase64: z.array(z.string().max(4000)).max(50).optional(),
  addons: z.array(z.object({ name: z.string(), version: z.string() })).max(100).optional(),
  addonsBase64: z.array(z.string().max(4000)).max(100).optional(),
  network: z.object({
    connections: z.array(z.coerce.string().max(2000)).max(250).optional(),
    connectionsBase64: z.array(z.string().max(8000)).max(250).optional()
  }).optional(),
  backups: z.record(z.unknown()).optional()
});

const snifferSnapshotSchema = z.object({
  port: z.string().max(300).optional(),
  forceRestart: z.boolean().optional()
});

const aiLogAnalysisSchema = z.object({
  mode: z.enum(["issues", "full"]).default("issues")
});

const setupDefaultsSchema = z.object({
  ccuHost: z.string().max(300).optional(),
  ccuUser: z.string().max(120).optional(),
  ccuPassword: z.string().max(300).optional(),
  xmlApiToken: z.string().max(300).optional(),
  sshUser: z.string().max(120).optional(),
  sshPassword: z.string().max(300).optional(),
  snifferEnabled: z.boolean().optional(),
  snifferPort: z.string().max(300).optional(),
  hmipRoutingEnabled: z.boolean().optional(),
  hmipRoutingLogLevelSet: z.boolean().optional(),
  hmipRoutingRestarted: z.boolean().optional()
});

const configurationBackupSchema = z.object({
  passphrase: z.string().min(8).max(300)
});

const configurationRestoreSchema = z.object({
  passphrase: z.string().min(8).max(300),
  backup: z.object({
    format: z.literal("homematic-analyzer-config"),
    version: z.literal(1),
    createdAt: z.string(),
    salt: z.string(),
    iv: z.string(),
    tag: z.string(),
    data: z.string()
  })
});

const ccuConnectionTestSchema = z.object({
  ccuHost: z.string().min(1).max(300),
  ccuUser: z.string().max(120).optional(),
  ccuPassword: z.string().max(300).optional(),
  xmlApiToken: z.string().max(300).optional(),
  hasCcuPassword: z.boolean().optional()
});

const ccuMasterdataSchema = z.object({
  token: z.string().max(200).optional(),
  source: z.string().max(80).optional(),
  collectedAt: z.string().max(80).optional(),
  receivedAt: z.string().max(80).optional(),
  deviceCount: z.number().int().nonnegative().optional(),
  system: z.record(z.unknown()).optional(),
  backups: z.record(z.unknown()).optional(),
  devices: z.array(z.object({
    name: z.string().max(200).optional(),
    address: z.string().max(80).optional(),
    type: z.string().max(120).optional(),
    firmware: z.string().max(80).optional(),
    rfAddress: z.union([z.string().max(80), z.number()]).optional(),
    radioAddress: z.union([z.string().max(80), z.number()]).optional(),
    serial: z.string().max(80).optional()
  })).max(1000).optional(),
  askSinDevList: z.object({
    created_at: z.number().optional(),
    devices: z.array(z.object({
      name: z.string().max(200).optional(),
      serial: z.string().max(80).optional(),
      address: z.union([z.number(), z.string().max(80)]).optional()
    })).max(1500).optional()
  }).optional()
});

function replacementCount(value: string) {
  return (value.match(/\uFFFD/g) ?? []).length;
}

function decodeJsonBuffer(buffer: Buffer): unknown {
  const utf8Text = buffer.toString("utf8");
  const latin1Text = buffer.toString("latin1");
  const preferredText = replacementCount(latin1Text) < replacementCount(utf8Text) ? latin1Text : utf8Text;
  return JSON.parse(preferredText);
}

function stringFromRecord(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return value === undefined || value === null ? undefined : String(value);
}

function firstNonBlankString(...values: Array<string | undefined>): string | undefined {
  return values.map((value) => value?.trim()).find((value): value is string => Boolean(value));
}

function centralVersionFromSystem(record: Record<string, unknown> | undefined): string | undefined {
  const rawVersion = stringFromRecord(record, "centralVersion");
  return rawVersion ? extractCentralVersionFromText(rawVersion) : undefined;
}

function centralProductFromSystem(record: Record<string, unknown> | undefined): string | undefined {
  const explicitProduct = stringFromRecord(record, "centralProduct");
  if (explicitProduct) return explicitProduct;
  const rawVersion = stringFromRecord(record, "centralVersion");
  return rawVersion ? extractCentralProductFromText(rawVersion) : undefined;
}

function stringArrayFromRecord(record: Record<string, unknown> | undefined, key: string): string[] | undefined {
  const value = record?.[key];
  if (!Array.isArray(value)) return undefined;
  return value.map((entry) => String(entry)).filter(Boolean);
}

function recordArrayFromRecord(record: Record<string, unknown> | undefined, key: string): Array<Record<string, unknown>> | undefined {
  const value = record?.[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry));
}

function collectorRemoteAddresses(collector?: CollectorPayload) {
  return collector?.network?.connections
    ?.flatMap((line) => {
      const endpoints = [...line.matchAll(/((?:\d{1,3}\.){3}\d{1,3}):(\d{1,5})/g)];
      const remoteAddress = endpoints[1]?.[1];
      return remoteAddress ? [remoteAddress] : [];
    }) ?? [];
}

function isRealCcuBackupPath(value: string | undefined) {
  if (!value) return false;
  const filename = value.split(/[\\/]/).pop()?.toLowerCase() ?? value.toLowerCase();
  return filename !== "backupusbstorage.tar.gz";
}

function backupItemsFromRecord(record: Record<string, unknown> | undefined) {
  return (recordArrayFromRecord(record, "items") ?? []).map((item) => ({
    name: stringFromRecord(item, "name") ?? "",
    path: stringFromRecord(item, "path") ?? "",
    size: stringFromRecord(item, "size") ?? "",
    modifiedAt: stringFromRecord(item, "modifiedAt") ?? ""
  })).filter((item) => isRealCcuBackupPath(item.path || item.name));
}

function numberFromText(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value.replace(",", "."));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function hexAddress(value: number | string | undefined): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number") return value.toString(16).toUpperCase().padStart(6, "0");
  const trimmed = value.trim();
  const hex = trimmed.match(/^(?:0x)?([0-9a-f]{6})$/i)?.[1];
  if (hex) return hex.toUpperCase();
  const numeric = Number(trimmed);
  return Number.isFinite(numeric) ? numeric.toString(16).toUpperCase().padStart(6, "0") : undefined;
}

function buildSnifferDeviceNameMap() {
  const map = new Map<string, { name: string; serial?: string; type?: string }>();
  for (const device of latestCcuMasterdata?.askSinDevList?.devices ?? []) {
    const key = hexAddress(device.address);
    if (!key) continue;
    map.set(key, {
      name: device.name || device.serial || key,
      serial: device.serial
    });
  }

  for (const device of latestCcuMasterdata?.devices ?? []) {
    const name = device.name || device.address || "Unbenanntes Gerät";
    const serial = device.serial ?? device.address;
    const type = device.type;
    const keys = [
      device.address,
      device.serial,
      hexAddress(device.address),
      hexAddress((device as { rfAddress?: string | number }).rfAddress),
      hexAddress((device as { radioAddress?: string | number }).radioAddress)
    ].filter((key): key is string => Boolean(key));

    for (const key of keys) {
      map.set(key.toUpperCase(), { name, serial, type });
    }
  }
  return map;
}

function isGatewaySnifferDevice(device: { name?: string; type?: string; serial?: string; address?: string }) {
  const haystack = [device.name, device.type, device.serial, device.address].filter(Boolean).join(" ").toLowerCase();
  return /\b(ccu-rf|hmrf|gateway|lan-gateway|lancfg|hap|drap|access point|access-point|hmip-hap|hmip-drap|hm-lgw)\b/i.test(haystack);
}

async function ensureSerialSnifferReader(port?: string, forceRestart = false): Promise<void> {
  const trimmedPort = port?.trim();
  if (!trimmedPort || !trimmedPort.startsWith("/dev/")) return;

  try {
    const stats = await lstat(trimmedPort);
    if (!stats.isCharacterDevice() && !stats.isSymbolicLink()) return;
  } catch {
    return;
  }

  try {
    await access(trimmedPort, fsConstants.R_OK);
  } catch (error) {
    snifferReaderLastError = error instanceof Error ? error.message : "Keine Leserechte auf den seriellen Port";
    snifferReaderLastExitCode = 13;
    return;
  }

  if (!forceRestart && snifferReader && activeSnifferPort === trimmedPort && snifferReader.exitCode === null) {
    return;
  }

  if (snifferReader && snifferReader.exitCode === null) {
    snifferReader.kill("SIGTERM");
  }

  if (activeSnifferPort !== trimmedPort) {
    activeSnifferPort = trimmedPort;
    snifferLineHistory = [];
    latestSnifferSnapshot = undefined;
  }
  snifferReaderBuffer = "";
  snifferReaderLastError = undefined;
  snifferReaderLastExitCode = undefined;

  const reader = spawn("bash", ["-lc", [
    "stty -F \"$SNIFFER_PORT\" 57600 cs8 -cstopb -parenb -ixon -ixoff raw -echo 2>/dev/null || true",
    "exec cat \"$SNIFFER_PORT\""
  ].join("; ")], {
    env: { ...process.env, SNIFFER_PORT: trimmedPort },
    stdio: ["ignore", "pipe", "pipe"]
  });
  snifferReader = reader;
  snifferReaderStartedAt = new Date().toISOString();

  reader.stdout.on("data", (chunk: Buffer) => {
    snifferReaderBuffer += chunk.toString("utf8");
    const parts = snifferReaderBuffer.split(/\r?\n/);
    snifferReaderBuffer = parts.pop() ?? "";
    const receivedAt = new Date().toISOString();
    const newLines = parts
      .map((line) => line.trim())
      .filter(Boolean)
      .map((raw) => ({ raw, receivedAt }));
    if (newLines.length > 0) {
      snifferReaderLastLineAt = receivedAt;
      const historyCutoff = Date.now() - 65 * 60 * 1000;
      snifferLineHistory = [...snifferLineHistory, ...newLines]
        .filter((line) => Date.parse(line.receivedAt) >= historyCutoff)
        .slice(-20000);
    }
  });
  reader.stderr.on("data", (chunk: Buffer) => {
    const message = chunk.toString("utf8").trim();
    if (message) snifferReaderLastError = message.slice(-500);
  });
  reader.on("error", (error) => {
    snifferReaderLastError = error.message;
    console.warn("[Homematic Analyzer][Sniffer] Serieller Leser konnte nicht gestartet werden", {
      port: trimmedPort,
      message: error.message
    });
  });
  reader.on("close", (exitCode) => {
    snifferReaderLastExitCode = exitCode;
    if (snifferReader === reader) {
      snifferReader = undefined;
    }
    console.info("[Homematic Analyzer][Sniffer] Serieller Leser beendet", {
      port: trimmedPort,
      exitCode
    });

    // Auto-Restart bei unerwartetem Absturz (max. 3 Versuche pro Stunde)
    const unexpectedExit = exitCode !== 0 && exitCode !== null;
    if (unexpectedExit && activeSnifferPort === trimmedPort) {
      const now = Date.now();
      if (now - snifferRestartWindowStart > 60 * 60 * 1000) {
        snifferRestartAttempts = 0;
        snifferRestartWindowStart = now;
      }
      if (snifferRestartAttempts < 3) {
        snifferRestartAttempts += 1;
        console.info("[Homematic Analyzer][Sniffer] Auto-Restart geplant", {
          port: trimmedPort,
          attempt: snifferRestartAttempts,
          delayMs: 10000
        });
        setTimeout(() => {
          void ensureSerialSnifferReader(trimmedPort, true);
        }, 10000);
      } else {
        console.warn("[Homematic Analyzer][Sniffer] Maximale Auto-Restart-Versuche erreicht (3/h). Kein weiterer Neustart.", {
          port: trimmedPort
        });
      }
    }
  });

  console.info("[Homematic Analyzer][Sniffer] Serieller Leser gestartet", {
    port: trimmedPort
  });
}

async function readSnifferSnapshot(port?: string, forceRestart = false): Promise<SnifferSnapshot> {
  const checkedAt = new Date().toISOString();
  let lines: Array<{ raw: string; receivedAt: string }> = [];
  let source = "Noch keine Snifferdaten empfangen.";
  let portReadable: boolean | undefined;
  let portType: string | undefined;
  let portExists = false;

  const trimmedPort = port?.trim();
  if (trimmedPort) {
    try {
      const stats = await lstat(trimmedPort);
      portExists = true;
      portType = stats.isSymbolicLink()
        ? "Symlink"
        : stats.isCharacterDevice()
          ? "serielles Gerät"
          : stats.isFile()
            ? "Datei"
            : "kein serielles Gerät";
      try {
        await access(trimmedPort, fsConstants.R_OK);
        portReadable = true;
      } catch (error) {
        portReadable = false;
        snifferReaderLastError = error instanceof Error ? error.message : "Keine Leserechte auf den seriellen Port";
        snifferReaderLastExitCode = 13;
      }
    } catch (error) {
      portReadable = false;
      portType = error instanceof Error ? error.message : "nicht lesbar";
    }
  }

  if (!trimmedPort || portReadable !== false) {
    await ensureSerialSnifferReader(port, forceRestart);
  }
  const firstTimestampOfHour = Date.parse(checkedAt) - 60 * 60 * 1000;
  lines = snifferLineHistory.filter((line) => Date.parse(line.receivedAt) >= firstTimestampOfHour);
  if (lines.length > 0) {
    source = port?.trim() ? `Serieller Port ${port.trim()}` : "Serieller Port";
  }

  try {
    if (lines.length === 0) {
      const parsed = JSON.parse(await readFile(snifferEventsFile, "utf8"));
      const parsedRecord = parsed && typeof parsed === "object" ? parsed as { events?: unknown[] } : {};
      const entries: unknown[] = Array.isArray(parsed) ? parsed : Array.isArray(parsedRecord.events) ? parsedRecord.events : [];
      lines = entries.map((entry) => ({
        raw: typeof entry === "string" ? entry : JSON.stringify(entry),
        receivedAt: checkedAt
      })).slice(-300);
      if (lines.length > 0) source = snifferEventsFile;
    }
  } catch {
  }

  if (lines.length === 0) {
    try {
      lines = (await readFile(snifferLogFile, "utf8"))
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-300)
        .map((raw) => ({ raw, receivedAt: checkedAt }));
      if (lines.length > 0) source = snifferLogFile;
    } catch {
    }
  }

  const deviceMap = buildSnifferDeviceNameMap();
  const parsedTelegrams = lines
    .map((line) => parseAskSinTelegram(line.raw, deviceMap, line.receivedAt))
    .filter((event): event is NonNullable<typeof event> => Boolean(event));
  const parsedRssiNoises = lines
    .map((line) => parseRssiNoise(line.raw, line.receivedAt))
    .filter((event): event is NonNullable<typeof event> => Boolean(event));
  const invalidSnifferLines = lines
    .filter((line) => !parseAskSinTelegram(line.raw, deviceMap, line.receivedAt) && !parseRssiNoise(line.raw, line.receivedAt))
    .map((line) => line.raw);
  const diagnostics = invalidSnifferLines.slice(-20);
  const telegrams = parsedTelegrams.filter((telegram) => Date.parse(telegram.tstamp) >= firstTimestampOfHour);
  const rssiNoises = parsedRssiNoises.filter((noise) => Date.parse(noise.tstamp) >= firstTimestampOfHour);
  const normalizedDutyCycle = normalizeDutyCycle(telegrams.map((event) => event.dutyCycle));
  const estimatedDutyCycle = normalizedDutyCycle.estimated;
  const dutyCycleScale = normalizedDutyCycle.scale;
  const totalDutyCycle = normalizedDutyCycle.total;
  const deviceRows = [...telegrams.reduce((map, telegram) => {
    const key = telegram.fromAddress;
    const current = map.get(key) ?? {
      address: key,
      name: telegram.fromName ?? key,
      serial: telegram.fromSerial,
      type: telegram.fromType,
      telegrams: 0,
      dutyCycle: 0,
      sendTimeMs: 0,
      rssiValues: [] as number[],
      lastSeen: checkedAt
    };
    current.telegrams += 1;
    current.dutyCycle += telegram.dutyCycle;
    current.sendTimeMs += telegram.sendTimeMs;
    current.rssiValues.push(telegram.rssi);
    current.lastSeen = checkedAt;
    map.set(key, current);
    return map;
  }, new Map<string, {
    address: string;
    name: string;
    serial?: string;
    type?: string;
    telegrams: number;
    dutyCycle: number;
    sendTimeMs: number;
    rssiValues: number[];
    lastSeen: string;
  }>()).values()].map((row) => ({
    address: row.address,
    name: row.name,
    serial: row.serial,
    type: row.type,
    telegrams: row.telegrams,
    dutyCycle: Math.round(row.dutyCycle * dutyCycleScale * 10) / 10,
    dutyShare: totalDutyCycle > 0 ? Math.round((row.dutyCycle / totalDutyCycle) * 1000) / 10 : 0,
    sendTimeMs: Math.round(row.sendTimeMs),
    avgRssi: row.rssiValues.length ? Math.round(row.rssiValues.reduce((sum, value) => sum + value, 0) / row.rssiValues.length) : undefined,
    lastSeen: row.lastSeen
  })).sort((left, right) => right.dutyCycle - left.dutyCycle || right.telegrams - left.telegrams);
  const weakestTelegram = telegrams
    .filter((event) => Number.isFinite(event.rssi))
    .sort((left, right) => left.rssi - right.rssi)[0];
  const gatewayRows = deviceRows
    .filter(isGatewaySnifferDevice)
    .sort((left, right) => right.dutyCycle - left.dutyCycle || right.telegrams - left.telegrams);
  const carrierSenseValues = rssiNoises.map((noise) => noise.rssi).filter((value): value is number => value !== undefined);
  const carrierSenseAvg = carrierSenseValues.length
    ? Math.round(carrierSenseValues.reduce((sum, value) => sum + value, 0) / carrierSenseValues.length)
    : undefined;
  const readerActive = Boolean(snifferReader && activeSnifferPort === port?.trim() && snifferReader.exitCode === null);
  const snifferStatus = (() => {
    if (!trimmedPort) {
      return {
        state: "not-configured" as const,
        label: "Kein Sniffer-Port ausgewählt",
        detail: "Wähle im Setup oder auf der DC-Seite einen seriellen USB-Port aus.",
        portReadable,
        portType
      };
    }
    if (trimmedPort && !portExists) {
      return {
        state: "port-missing" as const,
        label: "USB-Port nicht gefunden",
        detail: `${trimmedPort} existiert im Analyzer-System nicht. Prüfe, ob der Sniffer eingesteckt ist und ob der USB-Port in Proxmox/LXC durchgereicht wurde.`,
        lastError: snifferReaderLastError,
        lastExitCode: snifferReaderLastExitCode,
        portReadable,
        portType
      };
    }
    if (portReadable === false) {
      return {
        state: "port-permission" as const,
        label: "USB-Port vorhanden, aber Zugriff verweigert",
        detail: `Der Port ${trimmedPort} existiert, kann vom Analyzer aber nicht gelesen werden. Das passt zu „Permission denied“: In Proxmox/LXC fehlen meist Device-cgroup-Rechte oder die passende Gruppen-/Mount-Konfiguration.`,
        lastError: snifferReaderLastError,
        lastExitCode: snifferReaderLastExitCode,
        portReadable,
        portType
      };
    }
    if (!readerActive) {
      return {
        state: "reader-stopped" as const,
        label: "Serieller Leser läuft nicht",
        detail: "Der Port ist gespeichert, aber aktuell überwacht kein Reader diesen Port. Starte die Prüfung erneut oder wähle den Port neu aus.",
        lastError: snifferReaderLastError,
        lastExitCode: snifferReaderLastExitCode,
        portReadable,
        portType
      };
    }
    if (telegrams.length > 0) {
      return {
        state: "telegrams" as const,
        label: "Funktelegramme werden empfangen",
        detail: `${telegrams.length} Homematic-Telegramme im aktuellen 60-Minuten-Fenster erkannt.`,
        lastLineAt: snifferReaderLastLineAt,
        readerStartedAt: snifferReaderStartedAt,
        readerPid: snifferReader?.pid,
        lastError: snifferReaderLastError,
        portReadable,
        portType
      };
    }
    if (rssiNoises.length > 0) {
      return {
        state: "noise-only" as const,
        label: "Nur Rauschpegel, keine Telegramme",
        detail: `${rssiNoises.length} Carrier-Sense/RSSI-Noise-Zeilen empfangen. Das beweist den seriellen Datenstrom, aber noch kein Homematic-Telegramm. Löse ein Gerät in Sniffer-Reichweite aus.`,
        lastLineAt: snifferReaderLastLineAt,
        readerStartedAt: snifferReaderStartedAt,
        readerPid: snifferReader?.pid,
        lastError: snifferReaderLastError,
        portReadable,
        portType
      };
    }
    if (lines.length > 0) {
      return {
        state: "boot-only" as const,
        label: "Nur Start-/Infomeldungen",
        detail: `${lines.length} Zeilen empfangen, aber noch keine AskSin-Telegramme oder Rauschpegelwerte. Prüfe Sniffer-Firmware, Baudrate und löse ein Homematic-Gerät aus.`,
        lastLineAt: snifferReaderLastLineAt,
        readerStartedAt: snifferReaderStartedAt,
        readerPid: snifferReader?.pid,
        lastError: snifferReaderLastError,
        portReadable,
        portType
      };
    }
    return {
      state: "listening" as const,
      label: "Port wird überwacht, noch keine Zeilen",
      detail: "Der Reader läuft, aber vom USB-Port kam noch keine Zeile. Prüfe, ob der richtige Port gewählt ist und ob der Sniffer Strom/Firmware hat.",
      readerStartedAt: snifferReaderStartedAt,
      readerPid: snifferReader?.pid,
      lastError: snifferReaderLastError,
      portReadable,
      portType
    };
  })();
  const currentMinuteStart = Math.floor(Date.parse(checkedAt) / 60000) * 60000;
  const timelineStart = currentMinuteStart - 59 * 60 * 1000;
  const timeline = Array.from({ length: 60 }, (_, index) => {
    const minuteStart = timelineStart + index * 60 * 1000;
    const minuteEnd = minuteStart + 60 * 1000;
    const minuteTelegrams = telegrams.filter((telegram) => {
      const timestamp = Date.parse(telegram.tstamp);
      return timestamp >= minuteStart && timestamp < minuteEnd;
    });
    const minuteNoise = rssiNoises
      .filter((noise) => {
        const timestamp = Date.parse(noise.tstamp);
        return timestamp >= minuteStart && timestamp < minuteEnd;
      })
      .map((noise) => noise.rssi)
      .filter((value): value is number => value !== undefined);
    const minuteRawDutyCycle = minuteTelegrams.reduce((sum, telegram) => sum + telegram.dutyCycle, 0);
    const minuteDevices = [...minuteTelegrams.reduce((map, telegram) => {
      const current = map.get(telegram.fromAddress) ?? {
        address: telegram.fromAddress,
        name: telegram.fromName ?? telegram.fromAddress,
        serial: telegram.fromSerial,
        type: telegram.fromType,
        telegrams: 0,
        dutyCycle: 0,
        sendTimeMs: 0,
        rssiValues: [] as number[]
      };
      current.telegrams += 1;
      current.dutyCycle += telegram.dutyCycle;
      current.sendTimeMs += telegram.sendTimeMs;
      current.rssiValues.push(telegram.rssi);
      map.set(telegram.fromAddress, current);
      return map;
    }, new Map<string, {
      address: string;
      name: string;
      serial?: string;
      type?: string;
      telegrams: number;
      dutyCycle: number;
      sendTimeMs: number;
      rssiValues: number[];
    }>()).values()].map((device) => ({
      address: device.address,
      name: device.name,
      serial: device.serial,
      type: device.type,
      telegrams: device.telegrams,
      dutyCycle: Math.round(device.dutyCycle * dutyCycleScale * 10) / 10,
      dutyShare: minuteRawDutyCycle > 0 ? Math.round((device.dutyCycle / minuteRawDutyCycle) * 1000) / 10 : 0,
      sendTimeMs: Math.round(device.sendTimeMs),
      avgRssi: device.rssiValues.length ? Math.round(device.rssiValues.reduce((sum, value) => sum + value, 0) / device.rssiValues.length) : undefined
    })).sort((left, right) => right.dutyCycle - left.dutyCycle || right.telegrams - left.telegrams);

    return {
      minute: new Date(minuteStart).toISOString(),
      telegrams: minuteTelegrams.length,
      dutyCycle: Math.round(minuteRawDutyCycle * dutyCycleScale * 10) / 10,
      noiseSamples: minuteNoise.length,
      noiseAverage: minuteNoise.length
        ? Math.round(minuteNoise.reduce((sum, value) => sum + value, 0) / minuteNoise.length)
        : undefined,
      noiseMinimum: minuteNoise.length ? Math.min(...minuteNoise) : undefined,
      noiseMaximum: minuteNoise.length ? Math.max(...minuteNoise) : undefined,
      devices: minuteDevices
    };
  });

  const snapshot: SnifferSnapshot = {
    checkedAt,
    port: port?.trim() || undefined,
    configured: Boolean(port?.trim()),
    connected: ["telegrams", "noise-only", "boot-only"].includes(snifferStatus.state),
    readerActive,
    source,
    status: snifferStatus,
    summary: {
      rawLines: lines.length,
      validLines: telegrams.length + rssiNoises.length,
      invalidLines: invalidSnifferLines.length,
      protocolCompatible: telegrams.length > 0 || rssiNoises.length > 0,
      telegrams: telegrams.length,
      rssiSamples: rssiNoises.length,
      devices: deviceRows.length,
      dutyCycle: Math.round(totalDutyCycle * 10) / 10,
      carrierSense: carrierSenseValues.at(-1),
      carrierSenseAvg,
      weakestRssi: weakestTelegram?.rssi,
      weakestRssiDevice: weakestTelegram
        ? deviceRows.find((device) => device.address === weakestTelegram.fromAddress)
        : undefined,
      gateways: gatewayRows
    },
    devices: deviceRows,
    events: telegrams.slice(-40).reverse(),
    rssiNoise: rssiNoises.slice(-80),
    timeline,
    diagnostics: estimatedDutyCycle > 100
      ? [
          `Die Rohschätzung lag bei ${Math.round(estimatedDutyCycle * 10) / 10}%. Sie wurde proportional auf maximal 100% der verfügbaren Funkstunde normiert.`,
          ...diagnostics
        ].slice(-20)
      : diagnostics.length > 0
        ? diagnostics
      : readerActive && lines.length === 0
        ? [
            "Serieller Leser ist aktiv und wartet auf Sniffer-Zeilen.",
            `Status: ${snifferStatus.detail}`,
            ...(snifferStatus.lastError ? [`Letzte Reader-Meldung: ${snifferStatus.lastError}`] : [])
          ]
      : []
  };
  if (snapshot.configured && (snapshot.readerActive || snapshot.connected)) {
    void persistSnifferHistory(snapshot);
  }
  return snapshot;
}

function dataAgeStatus(timestamp?: string, staleAfterMinutes = 10) {
  if (!timestamp) return { state: "missing" as const, ageMinutes: undefined };
  const ageMinutes = Math.max(0, Math.round((Date.now() - Date.parse(timestamp)) / 60000));
  return {
    state: ageMinutes > staleAfterMinutes ? "stale" as const : "fresh" as const,
    ageMinutes
  };
}

async function createOrLoadInstallationCollectorToken() {
  if (process.env.COLLECTOR_TOKEN) return process.env.COLLECTOR_TOKEN;
  const database = await readLocalDatabase(localDatabaseFile);
  if (database.collectorToken) return database.collectorToken;

  const token = `ha_${randomBytes(24).toString("base64url")}`;
  await updateLocalDatabase(localDatabaseFile, (currentDatabase) => ({
    ...currentDatabase,
    collectorToken: token
  }));
  return token;
}

function getInstallationCollectorToken() {
  if (process.env.COLLECTOR_TOKEN) return Promise.resolve(process.env.COLLECTOR_TOKEN);
  installationCollectorTokenPromise ??= createOrLoadInstallationCollectorToken();
  return installationCollectorTokenPromise;
}

async function isAcceptedCollectorToken(token?: string) {
  const expectedToken = await getInstallationCollectorToken();
  return token === expectedToken || (!process.env.COLLECTOR_TOKEN && token === legacyCollectorToken);
}

function latestHistoryChange() {
  const current = analysisHistory.at(-1);
  const previous = analysisHistory.at(-2);
  if (!current || !previous) return [];

  return current.checks.flatMap((check) => {
    const oldCheck = previous.checks.find((candidate) => candidate.id === check.id);
    if (!oldCheck || oldCheck.status === check.status) return [];
    return [{
      id: check.id,
      title: check.title,
      from: oldCheck.status,
      to: check.status
    }];
  });
}

async function readUpdateLogTail() {
  try {
    const log = await readFile(updateLogFile, "utf8");
    return log.split("\n").slice(-80).join("\n").trim();
  } catch {
    return "";
  }
}

async function createUpdateRunStatus() {
  const log = await readUpdateLogTail();
  const logFailed = /\bfatal:|npm ERR!|\[ERROR\]|error Command failed/i.test(log);
  const logCompleted = /\[OK\] Update abgeschlossen\./.test(log);
  const logStarted = /Update per Footer gestartet|Homematic Analyzer Update gestartet/.test(log);
  const startedAtFromLog = log.match(/^\[([^\]]+)\] (?:Update per Footer|Homematic Analyzer Update) gestartet/m)?.[1];
  const startedAtMs = startedAtFromLog ? Date.parse(startedAtFromLog) : Number.NaN;
  const logLooksStuck = logStarted && !logCompleted && !logFailed && !updateRun.running
    && Number.isFinite(startedAtMs) && Date.now() - startedAtMs > 30 * 60 * 1000;
  const status = updateRun.running
    ? "running"
    : updateRun.error || updateRun.exitCode
      ? "failed"
      : logFailed
        ? "failed"
        : logLooksStuck
          ? "failed"
        : logCompleted
          ? "completed"
          : logStarted
            ? "running"
          : "idle";

  const statusPayload = {
    status,
    running: status === "running",
    startedAt: updateRun.startedAt ?? startedAtFromLog,
    finishedAt: updateRun.finishedAt,
    exitCode: updateRun.exitCode,
    error: updateRun.error ?? (logLooksStuck ? "Das letzte Update hat seit über 30 Minuten keinen Abschluss gemeldet. Bitte Update-Log prüfen oder Update erneut starten." : undefined),
    log
  };

  console.log("[Homematic Analyzer][Update] status", {
    status: statusPayload.status,
    running: statusPayload.running,
    startedAt: statusPayload.startedAt,
    finishedAt: statusPayload.finishedAt,
    exitCode: statusPayload.exitCode,
    error: statusPayload.error,
    logLines: statusPayload.log ? statusPayload.log.split("\n").length : 0
  });

  return statusPayload;
}

function normalizeCcuUiTarget(ccuHost?: string) {
  if (!ccuHost) return {};

  try {
    const url = new URL(/^https?:\/\//i.test(ccuHost) ? ccuHost : `http://${ccuHost}`);
    return {
      ccuHost: url.hostname,
      ccuUiUrl: `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ""}/`
    };
  } catch {
    const host = ccuHost.split("/")[0]?.split(":")[0];
    return host ? { ccuHost: host, ccuUiUrl: `http://${host}/` } : {};
  }
}

function createHistoryPoint(collector: CollectorPayload): CollectorHistoryPoint {
  return {
    collectedAt: collector.collectedAt ?? new Date().toISOString(),
    cpu: stringFromRecord(collector.system, "cpu"),
    memory: stringFromRecord(collector.system, "memory"),
    disk: stringFromRecord(collector.system, "disk"),
    temperature: stringFromRecord(collector.system, "temperatureRaw")
  };
}

function createSystemDashboard(masterdata: CcuMasterdataPayload | undefined, collector: CollectorPayload | undefined, ccuHost?: string) {
  const ccuSystem = masterdata?.system;
  const ccuBackups = masterdata?.backups;
  const hasCcuSystemData = Boolean(ccuSystem || ccuBackups);
  const ccuTarget = normalizeCcuUiTarget(ccuHost);
  const collectorBackupItems = backupItemsFromRecord(collector?.backups);
  const ccuBackupItems = backupItemsFromRecord(ccuBackups);
  const listedBackupItems = collectorBackupItems.length > 0 ? collectorBackupItems : ccuBackupItems;
  const backupPaths = (stringArrayFromRecord(collector?.backups, "paths") ?? stringArrayFromRecord(ccuBackups, "paths") ?? [])
    .filter(isRealCcuBackupPath);
  const backupMountPoints = (stringArrayFromRecord(collector?.backups, "mountPoints") ?? stringArrayFromRecord(ccuBackups, "mountPoints") ?? [])
    .filter((mountPoint) => mountPoint.startsWith("/"));
  const fallbackBackupCount = stringFromRecord(collector?.backups, "count") ?? stringFromRecord(ccuBackups, "count");
  const rawLatestBackupPath = stringFromRecord(collector?.backups, "latestPath") ?? stringFromRecord(ccuBackups, "latestPath");
  const rawLatestBackupAt = stringFromRecord(collector?.backups, "latestAt") ?? stringFromRecord(ccuBackups, "latestAt");
  const fallbackBackupItem = rawLatestBackupPath && isRealCcuBackupPath(rawLatestBackupPath)
    ? [{
        name: rawLatestBackupPath.split("/").at(-1) ?? rawLatestBackupPath,
        path: rawLatestBackupPath,
        size: "",
        modifiedAt: rawLatestBackupAt ?? ""
      }]
    : [];
  const backupItems = listedBackupItems.length > 0 ? listedBackupItems : fallbackBackupItem;
  const latestBackupPath = backupItems[0]?.path ?? (isRealCcuBackupPath(rawLatestBackupPath) ? rawLatestBackupPath : undefined);
  const latestBackupDirectory = latestBackupPath
    ? latestBackupPath.split("/").slice(0, -1).join("/")
    : stringFromRecord(collector?.backups, "latestDirectory") ?? stringFromRecord(ccuBackups, "latestDirectory");
  const latestBackupAt = backupItems[0]?.modifiedAt ?? (latestBackupPath ? rawLatestBackupAt : undefined);

  if (!hasCcuSystemData && !collector) {
    return { available: false, logs: 0, connections: 0, ...ccuTarget };
  }

  return {
    available: true,
    host: stringFromRecord(ccuSystem, "host") ?? collector?.host,
    ...ccuTarget,
    collectedAt: collector?.collectedAt ?? masterdata?.collectedAt,
    uptime: stringFromRecord(collector?.system, "uptime") ?? stringFromRecord(ccuSystem, "uptime"),
    memory: stringFromRecord(collector?.system, "memory") ?? stringFromRecord(ccuSystem, "memory"),
    disk: stringFromRecord(collector?.system, "disk") ?? stringFromRecord(ccuSystem, "disk"),
    temperature: stringFromRecord(collector?.system, "temperatureRaw") ?? stringFromRecord(ccuSystem, "temperatureRaw"),
    cpu: stringFromRecord(collector?.system, "cpu") ?? stringFromRecord(ccuSystem, "cpu"),
    backups: backupItems.length > 0 ? String(backupItems.length) : backupPaths.length > 0 ? String(backupPaths.length) : fallbackBackupCount,
    backupPaths: backupPaths.length > 0 ? backupPaths : undefined,
    backupLatestPath: latestBackupPath,
    backupLatestDirectory: latestBackupDirectory,
    backupLatestAt: latestBackupAt,
    backupDisk: stringFromRecord(collector?.backups, "disk") ?? stringFromRecord(ccuBackups, "disk"),
    backupMountPoints: backupMountPoints.length > 0 ? backupMountPoints : undefined,
    backupItems,
    logs: collector?.logs?.length ?? 0,
    connections: collector?.network?.connections?.length ?? 0,
    history: collectorHistory.slice(-120)
  };
}

async function readUsbSerialPorts() {
  const candidates: Array<{ path: string; label: string; stable: boolean; target?: string }> = [];
  const seenPaths = new Set<string>();

  async function addPort(path: string, stable: boolean, label?: string) {
    if (seenPaths.has(path)) return;
    seenPaths.add(path);

    let target: string | undefined;
    try {
      const stats = await lstat(path);
      if (stats.isSymbolicLink()) {
        target = await realpath(path);
      }
    } catch {
    }

    candidates.push({
      path,
      label: label ?? (target ? `${path} → ${target}` : path),
      stable,
      target
    });
  }

  try {
    const byIdEntries = await readdir("/dev/serial/by-id");
    await Promise.all(byIdEntries.map((entry) => addPort(join("/dev/serial/by-id", entry), true)));
  } catch {
  }

  try {
    const devEntries = await readdir("/dev");
    const serialNamePattern = /^(ttyUSB|ttyACM|ttyAMA|serial|cu\.usb|tty\.usb|cu\.wchusb|tty\.wchusb|cu\.SLAB|tty\.SLAB)/i;
    await Promise.all(
      devEntries
        .filter((entry) => serialNamePattern.test(entry))
        .map((entry) => addPort(join("/dev", entry), false))
    );
  } catch {
  }

  return candidates.sort((left, right) => {
    if (left.stable !== right.stable) return left.stable ? -1 : 1;
    return left.path.localeCompare(right.path);
  });
}

async function loadPersistedCcuMasterdata() {
  const database = await readLocalDatabase(localDatabaseFile);
  const databaseMasterdata = ccuMasterdataSchema.safeParse(database.ccuMasterdata);
  if (databaseMasterdata.success) {
    latestCcuMasterdata = databaseMasterdata.data;
    return;
  }

  try {
    const parsed = ccuMasterdataSchema.safeParse(JSON.parse(await readFile(ccuMasterdataFile, "utf8")));
    if (parsed.success) {
      latestCcuMasterdata = parsed.data;
      await updateLocalDatabase(localDatabaseFile, (currentDatabase) => ({
        ...currentDatabase,
        ccuMasterdata: parsed.data
      }));
    }
  } catch {
  }
}

async function loadPersistedCcuSnapshot() {
  const database = await readLocalDatabase(localDatabaseFile);
  if (isStoredCcuSnapshot(database.latestCcuSnapshot)) {
    latestCcuSnapshot = database.latestCcuSnapshot;
  }
}

async function loadPersistedCollector() {
  const database = await readLocalDatabase(localDatabaseFile);
  const parsed = collectorSchema.safeParse(database.latestCollector);
  if (parsed.success) {
    latestCollector = parsed.data;
  }
  collectorHistory = Array.isArray(database.collectorHistory) ? database.collectorHistory.slice(-120) : [];
  analysisHistory = Array.isArray(database.analysisHistory) ? database.analysisHistory.slice(-100) : [];
  const historyCutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  snifferHistory = Array.isArray(database.snifferHistory)
    ? database.snifferHistory.filter((point) => Date.parse(point.collectedAt) >= historyCutoff)
    : [];
}

async function persistCcuMasterdata(payload: CcuMasterdataPayload) {
  await updateLocalDatabase(localDatabaseFile, (currentDatabase) => ({
    ...currentDatabase,
    ccuMasterdata: payload
  }));
}

async function persistCcuSnapshot(snapshot: CcuSnapshot | undefined) {
  if (!isPersistableCcuSnapshot(snapshot)) return;
  latestCcuSnapshot = snapshot;
  void deviceHistory.record(snapshot.devices, Date.parse(snapshot.collectedAt));
  await updateLocalDatabase(localDatabaseFile, (currentDatabase) => ({
    ...currentDatabase,
    latestCcuSnapshot: snapshot
  }));
}

async function persistCollector(payload: CollectorPayload) {
  const point = createHistoryPoint(payload);
  collectorHistory = [...collectorHistory, point].slice(-120);
  await updateLocalDatabase(localDatabaseFile, (currentDatabase) => ({
    ...currentDatabase,
    latestCollector: payload,
    collectorHistory
  }));
}

function analysisSummary(checks: AnalysisCheck[]) {
  return checks.reduce<Record<AnalysisCheck["status"], number>>(
    (summary, check) => {
      summary[check.status] += 1;
      return summary;
    },
    { ok: 0, improvement: 0, warning: 0, critical: 0, unavailable: 0 }
  );
}

async function persistAnalysisHistory(entry: AnalysisHistoryEntry) {
  analysisHistory = [...analysisHistory, entry].slice(-100);
  await updateLocalDatabase(localDatabaseFile, (database) => ({
    ...database,
    analysisHistory
  }));
}

async function persistSnifferHistory(snapshot: SnifferSnapshot) {
  const now = Date.now();
  if (now - lastPersistedSnifferHistoryAt < 60 * 1000) return;
  lastPersistedSnifferHistoryAt = now;

  const point: SnifferHistoryPoint = {
    collectedAt: snapshot.checkedAt,
    dutyCycle: snapshot.summary.telegrams > 0 ? snapshot.summary.dutyCycle : undefined,
    carrierSense: snapshot.summary.carrierSense,
    carrierSenseAvg: snapshot.summary.carrierSenseAvg,
    telegrams: snapshot.summary.telegrams,
    devices: snapshot.summary.devices,
    weakestRssi: snapshot.summary.weakestRssi
  };
  const cutoff = now - 30 * 24 * 60 * 60 * 1000;
  snifferHistory = [...snifferHistory, point]
    .filter((historyPoint) => Date.parse(historyPoint.collectedAt) >= cutoff)
    .slice(-43200);
  await updateLocalDatabase(localDatabaseFile, (database) => ({
    ...database,
    snifferHistory
  }));
}

function mergeNotificationSettings(settings?: NotificationSettings): NotificationSettings {
  return {
    telegram: { ...defaultNotificationSettings.telegram, ...settings?.telegram },
    email: { ...defaultNotificationSettings.email, ...settings?.email },
    ntfy: { ...defaultNotificationSettings.ntfy, ...settings?.ntfy },
    events: { ...defaultNotificationSettings.events, ...settings?.events },
    ai: { ...defaultNotificationSettings.ai, ...settings?.ai }
  };
}

async function loadPersistedNotificationSettings() {
  const database = await readLocalDatabase(localDatabaseFile);
  notificationMonitorState = database.notificationMonitor ?? {};
  const databaseSettings = notificationSettingsSchema.safeParse(database.notificationSettings);
  if (databaseSettings.success) {
    persistedNotificationSettings = mergeNotificationSettings(databaseSettings.data);
    return;
  }

  try {
    const parsed = notificationSettingsSchema.safeParse(JSON.parse(await readFile(notificationSettingsFile, "utf8")));
    persistedNotificationSettings = parsed.success ? mergeNotificationSettings(parsed.data) : defaultNotificationSettings;
    if (parsed.success) {
      await updateLocalDatabase(localDatabaseFile, (currentDatabase) => ({
        ...currentDatabase,
        notificationSettings: persistedNotificationSettings
      }));
      await unlink(notificationSettingsFile).catch(() => undefined);
    }
  } catch {
    persistedNotificationSettings = defaultNotificationSettings;
  }
}

async function persistNotificationMonitorState(nextState: NotificationMonitorState) {
  notificationMonitorState = nextState;
  await updateLocalDatabase(localDatabaseFile, (database) => ({
    ...database,
    notificationMonitor: nextState
  }));
}

function notificationChannelsEnabled(settings: NotificationSettings) {
  return Boolean(settings.telegram?.enabled || settings.email?.enabled || settings.ntfy?.enabled);
}

async function runNotificationMonitor() {
  if (notificationMonitorRunning) return;
  notificationMonitorRunning = true;

  try {
    const database = await readLocalDatabase(localDatabaseFile);
    const setup = database.setupDefaults ?? {};
    const settings = mergeNotificationSettings(persistedNotificationSettings);
    if (!setup.ccuHost || !notificationChannelsEnabled(settings)) {
      if (setup.ccuHost && setup.xmlApiToken && Date.now() - Math.max(lastHistoryAttempt, Date.parse(latestCcuSnapshot?.collectedAt ?? "") || 0) >= hour / 4) {
        lastHistoryAttempt = Date.now();
        await persistCcuSnapshot(await readCcuSnapshot({ ...setup, ccuHost: setup.ccuHost }));
      }
      await persistNotificationMonitorState({
        ...notificationMonitorState,
        lastRunAt: new Date().toISOString(),
        lastError: !setup.ccuHost
          ? "Keine serverseitig gespeicherte CCU-Adresse."
          : "Telegram, E-Mail oder ntfy ist nicht aktiviert."
      });
      return;
    }

    const config = {
      ccuHost: setup.ccuHost,
      ccuUser: setup.ccuUser,
      ccuPassword: setup.ccuPassword,
      xmlApiToken: setup.xmlApiToken,
      snifferEnabled: setup.snifferEnabled,
      snifferPort: setup.snifferPort,
      hmipRoutingEnabled: setup.hmipRoutingEnabled,
      notificationSettings: settings
    };
    const ccuSnapshot = await readCcuSnapshot(config);
    if (isPersistableCcuSnapshot(ccuSnapshot)) {
      await persistCcuSnapshot(ccuSnapshot);
    }
    const runtimeVersion = await getRuntimeAppVersion();
    const releaseCheck = await checkRepositoryRelease(runtimeVersion);
    const installedCentralVersion = firstNonBlankString(
      ccuSnapshot?.centralVersion,
      centralVersionFromSystem(latestCollector?.system),
      centralVersionFromSystem(latestCcuMasterdata?.system)
    );
    const centralProduct = firstNonBlankString(
      ccuSnapshot?.centralProduct,
      centralProductFromSystem(latestCollector?.system),
      centralProductFromSystem(latestCcuMasterdata?.system)
    );
    const centralReleaseCheck = isOfficialCcu3Product(centralProduct)
      ? await checkOfficialCcu3Release(installedCentralVersion, centralProduct)
      : isOpenCcuFamilyProduct(centralProduct)
        ? await checkOpenCcuRelease(installedCentralVersion, centralProduct)
        : undefined;

    const installedAddons = [
      ...(ccuSnapshot?.addons ?? []),
      ...(latestCollector?.addons ?? []),
      ...(latestCcuMasterdata?.addons ?? [])
    ].reduce<Array<{ name: string; version: string }>>((acc, item) => {
      if (!acc.some((existing) => existing.name.toLowerCase() === item.name.toLowerCase())) {
        acc.push(item);
      }
      return acc;
    }, []);
    const addonReleaseChecks = installedAddons.length > 0
      ? await checkKnownAddonUpdates(installedAddons)
      : [];

    const networkHostnames = await resolveNetworkHostnames(collectorRemoteAddresses(latestCollector));
    const checks = createAnalysis(
      config,
      latestCollector,
      ccuSnapshot,
      latestCcuMasterdata,
      releaseCheck,
      latestSnifferSnapshot,
      networkHostnames,
      centralReleaseCheck,
      addonReleaseChecks
    );
    const selection = selectNewNotificationChecks(checks, settings, notificationMonitorState);

    if (selection.newChecks.length > 0) {
      const notificationResult = await sendNotificationSummaries(settings, selection.newChecks, configuredAnalyzerUrl());
      const delivered = [notificationResult.telegram, notificationResult.email, notificationResult.ntfy].some((result) => result.state === "sent");
      if (!delivered) {
        throw new Error("Ereignis erkannt, aber kein Benachrichtigungskanal konnte senden. Einstellungen prüfen.");
      }
      selection.state.lastNotificationAt = new Date().toISOString();
    }
    await persistNotificationMonitorState(selection.state);
  } catch (error) {
    await persistNotificationMonitorState({
      ...notificationMonitorState,
      lastRunAt: new Date().toISOString(),
      lastError: error instanceof Error ? error.message : "Überwachung fehlgeschlagen."
    });
  } finally {
    notificationMonitorRunning = false;
  }
}

async function persistNotificationSettings(settings: NotificationSettings) {
  persistedNotificationSettings = mergeNotificationSettings(settings);
  await updateLocalDatabase(localDatabaseFile, (currentDatabase) => ({
    ...currentDatabase,
    notificationSettings: persistedNotificationSettings
  }));
}

app.use(cors());

app.post("/api/ccu-masterdata", express.raw({ type: "*/*", limit: "2mb" }), async (request, response) => {
  let body: unknown;

  try {
    body = Buffer.isBuffer(request.body)
      ? decodeJsonBuffer(request.body)
      : request.body;
  } catch {
    response.status(400).json({ error: "Ungültige CCU-Stammdaten", issues: [{ message: "JSON konnte nicht gelesen werden." }] });
    return;
  }

  const parsed = ccuMasterdataSchema.safeParse(body);

  if (!parsed.success) {
    response.status(400).json({ error: "Ungültige CCU-Stammdaten", issues: parsed.error.issues });
    return;
  }

  if (!(await isAcceptedCollectorToken(parsed.data.token))) {
    response.status(401).json({ error: "Collector-Token ist ungültig." });
    return;
  }

  latestCcuMasterdata = {
    ...latestCcuMasterdata,
    ...parsed.data,
    collectedAt: parsed.data.collectedAt ?? new Date().toISOString(),
    receivedAt: new Date().toISOString(),
    system: parsed.data.system ?? latestCcuMasterdata?.system,
    backups: parsed.data.backups ?? latestCcuMasterdata?.backups,
    devices: parsed.data.devices ?? latestCcuMasterdata?.devices,
    askSinDevList: parsed.data.askSinDevList ?? latestCcuMasterdata?.askSinDevList,
    deviceCount: parsed.data.deviceCount ?? latestCcuMasterdata?.deviceCount ?? parsed.data.devices?.length ?? latestCcuMasterdata?.devices?.length
  };
  await persistCcuMasterdata(latestCcuMasterdata);

  response.json({
    ok: true,
    receivedAt: new Date().toISOString(),
    deviceCount: parsed.data.deviceCount ?? parsed.data.devices?.length ?? 0
  });
});

app.use(express.json({ limit: "2mb" }));

app.use("/api", (_request, response, next) => {
  response.set({
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    Pragma: "no-cache",
    Expires: "0"
  });
  next();
});

app.use((error: unknown, request: express.Request, response: express.Response, next: express.NextFunction) => {
  if (!request.path.startsWith("/api")) {
    next(error);
    return;
  }

  console.warn("[Homematic Analyzer][API] Bad Request", {
    path: request.path,
    method: request.method,
    contentType: request.headers["content-type"],
    message: error instanceof Error ? error.message : String(error)
  });

  response.status(400).json({
    error: "Ungültige Anfrage",
    hint: "Die gesendeten Daten konnten nicht als JSON gelesen werden. Bitte CCU Add-on aktualisieren oder Fallback-Collector erneut ausführen.",
    message: error instanceof Error ? error.message : "Bad Request"
  });
});

app.get("/api/health", async (_request, response) => {
  preventHttpCaching(response);
  const runtimeVersion = await getRuntimeAppVersion();
  response.json({
    ok: true,
    service: "Homematic Analyzer API",
    version: runtimeVersion,
    processVersion: appVersion
  });
});

app.get("/api/notifications/monitor-status", (_request, response) => {
  const settings = mergeNotificationSettings(persistedNotificationSettings);
  response.json({
    enabled: notificationChannelsEnabled(settings),
    intervalSeconds: 60,
    running: notificationMonitorRunning,
    initialized: Boolean(notificationMonitorState.initialized),
    lastRunAt: notificationMonitorState.lastRunAt,
    lastSuccessAt: notificationMonitorState.lastSuccessAt,
    lastNotificationAt: notificationMonitorState.lastNotificationAt,
    lastError: notificationMonitorState.lastError
  });
});

app.get("/api/system/usb-ports", async (_request, response) => {
  response.json({
    checkedAt: new Date().toISOString(),
    ports: await readUsbSerialPorts()
  });
});

app.get("/api/diagnostics", async (_request, response) => {
  const database = await readLocalDatabase(localDatabaseFile);
  const setup = database.setupDefaults ?? {};
  const collectorAge = dataAgeStatus(latestCollector?.collectedAt, 3);
  const masterdataAge = dataAgeStatus(latestCcuMasterdata?.receivedAt ?? latestCcuMasterdata?.collectedAt, 36 * 60);
  const snifferAge = dataAgeStatus(latestSnifferSnapshot?.checkedAt, 2);
  const analysisAge = dataAgeStatus(analysisHistory.at(-1)?.generatedAt, 60);

  response.json({
    checkedAt: new Date().toISOString(),
    sources: [
      {
        id: "setup",
        label: "Setup",
        status: setup.ccuHost ? "ok" : "missing",
        detail: setup.ccuHost ? "CCU-Adresse ist serverseitig gespeichert." : "Keine CCU-Adresse gespeichert.",
        lastSuccessAt: setup.ccuHost ? database.updatedAt : undefined
      },
      {
        id: "ccu",
        label: "CCU Live-Verbindung",
        status: latestCcuSnapshot?.reachable ? "ok" : latestCcuSnapshot ? "error" : "missing",
        detail: latestCcuSnapshot?.reachable
          ? `${latestCcuSnapshot.counters.devices} Geräte zuletzt live gelesen.`
          : latestCcuSnapshot?.error ?? "Noch kein Live-Verbindungstest durchgeführt.",
        lastSuccessAt: latestCcuSnapshot?.reachable ? latestCcuSnapshot.collectedAt : undefined,
        lastAttemptAt: latestCcuSnapshot?.collectedAt,
        diagnostics: latestCcuSnapshot?.diagnostics
      },
      {
        id: "collector",
        label: "CCU System-Collector",
        status: collectorAge.state,
        detail: latestCollector
          ? `${latestCollector.logs?.length ?? 0} Logzeilen; Daten ${collectorAge.ageMinutes ?? 0} Minuten alt.`
          : "Noch kein Collector-Snapshot empfangen.",
        lastSuccessAt: latestCollector?.collectedAt,
        ageMinutes: collectorAge.ageMinutes
      },
      {
        id: "masterdata",
        label: "CCU Stammdaten",
        status: masterdataAge.state,
        detail: latestCcuMasterdata
          ? `${latestCcuMasterdata.deviceCount ?? latestCcuMasterdata.devices?.length ?? 0} Geräte; Daten ${masterdataAge.ageMinutes ?? 0} Minuten alt.`
          : "Noch keine Stammdaten empfangen.",
        lastSuccessAt: latestCcuMasterdata?.receivedAt ?? latestCcuMasterdata?.collectedAt,
        ageMinutes: masterdataAge.ageMinutes
      },
      {
        id: "sniffer",
        label: "AskSin Sniffer",
        status: setup.snifferEnabled === false
          ? "optional"
          : latestSnifferSnapshot?.readerActive ? snifferAge.state : setup.snifferPort ? "error" : "optional",
        detail: setup.snifferEnabled === false
          ? "Bewusst deaktiviert – Basisanalyse läuft ohne Zusatzhardware."
          : latestSnifferSnapshot?.readerActive
            ? latestSnifferSnapshot.status.detail
            : setup.snifferPort
              ? `Port ${setup.snifferPort} ist gespeichert, aber kein aktiver Leser. USB-Verbindung prüfen oder Port in der Web-App neu auswählen.`
              : "Optional – kein Sniffer eingerichtet.",
        lastSuccessAt: latestSnifferSnapshot?.checkedAt,
        ageMinutes: snifferAge.ageMinutes
      },
      {
        id: "analysis",
        label: "Letzte Analyse",
        status: analysisAge.state,
        detail: analysisHistory.length
          ? `${analysisHistory.length} Analysen gespeichert; letzte vor ${analysisAge.ageMinutes ?? 0} Minuten.`
          : "Noch keine serverseitige Analysehistorie vorhanden.",
        lastSuccessAt: analysisHistory.at(-1)?.generatedAt,
        ageMinutes: analysisAge.ageMinutes
      }
    ]
  });
});

app.get("/api/analysis/history", (_request, response) => {
  response.json({
    entries: analysisHistory.slice().reverse(),
    changes: latestHistoryChange()
  });
});

app.get("/api/sniffer/history", (_request, response) => {
  response.json({
    retentionDays: 30,
    points: snifferHistory
  });
});

app.post("/api/ccu/test", async (request, response) => {
  const parsed = ccuConnectionTestSchema.safeParse(request.body ?? {});
  if (!parsed.success) {
    response.status(400).json({ error: "Ungültige CCU-Testdaten", issues: parsed.error.issues });
    return;
  }

  const snapshot = await readCcuSnapshot(parsed.data);
  if (isPersistableCcuSnapshot(snapshot)) {
    await persistCcuSnapshot(snapshot);
  }
  const collectorVersion = centralVersionFromSystem(latestCollector?.system);
  const masterdataVersion = centralVersionFromSystem(latestCcuMasterdata?.system);
  const fallbackVersion = firstNonBlankString(collectorVersion, masterdataVersion);
  const fallbackProduct = firstNonBlankString(
    centralProductFromSystem(latestCollector?.system),
    centralProductFromSystem(latestCcuMasterdata?.system)
  );
  const fallbackSource = collectorVersion ? "CCU Add-on Collector aus /VERSION" : masterdataVersion ? "CCU Add-on" : undefined;
  const centralVersion = firstNonBlankString(snapshot?.centralVersion, fallbackVersion);
  const centralProduct = firstNonBlankString(snapshot?.centralProduct, fallbackProduct);
  const diagnostics = (snapshot?.diagnostics ?? []).map((diagnostic) => (
    diagnostic.step === "Zentralenversion" && snapshot?.reachable && !snapshot.centralVersion && fallbackVersion
      ? {
        step: "Zentralenversion",
        status: "ok" as const,
        detail: `${fallbackSource} meldet ${fallbackProduct ? `${fallbackProduct} ` : ""}${fallbackVersion}.`
      }
      : diagnostic
  ));
  response.json({
    checkedAt: new Date().toISOString(),
    reachable: Boolean(snapshot?.reachable),
    webUiReachable: snapshot?.webUiReachable,
    xmlApiReachable: snapshot?.xmlApiReachable,
    authentication: snapshot?.authentication,
    devices: snapshot?.counters.devices ?? 0,
    centralVersion,
    centralProduct,
    errorCode: snapshot?.errorCode,
    error: snapshot?.error,
    diagnostics
  });
});

app.post("/api/sniffer/snapshot", async (request, response) => {
  const parsed = snifferSnapshotSchema.safeParse(request.body ?? {});
  if (!parsed.success) {
    response.status(400).json({ error: "Ungültige Sniffer-Anfrage", issues: parsed.error.issues });
    return;
  }

  latestSnifferSnapshot = await readSnifferSnapshot(parsed.data.port, parsed.data.forceRestart);
  response.json(latestSnifferSnapshot);
});

app.get("/api/setup/defaults", async (_request, response) => {
  const database = await readLocalDatabase(localDatabaseFile);
  response.json(database.setupDefaults ?? {});
});

app.post("/api/setup/defaults", async (request, response) => {
  const parsed = setupDefaultsSchema.safeParse(request.body ?? {});
  if (!parsed.success) {
    response.status(400).json({ error: "Ungültige Setup-Daten", issues: parsed.error.issues });
    return;
  }

  const cleanDefaults = Object.fromEntries(
    Object.entries(parsed.data)
      .map(([key, value]) => [key, typeof value === "string" ? value.trim() : value])
      .filter((entry): entry is [string, string | boolean] => typeof entry[1] === "string" || typeof entry[1] === "boolean")
  ) as SetupDefaults;
  await updateLocalDatabase(localDatabaseFile, (currentDatabase) => {
    const nextSetupDefaults: SetupDefaults = {
      ...currentDatabase.setupDefaults,
      ...cleanDefaults
    };
    for (const key of ["ccuHost", "ccuUser", "ccuPassword", "xmlApiToken", "sshUser", "sshPassword", "snifferPort"] as const) {
      if (cleanDefaults[key] === "") delete nextSetupDefaults[key];
    }
    return {
      ...currentDatabase,
      setupDefaults: nextSetupDefaults
    };
  });
  response.json({ ok: true, setupDefaults: cleanDefaults });
});

app.post("/api/analyze", async (request, response) => {
  try {
    const parsed = analyzeSchema.safeParse(request.body);

    if (!parsed.success) {
      response.status(400).json({ error: "Ungültige Analyse-Konfiguration", issues: parsed.error.issues });
      return;
    }

    const ccuSnapshot = await readCcuSnapshot(parsed.data);
    if (isPersistableCcuSnapshot(ccuSnapshot)) {
      await persistCcuSnapshot(ccuSnapshot);
    }
    const notificationSettings = mergeNotificationSettings(parsed.data.notificationSettings ?? persistedNotificationSettings ?? {
      telegram: { enabled: parsed.data.telegramEnabled },
      events: { critical: true }
    });
    const runtimeVersion = await getRuntimeAppVersion();
    const releaseCheck = await checkRepositoryRelease(runtimeVersion);
    const installedCentralVersion = firstNonBlankString(
      ccuSnapshot?.centralVersion,
      centralVersionFromSystem(latestCollector?.system),
      centralVersionFromSystem(latestCcuMasterdata?.system)
    );
    const centralProduct = firstNonBlankString(
      ccuSnapshot?.centralProduct,
      centralProductFromSystem(latestCollector?.system),
      centralProductFromSystem(latestCcuMasterdata?.system)
    );
    const centralReleaseCheck = isOfficialCcu3Product(centralProduct)
      ? await checkOfficialCcu3Release(installedCentralVersion, centralProduct)
      : isOpenCcuFamilyProduct(centralProduct)
        ? await checkOpenCcuRelease(installedCentralVersion, centralProduct)
        : undefined;
    const snifferSnapshot = parsed.data.snifferEnabled === false
      ? undefined
      : parsed.data.snifferPort
        ? await readSnifferSnapshot(parsed.data.snifferPort)
        : latestSnifferSnapshot;
    latestSnifferSnapshot = snifferSnapshot;

    const installedAddons = [
      ...(ccuSnapshot?.addons ?? []),
      ...(latestCollector?.addons ?? []),
      ...(latestCcuMasterdata?.addons ?? [])
    ].reduce<Array<{ name: string; version: string }>>((acc, item) => {
      if (!acc.some((existing) => existing.name.toLowerCase() === item.name.toLowerCase())) {
        acc.push(item);
      }
      return acc;
    }, []);
    const addonReleaseChecks = installedAddons.length > 0
      ? await checkKnownAddonUpdates(installedAddons)
      : [];

    const networkHostnames = await resolveNetworkHostnames(collectorRemoteAddresses(latestCollector));
    const checks = createAnalysis(
      { ...parsed.data, notificationSettings },
      latestCollector,
      ccuSnapshot,
      latestCcuMasterdata,
      releaseCheck,
      snifferSnapshot,
      networkHostnames,
      centralReleaseCheck,
      addonReleaseChecks
    );
    const analyzerUrl = analyzerUrlFromRequest(request);
    const notificationResult = parsed.data.notify === false
      ? {
        telegram: { state: "skipped" as const, message: "Automatische Aktualisierung: keine Benachrichtigung gesendet." },
        email: { state: "skipped" as const, message: "Automatische Aktualisierung: keine Benachrichtigung gesendet." },
        ntfy: { state: "skipped" as const, message: "Automatische Aktualisierung: keine Benachrichtigung gesendet." }
      }
      : await sendNotificationSummaries(notificationSettings, checks, analyzerUrl);

    const generatedAt = new Date().toISOString();
    const systemDashboard = createSystemDashboard(latestCcuMasterdata, latestCollector, parsed.data.ccuHost);
    await persistAnalysisHistory({
      generatedAt,
      summary: analysisSummary(checks),
      checks: checks.map((check) => ({
        id: check.id,
        title: check.title,
        status: check.status,
        summary: check.summary
      })),
      sources: {
        ccu: ccuSnapshot?.collectedAt,
        collector: latestCollector?.collectedAt,
        masterdata: latestCcuMasterdata?.receivedAt ?? latestCcuMasterdata?.collectedAt,
        sniffer: snifferSnapshot?.checkedAt
      }
    });

    response.json({
      generatedAt,
      sources: {
        ccu: ccuSnapshot?.collectedAt,
        collector: latestCollector?.collectedAt,
        masterdata: latestCcuMasterdata?.receivedAt ?? latestCcuMasterdata?.collectedAt,
        sniffer: snifferSnapshot?.checkedAt
      },
      checks,
      systemDashboard,
      notifications: {
        telegram: notificationResult.telegram,
        email: notificationResult.email,
        ntfy: notificationResult.ntfy
      }
    });
  } catch (error) {
    console.error("Analyse Fehler:", error);
    response.status(500).json({
      error: "Interner Serverfehler bei der Analyse",
      message: error instanceof Error ? error.message : "Ein unbekannter Fehler ist aufgetreten."
    });
  }
});

app.post("/api/collector", async (request, response) => {
  const parsed = collectorSchema.safeParse(request.body);

  if (!parsed.success) {
    console.warn("Ungültige Collector-Daten", JSON.stringify(parsed.error.issues));
    response.status(400).json({
      error: "Ungültige Collector-Daten",
      hint: "Bitte aktualisiere das CCU Add-on und warte den nächsten Lauf ab.",
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message
      }))
    });
    return;
  }

  if (!(await isAcceptedCollectorToken(parsed.data.token))) {
    response.status(401).json({ error: "Collector-Token ist ungültig." });
    return;
  }

  const decodedLogs = decodeBase64Lines(parsed.data.logsBase64);
  const decodedHmipLogs = decodeBase64Lines(parsed.data.hmipLogsBase64);
  const decodedHmipRoutingLogs = decodeBase64Lines(parsed.data.hmipRoutingLogsBase64);
  const decodedHmipRoutingConfig = decodeBase64Lines(parsed.data.hmipRoutingConfigBase64);
  const decodedDeviceFirmware = decodeBase64Lines(parsed.data.deviceFirmwareBase64);
  const decodedRadioGateways = decodeBase64Lines(parsed.data.radioGatewaysBase64);
  const decodedAddons = decodeBase64Lines(parsed.data.addonsBase64);
  const collectorAddons = parsed.data.addons ?? parseCollectorAddons(decodedAddons);
  const decodedConnections = decodeBase64Lines(parsed.data.network?.connectionsBase64);
  const {
    logsBase64: _logsBase64,
    hmipLogsBase64: _hmipLogsBase64,
    hmipRoutingLogsBase64: _hmipRoutingLogsBase64,
    hmipRoutingConfigBase64: _hmipRoutingConfigBase64,
    deviceFirmwareBase64: _deviceFirmwareBase64,
    radioGatewaysBase64: _radioGatewaysBase64,
    addonsBase64: _addonsBase64,
    network: encodedNetwork,
    ...collectorData
  } = parsed.data;
  const { connectionsBase64: _connectionsBase64, ...network } = encodedNetwork ?? {};

  latestCollector = {
    ...collectorData,
    logs: parsed.data.logs ?? decodedLogs,
    hmipLogs: parsed.data.hmipLogs ?? decodedHmipLogs,
    hmipRoutingLogs: parsed.data.hmipRoutingLogs ?? decodedHmipRoutingLogs,
    hmipRoutingConfig: parsed.data.hmipRoutingConfig ?? decodedHmipRoutingConfig,
    deviceFirmware: parsed.data.deviceFirmware ?? decodedDeviceFirmware,
    radioGateways: parsed.data.radioGateways ?? decodedRadioGateways,
    addons: collectorAddons,
    network: encodedNetwork
      ? {
          ...network,
          connections: encodedNetwork.connections ?? decodedConnections
        }
      : undefined,
    collectedAt: parsed.data.collectedAt ?? new Date().toISOString()
  };
  await persistCollector(latestCollector);

  response.json({ ok: true, receivedAt: new Date().toISOString() });
});

app.get("/api/collector/latest", (_request, response) => {
  const age = dataAgeStatus(latestCollector?.collectedAt, 3);
  response.json({
    available: Boolean(latestCollector),
    state: age.state,
    ageMinutes: age.ageMinutes,
    collectedAt: latestCollector?.collectedAt,
    host: latestCollector?.host,
    logs: latestCollector?.logs?.length ?? 0,
    hmipLogs: latestCollector?.hmipLogs?.length ?? 0,
    connections: latestCollector?.network?.connections?.length ?? 0
  });
});

app.get("/api/routing/status", async (_request, response) => {
  const database = await readLocalDatabase(localDatabaseFile);
  const setup = database.setupDefaults ?? {};
  const age = dataAgeStatus(latestCollector?.collectedAt, 3);
  const hmipLogs = latestCollector?.hmipLogs ?? [];

  response.json({
    enabled: Boolean(setup.hmipRoutingEnabled),
    logLevelConfirmed: Boolean(setup.hmipRoutingLogLevelSet),
    restartConfirmed: Boolean(setup.hmipRoutingRestarted),
    collectorState: age.state,
    collectorAgeMinutes: age.ageMinutes,
    collectedAt: latestCollector?.collectedAt,
    host: latestCollector?.host,
    hmipLogLines: hmipLogs.length,
    hmipLogReceived: age.state === "fresh" && hmipLogs.length > 0,
    sample: hmipLogs.slice(-5)
  });
});

app.get("/api/routing/topology", (_request, response) => {
  const age = dataAgeStatus(latestCollector?.collectedAt, 3);
  const currentLogs = age.state === "fresh"
    ? [
        ...(latestCollector?.hmipRoutingConfig ?? []),
        ...(latestCollector?.hmipRoutingLogs ?? []),
        ...(latestCollector?.hmipLogs ?? [])
      ]
    : [];
  response.json(buildRoutingTopology(
    latestCcuMasterdata,
    currentLogs,
    latestCollector?.host,
    latestCollector?.collectedAt,
    latestSnifferSnapshot?.devices ?? [],
    latestCcuSnapshot?.devices ?? [],
    parseRadioGateways(latestCollector?.radioGateways ?? [])
  ));
});

function deviceReport() {
  const snapshot = latestCcuSnapshot;
  const at = Date.parse(snapshot?.collectedAt ?? "");
  const logs = (latestCollector?.logs ?? []).filter(line => !isBenignLogLine(line) && isIssueLine(line))
    .map(line => ({ line, tokens: new Set(line.toUpperCase().split(/[^A-Z0-9_-]+/)) }));
  return (snapshot?.devices ?? []).map(device => {
    const id = serial(device.address);
    const radio = latestSnifferSnapshot?.devices.find(d => id && serial(d.serial || d.address) === id);
    const { points, events, delta } = deviceHistory.read(device, at);
    const issues = logs.filter(entry => id && entry.tokens.has(id)).slice(-12).map(entry => entry.line);
    return { ...device, id, points, events, delta, issues, radio };
  });
}

app.get("/api/devices/directory", (_req, res) => {
  preventHttpCaching(res);
  res.json((latestCcuSnapshot?.devices ?? []).map(({address,name,type,unreachable,lowBattery}) =>
    ({id:serial(address),name,type,unreachable,lowBattery})));
});

app.get("/api/devices", (req, res) => {
  preventHttpCaching(res);
  const rows = deviceReport();
  const devices = rows.map(({ points, ...row }) => ({
    ...row, points: row.id === req.query.id ? points : points.slice(-1)
  }));
  res.json({ devices, at: latestCcuSnapshot?.collectedAt, logsAt: latestCollector?.collectedAt, error: deviceHistory.error });
});

app.post("/api/devices/diagnose", async (req, res) => {
  const row = deviceReport().find(d => d.id && d.id === req.body?.id);
  if (!row) return res.status(404).json({ error: "Gerät nicht gefunden." });
  const logs = [
    ...row.issues,
    "Logauszug vom " + (latestCollector?.collectedAt ?? "unbekannt"),
    ...row.events.slice(0, 12).map(e => new Date(e.at).toISOString() + " " + e.message),
    "CCU-Messung " + JSON.stringify({
      id: row.id, type: row.type, current: row.points.at(-1), delta24hDb: row.delta,
      radio: row.radio && { telegrams: row.radio.telegrams, dutyCycle: row.radio.dutyCycle, avgRssi: row.radio.avgRssi, checkedAt: row.radio.lastSeen }
    })
  ];
  const result = await createAiLogAnalysis(mergeNotificationSettings(persistedNotificationSettings),
    { logs, collectedAt: latestCcuSnapshot?.collectedAt }, "full", undefined, true);
  if (!result) return res.status(400).json({ error: "Bitte zuerst KI in den Einstellungen aktivieren." });
  res.json(result);
});

app.get("/api/logs/latest", async (_request, response) => {
  preventHttpCaching(response);
  const age = dataAgeStatus(latestCollector?.collectedAt, 3);
  const runtimeVersion = await getRuntimeAppVersion();
  response.json({
    available: Boolean(latestCollector?.logs?.length),
    collectorAvailable: Boolean(latestCollector),
    collectorState: age.state,
    collectorAgeMinutes: age.ageMinutes,
    analyzerVersion: runtimeVersion,
    processVersion: appVersion,
    servedAt: new Date().toISOString(),
    collectedAt: latestCollector?.collectedAt,
    host: latestCollector?.host,
    logs: latestCollector?.logs ?? []
  });
});

app.post("/api/logs/analyze-ai", async (request, response) => {
  const parsed = aiLogAnalysisSchema.safeParse(request.body ?? {});
  if (!parsed.success) {
    response.status(400).json({ error: "Ungültiger KI-Analysemodus", issues: parsed.error.issues });
    return;
  }

  const notificationSettings = mergeNotificationSettings(persistedNotificationSettings);
  const aiLogAnalysis = await createAiLogAnalysis(notificationSettings, latestCollector, parsed.data.mode, {
    devices: [
      ...(latestCcuMasterdata?.devices ?? []),
      ...(latestCcuSnapshot?.devices ?? []),
      ...(latestCcuMasterdata?.askSinDevList?.devices ?? []).map(({ name, serial }) => ({ name, serial }))
    ]
  });

  if (!aiLogAnalysis) {
    response.status(400).json({
      error: "KI-Loganalyse nicht möglich",
      message: latestCollector?.logs?.length
        ? "KI ist nicht aktiviert oder API-Key fehlt."
        : "Es liegen noch keine Logzeilen vor."
    });
    return;
  }

  response.json(aiLogAnalysis);
});

app.get("/api/ccu-masterdata/latest", (_request, response) => {
  response.json({
    available: Boolean(latestCcuMasterdata),
    collectedAt: latestCcuMasterdata?.collectedAt,
    receivedAt: latestCcuMasterdata?.receivedAt,
    deviceCount: latestCcuMasterdata?.deviceCount ?? latestCcuMasterdata?.devices?.length ?? 0,
    systemAvailable: Boolean(latestCcuMasterdata?.system || latestCcuMasterdata?.backups),
    askSinDevListAvailable: Boolean(latestCcuMasterdata?.askSinDevList?.devices?.length),
    askSinDevListCount: latestCcuMasterdata?.askSinDevList?.devices?.length ?? 0
  });
});

app.get("/api/settings/notifications", (_request, response) => {
  response.json(mergeNotificationSettings(persistedNotificationSettings));
});

app.post("/api/settings/backup", async (request, response) => {
  const parsed = configurationBackupSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "Das Backup-Passwort muss mindestens 8 Zeichen haben." });
    return;
  }
  const database = await readLocalDatabase(localDatabaseFile);
  response.json(createConfigurationBackup({
    setupDefaults: database.setupDefaults,
    notificationSettings: mergeNotificationSettings(database.notificationSettings)
  }, parsed.data.passphrase));
});

app.post("/api/settings/restore", async (request, response) => {
  const parsed = configurationRestoreSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "Ungültige oder unvollständige Backup-Datei." });
    return;
  }
  try {
    const restored = restoreConfigurationBackup(parsed.data.backup, parsed.data.passphrase);
    const setupResult = setupDefaultsSchema.safeParse(restored.setupDefaults ?? {});
    const notificationResult = notificationSettingsSchema.safeParse(restored.notificationSettings ?? {});
    if (!setupResult.success || !notificationResult.success) {
      response.status(400).json({ error: "Das Backup enthält keine gültige Analyzer-Konfiguration." });
      return;
    }
    persistedNotificationSettings = mergeNotificationSettings(notificationResult.data);
    await updateLocalDatabase(localDatabaseFile, (database) => ({
      ...database,
      setupDefaults: setupResult.data,
      notificationSettings: persistedNotificationSettings
    }));
    response.json({
      ok: true,
      setupDefaults: setupResult.data,
      notificationSettings: persistedNotificationSettings
    });
  } catch {
    response.status(400).json({ error: "Backup konnte nicht entschlüsselt werden. Prüfe Datei und Passwort." });
  }
});

app.get("/api/system/update-status", async (_request, response) => {
  preventHttpCaching(response);
  const runtimeVersion = await getRuntimeAppVersion();
  const releaseCheck = await checkRepositoryRelease(runtimeVersion);
  const sourceLabel = releaseCheck.source === "tag" ? "Tag" : releaseCheck.source === "main" ? "main" : "Release";
  response.json({
    state: releaseCheck.error ? "unknown" : releaseCheck.available ? "update" : "current",
    label: releaseCheck.error ? "Update-Check nicht möglich" : releaseCheck.available ? "Update verfügbar" : "Aktuell",
    detail: releaseCheck.error
      ? `${releaseCheck.error} Die App funktioniert trotzdem.`
      : releaseCheck.available
        ? `Installiert: ${releaseCheck.currentVersion}. Neu auf GitHub (${sourceLabel}): ${releaseCheck.latestVersion}.`
        : releaseCheck.latestVersion
          ? `Installierte Version ${releaseCheck.currentVersion} ist aktuell (${sourceLabel} geprüft).`
          : `Installierte Version ${releaseCheck.currentVersion}. Keine neuere Version auf GitHub gefunden.`,
    url: releaseCheck.url ?? "https://github.com/Schello805/Homematic-Analyzer",
    checkedAt: releaseCheck.checkedAt
  });
});

app.get("/api/system/central-update-status", async (_request, response) => {
  preventHttpCaching(response);
  const installedVersion = firstNonBlankString(
    latestCcuSnapshot?.centralVersion,
    centralVersionFromSystem(latestCollector?.system),
    centralVersionFromSystem(latestCcuMasterdata?.system)
  );
  const product = firstNonBlankString(
    latestCcuSnapshot?.centralProduct,
    centralProductFromSystem(latestCollector?.system),
    centralProductFromSystem(latestCcuMasterdata?.system)
  );

  if (!isOpenCcuFamilyProduct(product) && !isOfficialCcu3Product(product)) {
    response.json({
      state: "unknown",
      label: "Zentralen-Update nicht geprüft",
      detail: `${product ?? "Die erkannte Zentralensoftware"} konnte keiner unterstützten Updatequelle zugeordnet werden.`,
      url: "https://homematic-ip.com/de/downloads"
    });
    return;
  }

  const releaseCheck = isOfficialCcu3Product(product)
    ? await checkOfficialCcu3Release(installedVersion, product)
    : await checkOpenCcuRelease(installedVersion, product);
  response.json({
    state: releaseCheck.error || !releaseCheck.installedVersion
      ? "unknown"
      : releaseCheck.available
        ? "update"
        : "current",
    label: releaseCheck.available
      ? `${releaseCheck.source === "ccu3" ? "CCU3" : "OpenCCU"}-Update verfügbar`
      : releaseCheck.error
        ? "Zentralen-Check nicht möglich"
        : !releaseCheck.installedVersion
          ? "Zentralenversion wird ermittelt"
          : "Zentrale aktuell",
    detail: releaseCheck.error
      ? releaseCheck.error
      : !releaseCheck.installedVersion
        ? `Verfügbar: ${releaseCheck.latestVersion ?? "unbekannt"}. Der Collector liefert die installierte Version mit dem nächsten Lauf.`
        : releaseCheck.available
          ? `Installiert: ${releaseCheck.installedVersion}. Neu: ${releaseCheck.latestVersion}. Vor dem Update ein Backup erstellen.`
          : `Installiert: ${releaseCheck.installedVersion}. Kein neuerer ${releaseCheck.source === "ccu3" ? "CCU3" : "OpenCCU"}-Stand gefunden.`,
    url: releaseCheck.url
  });
});

app.get("/api/system/addon-update-status", async (_request, response) => {
  preventHttpCaching(response);
  const installedAddons = [
    ...(latestCcuSnapshot?.addons ?? []),
    ...(latestCollector?.addons ?? []),
    ...(latestCcuMasterdata?.addons ?? [])
  ].reduce<Array<{ name: string; version: string }>>((acc, item) => {
    if (!acc.some((existing) => existing.name.toLowerCase() === item.name.toLowerCase())) {
      acc.push(item);
    }
    return acc;
  }, []);

  if (installedAddons.length === 0) {
    response.json([]);
    return;
  }

  const results = await checkKnownAddonUpdates(installedAddons);
  response.json(
    results.map((check) => ({
      name: check.name,
      state: check.error || !check.installedVersion
        ? "unknown"
        : check.available
          ? "update"
          : "current",
      label: check.available
        ? `${check.name}-Update verfügbar`
        : check.error
          ? `${check.name}-Check fehlgeschlagen`
          : `${check.name} aktuell`,
      detail: check.error
        ? check.error
        : check.available
          ? `Installiert: ${check.installedVersion}. Neu: ${check.latestVersion}.`
          : `Installiert: ${check.installedVersion}. Kein neuerer Stand auf GitHub gefunden.`,
      url: check.url
    }))
  );
});

app.get("/api/system/update-run", async (_request, response) => {
  preventHttpCaching(response);
  console.log("[Homematic Analyzer][Update] status requested");
  response.json(await createUpdateRunStatus());
});

app.post("/api/settings/notifications", async (request, response) => {
  const parsed = notificationSettingsSchema.safeParse(request.body);

  if (!parsed.success) {
    response.status(400).json({ error: "Ungültige Benachrichtigungs-Settings", issues: parsed.error.issues });
    return;
  }

  await persistNotificationSettings(parsed.data);
  response.json({ ok: true, settings: persistedNotificationSettings });
});

app.post("/api/settings/notifications/test", async (request, response) => {
  const parsed = notificationTestSchema.safeParse(request.body);

  if (!parsed.success) {
    response.status(400).json({ error: "Ungültiger Benachrichtigungstest", issues: parsed.error.issues });
    return;
  }

  const settings = mergeNotificationSettings(parsed.data.settings ?? persistedNotificationSettings);
  const result = await sendTestNotification(parsed.data.channel, settings, analyzerUrlFromRequest(request));
  response.json(result);
});

app.post("/api/system/update", async (request, response) => {
  const forceRebuild = request.query.force === "1" || request.query.force === "true";
  console.log("[Homematic Analyzer][Update] start requested", {
    root,
    updateLogFile,
    alreadyRunning: updateRun.running,
    forceRebuild
  });

  if (updateRun.running) {
    console.warn("[Homematic Analyzer][Update] start rejected because update is already running");
    response.status(409).json({
      ok: false,
      message: "Ein Update läuft bereits.",
      status: await createUpdateRunStatus()
    });
    return;
  }

  try {
    const updateScript = join(root, "scripts", "install", "update-local.sh");
    await readFile(updateScript, "utf8");
    await mkdir(dataDir, { recursive: true });
    await writeFile(updateLogFile, [
      `[${new Date().toISOString()}] ${forceRebuild ? "Frontend-Reparatur" : "Update"} per Footer gestartet`,
      `[INFO] Root: ${root}`,
      `[INFO] Script: ${updateScript}`,
      `[INFO] Node PID: ${process.pid}`,
      forceRebuild ? "[INFO] Force-Rebuild: ja" : "[INFO] Force-Rebuild: nein",
      ""
    ].join("\n"));
    updateRun = {
      running: true,
      startedAt: new Date().toISOString()
    };

    const child = spawn("bash", [updateScript], {
      cwd: root,
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        ANALYZER_PID: String(process.pid),
        UPDATE_LOG_FILE: updateLogFile,
        FORCE_REBUILD: forceRebuild ? "1" : "0"
      }
    });

    child.on("exit", (code) => {
      console.log("[Homematic Analyzer][Update] child exited", { code });
      updateRun = {
        ...updateRun,
        running: false,
        finishedAt: new Date().toISOString(),
        exitCode: code
      };
    });

    child.on("error", (error) => {
      console.error("[Homematic Analyzer][Update] child error", error);
      updateRun = {
        ...updateRun,
        running: false,
        finishedAt: new Date().toISOString(),
        error: error.message
      };
    });

    child.unref();

    console.log("[Homematic Analyzer][Update] child started", {
      pid: child.pid,
      script: updateScript,
      log: updateLogFile
    });

    response.json({
      ok: true,
      message: forceRebuild
        ? "Frontend-Reparatur wurde gestartet. Die App baut das aktuelle Frontend neu und startet danach kurz neu."
        : "Update wurde gestartet. Der Analyzer lädt GitHub-Änderungen, baut neu und startet danach neu.",
      log: ".data/update.log",
      fallbackCommand: "sudo bash /opt/homematic-analyzer/scripts/install/install-linux.sh"
    });
  } catch (error) {
    console.error("[Homematic Analyzer][Update] start failed", error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    updateRun = {
      running: false,
      finishedAt: new Date().toISOString(),
      error: errorMessage
    };
    response.status(500).json({
      ok: false,
      message: "Update konnte nicht gestartet werden.",
      error: errorMessage,
      hint: "Der Analyzer-Prozess konnte das lokale Update-Script nicht starten. Häufige Ursachen sind Dateirechte in /opt/homematic-analyzer, fehlendes bash oder ein nicht beschreibbares .data-Verzeichnis.",
      log: ".data/update.log",
      fallbackCommand: "sudo bash /opt/homematic-analyzer/scripts/install/install-linux.sh"
    });
  }
});

app.get("/api/collector/script", async (request, response) => {
  const analyzerUrl = String(request.query.url ?? `http://127.0.0.1:${port}`);
  const token = String(request.query.token ?? "") || await getInstallationCollectorToken();
  const mode = String(request.query.mode ?? "once");
  const interval = String(request.query.interval ?? "daily");
  const onceParams = new URLSearchParams({
    url: analyzerUrl,
    token,
    mode: "once",
    interval
  });
  const collectorScriptUrl = `${analyzerUrl}/api/collector/script?${onceParams.toString()}`;
  const scriptPath = join(root, "scripts", "system-snapshot-collector.sh");
  const script = await readFile(scriptPath, "utf8");

  response.type("text/plain").send(
    script
      .replaceAll("__ANALYZER_URL__", analyzerUrl)
      .replaceAll("__ANALYZER_TOKEN__", token)
      .replaceAll("__COLLECTOR_MODE__", mode)
      .replaceAll("__COLLECTOR_INTERVAL__", interval)
      .replaceAll("__COLLECTOR_SCRIPT_URL__", collectorScriptUrl)
  );
});

app.get(["/api/backup/script", "/api/api/backup/script"], async (_request, response) => {
  try {
    const script = await readFile(join(root, "scripts", "ccu", "makeBackup.sh"), "utf8");
    response.setHeader("Content-Type", "text/x-shellscript; charset=utf-8");
    response.setHeader("Content-Disposition", "attachment; filename=makeBackup.sh");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.send(script);
  } catch (error) {
    response.status(500).json({
      error: "Backup-Skript konnte nicht geladen werden.",
      message: error instanceof Error ? error.message : String(error)
    });
  }
});

app.get(["/api/addon/download", "/api/api/addon/download"], async (request, response) => {
  try {
    const analyzerUrl = analyzerUrlFromDownloadRequest(request);
    const token = typeof request.query.token === "string" && request.query.token.trim()
      ? request.query.token.trim()
      : await getInstallationCollectorToken();
    const archive = await createHomematicAddonPackage(analyzerUrl, token);

    response.setHeader("Content-Type", "application/gzip");
    response.setHeader("Content-Disposition", `attachment; filename="homematic-analyzer-bridge-${appVersion}.tar.gz"`);
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.send(archive);
  } catch (error) {
    response.status(500).json({
      error: "Add-on konnte nicht erstellt werden.",
      message: error instanceof Error ? error.message : String(error),
      hint: "Bitte prüfe, ob das Systemprogramm tar verfügbar ist. Alternativ kann der Analyzer weiterhin ohne Add-on mit Live-Daten arbeiten."
    });
  }
});

app.get("/api/ccu-masterdata/script", async (request, response) => {
  const analyzerUrl = String(request.query.url ?? `http://127.0.0.1:${port}`);
  const token = String(request.query.token ?? "") || await getInstallationCollectorToken();
  const scriptPath = join(root, "scripts", "ccu", "daily-masterdata.rega");
  const script = await readFile(scriptPath, "utf8");

  response.type("text/plain").send(
    script
      .replaceAll("__ANALYZER_URL__", analyzerUrl)
      .replaceAll("__ANALYZER_TOKEN__", token)
  );
});

app.get("/api/asksin-devlist/script", async (request, response) => {
  const analyzerUrl = String(request.query.url ?? `http://127.0.0.1:${port}`);
  const token = String(request.query.token ?? "") || await getInstallationCollectorToken();
  const scriptPath = join(root, "scripts", "ccu", "asksin-devlist.rega");
  const script = await readFile(scriptPath, "utf8");

  response.type("text/plain").send(
    script
      .replaceAll("__ANALYZER_URL__", analyzerUrl)
      .replaceAll("__ANALYZER_TOKEN__", token)
  );
});

app.use(express.static(frontendDist, {
  setHeaders(response, filePath) {
    if (filePath.endsWith("index.html")) {
      response.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      return;
    }
    if (filePath.includes(`${sep}assets${sep}`)) {
      response.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    }
  }
}));

app.use((request, response, next) => {
  if (request.path.startsWith("/api")) {
    next();
    return;
  }

  response.set({
    "Cache-Control": "no-store, no-cache, must-revalidate",
    Pragma: "no-cache",
    Expires: "0"
  });
  response.sendFile(join(frontendDist, "index.html"));
});

await deviceHistory.load().catch(() => { deviceHistory.error = "Geräteverlauf konnte nicht geladen werden."; });
setInterval(() => void deviceHistory.prune().catch(() => { deviceHistory.error = "Bereinigung fehlgeschlagen."; }), hour);
await loadPersistedCcuMasterdata();
await loadPersistedCollector();
await loadPersistedCcuSnapshot();
await loadPersistedNotificationSettings();
await ensureLocalDatabaseEncryption(localDatabaseFile);

void runNotificationMonitor();
setInterval(() => void runNotificationMonitor(), 60 * 1000);

app.listen(port, () => {
  console.log(`Homematic Analyzer API läuft auf http://127.0.0.1:${port}`);
});
