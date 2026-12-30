import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildKarabinerConfig } from "./index";

export type IssueSeverity = "error" | "warning";

export interface StructureIssue {
  severity: IssueSeverity;
  path: string;
  message: string;
}

export interface KeyConflict {
  profile: string;
  scope: string;
  trigger: string;
  kind: "duplicate" | "shadowed";
  first: {
    rule: string;
    manipulatorIndex: number;
    description?: string;
  };
  second: {
    rule: string;
    manipulatorIndex: number;
    description?: string;
  };
}

export type AppTargetKind =
  | "open_app"
  | "open_bundle"
  | "applescript_app"
  | "frontmost_bundle_id"
  | "frontmost_file_path";

export interface BindingRef {
  profile: string;
  rule: string;
  shortcut: string;
  description?: string;
}

export interface AppTargetResult {
  kind: AppTargetKind;
  target: string;
  status: "installed" | "missing" | "skipped";
  resolvedPaths: string[];
  hint?: string;
  references: BindingRef[];
}

export type MachineSpecificKind =
  | "device_address"
  | "device_identifier"
  | "user_path"
  | "volume_path"
  | "local_url"
  | "custom_scheme";

export interface MachineSpecificItem {
  kind: MachineSpecificKind;
  value: string;
  location: string;
  note: string;
}

export interface DriftResult {
  checked: boolean;
  inSync: boolean;
  message?: string;
}

export interface VerificationReport {
  configPath: string;
  ok: boolean;
  exitCode: number;
  mode: {
    offline: boolean;
    appsRoots: string[];
    allowMissingApps: boolean;
    strictSync: boolean;
    checkDrift: boolean;
  };
  summary: {
    profiles: number;
    rules: number;
    manipulators: number;
    structureErrors: number;
    conflicts: number;
    appsTotal: number;
    appsInstalled: number;
    appsMissing: number;
    appsSkipped: number;
    machineSpecificCount: number;
    driftDetected: boolean;
  };
  drift: DriftResult;
  structureIssues: StructureIssue[];
  conflicts: KeyConflict[];
  appTargets: AppTargetResult[];
  machineSpecific: MachineSpecificItem[];
}

export interface VerifyOptions {
  configPath?: string;
  offline?: boolean;
  appsRoots?: string[];
  allowMissingApps?: boolean;
  strictSync?: boolean;
  checkDrift?: boolean;
  expectedConfig?: unknown;
}

export interface InstalledApp {
  appName: string;
  baseName: string;
  fullPath: string;
  bundleId?: string;
  displayName?: string;
  bundleName?: string;
  executable?: string;
}

interface ParsedCliOptions {
  configPath: string;
  configPathExplicit: boolean;
  json: boolean;
  offline: boolean;
  appsRoots: string[];
  allowMissingApps: boolean;
  strictSync: boolean;
  checkDrift?: boolean;
  help: boolean;
}

interface BindingRecord {
  primaryKey: string;
  mandatory: string[];
  optional: string[];
  triggerLabel: string;
  rule: string;
  manipulatorIndex: number;
  description?: string;
}

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
const MAX_APP_SCAN_DEPTH = 2;
const VALID_MANIPULATOR_TYPES = new Set(["basic", "mouse_motion_to_scroll"]);
const ACTION_KEYS = [
  "to",
  "to_if_alone",
  "to_if_held_down",
  "to_after_key_up",
  "to_delayed_action",
];
const STANDARD_APP_PREFIXES = [
  "/System/Volumes/Data/Applications/",
  "/Applications/",
  "/System/Applications/",
  "/System/Library/CoreServices/",
];
const STANDARD_WEB_PORTS = new Set(["", "80", "443"]);
const INTERNAL_TLDS = [
  ".local",
  ".rebrandy",
  ".internal",
  ".lan",
  ".home",
  ".corp",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      return undefined;
    }
    result.push(item);
  }
  return result;
}

export function getDefaultAppsRoots(): string[] {
  return [
    "/Applications",
    path.join(os.homedir(), "Applications"),
    "/System/Applications",
    "/System/Library/CoreServices",
  ];
}

function extractPlistString(xml: string, key: string): string | undefined {
  const pattern = new RegExp(
    `<key>${key}</key>\\s*<string>([^<]*)</string>`,
    "m",
  );
  const match = xml.match(pattern);
  return match?.[1]?.trim() || undefined;
}

function readInfoPlistMetadata(appPath: string): {
  bundleId?: string;
  displayName?: string;
  bundleName?: string;
  executable?: string;
} {
  const plistPath = path.join(appPath, "Contents", "Info.plist");
  if (!fs.existsSync(plistPath)) {
    return {};
  }

  let raw: Buffer;
  try {
    raw = fs.readFileSync(plistPath);
  } catch {
    return {};
  }

  const bplistMagic = "bplist00";
  let xmlText: string;
  if (raw.subarray(0, bplistMagic.length).toString("ascii") === bplistMagic) {
    // Only invoke read-only plutil stdout conversion for binary plists on macOS
    if (process.platform !== "darwin") {
      return {};
    }
    const converted = Bun.spawnSync(
      ["/usr/bin/plutil", "-convert", "xml1", "-o", "-", plistPath],
      { stdout: "pipe", stderr: "ignore" },
    );
    if (converted.exitCode !== 0) {
      return {};
    }
    xmlText = converted.stdout.toString("utf8");
  } else {
    xmlText = raw.toString("utf8");
  }

  return {
    bundleId: extractPlistString(xmlText, "CFBundleIdentifier"),
    displayName: extractPlistString(xmlText, "CFBundleDisplayName"),
    bundleName: extractPlistString(xmlText, "CFBundleName"),
    executable: extractPlistString(xmlText, "CFBundleExecutable"),
  };
}

export function scanInstalledApps(roots: string[]): InstalledApp[] {
  const apps: InstalledApp[] = [];
  const seenPaths = new Set<string>();
  const visitedRealDirs = new Set<string>();

  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_APP_SCAN_DEPTH || !fs.existsSync(dir)) {
      return;
    }

    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visitedRealDirs.has(realDir)) {
      return;
    }
    visitedRealDirs.add(realDir);

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.name.endsWith(".app")) {
        if (seenPaths.has(fullPath)) {
          continue;
        }
        let isAppDir = entry.isDirectory();
        if (!isAppDir && entry.isSymbolicLink()) {
          try {
            isAppDir = fs.statSync(fullPath).isDirectory();
          } catch {
            isAppDir = false;
          }
        }
        if (!isAppDir) {
          continue;
        }
        seenPaths.add(fullPath);
        const meta = readInfoPlistMetadata(fullPath);
        apps.push({
          appName: entry.name,
          baseName: entry.name.slice(0, -".app".length),
          fullPath,
          ...meta,
        });
      } else if (depth < MAX_APP_SCAN_DEPTH) {
        let isSubDir = entry.isDirectory();
        if (!isSubDir && entry.isSymbolicLink()) {
          try {
            isSubDir = fs.statSync(fullPath).isDirectory();
          } catch {
            isSubDir = false;
          }
        }
        if (isSubDir) {
          walk(fullPath, depth + 1);
        }
      }
    }
  };

  for (const root of roots) {
    walk(root, 0);
  }

  return apps;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (
        Array.isArray(item) &&
        (key === "bundle_identifiers" ||
          key === "file_paths" ||
          key === "keyboard_types" ||
          key === "identifiers" ||
          key === "input_sources")
      ) {
        sorted[key] = item
          .map((sub) => canonicalizeValue(sub))
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      } else {
        sorted[key] = canonicalizeValue(item);
      }
    }
    return sorted;
  }
  return value;
}

function canonicalizeConditions(conditions: unknown): {
  scopeKey: string;
  scopeLabel: string;
} {
  if (!Array.isArray(conditions) || conditions.length === 0) {
    return { scopeKey: "[]", scopeLabel: "global" };
  }

  const normalized = conditions
    .map((cond) => canonicalizeValue(cond))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

  const activeSublayers: string[] = [];
  let hasHyper = false;
  let hasOnlyHyperGuards = true;
  const extraParts: string[] = [];

  for (const cond of normalized) {
    if (!isRecord(cond)) {
      hasOnlyHyperGuards = false;
      continue;
    }
    const type = asString(cond["type"]) ?? "unknown";
    if (type === "variable_if") {
      const name = String(cond["name"] ?? "");
      const value = cond["value"];
      if (name === "hyper" && value === 1) {
        hasHyper = true;
        continue;
      }
      if (name.startsWith("hyper_sublayer_") && value === 1) {
        activeSublayers.push(name.slice("hyper_sublayer_".length));
        continue;
      }
      if (name.startsWith("hyper_sublayer_") && value === 0) {
        continue;
      }
      hasOnlyHyperGuards = false;
      extraParts.push(`${name}=${String(value)}`);
    } else if (
      type === "frontmost_application_if" ||
      type === "frontmost_application_unless"
    ) {
      hasOnlyHyperGuards = false;
      const bundles = asStringArray(cond["bundle_identifiers"]) ?? [];
      const paths = asStringArray(cond["file_paths"]) ?? [];
      const label = [...bundles, ...paths].join(", ");
      extraParts.push(`${type}(${label})`);
    } else if (type.startsWith("device_")) {
      hasOnlyHyperGuards = false;
      const ids = Array.isArray(cond["identifiers"]) ? cond["identifiers"] : [];
      extraParts.push(`${type}(${JSON.stringify(ids)})`);
    } else {
      hasOnlyHyperGuards = false;
      extraParts.push(type);
    }
  }

  let scopeLabel: string;
  if (activeSublayers.length > 0) {
    const base = `sublayer:${activeSublayers.join("+")}`;
    scopeLabel =
      extraParts.length > 0 ? `${base} [${extraParts.join("; ")}]` : base;
  } else if (hasHyper && hasOnlyHyperGuards) {
    scopeLabel = "hyper";
  } else if (extraParts.length > 0) {
    scopeLabel = hasHyper
      ? `hyper [${extraParts.join("; ")}]`
      : extraParts.join("; ");
  } else {
    scopeLabel = "global";
  }

  return {
    scopeKey: JSON.stringify(normalized),
    scopeLabel,
  };
}

function extractTrigger(from: Record<string, unknown>): {
  primaryKey: string;
  mandatory: string[];
  optional: string[];
  triggerLabel: string;
} | null {
  let primaryKey: string | undefined;
  let baseLabel: string | undefined;

  if (typeof from["key_code"] === "string") {
    primaryKey = `key_code:${from["key_code"]}`;
    baseLabel = from["key_code"];
  } else if (typeof from["consumer_key_code"] === "string") {
    primaryKey = `consumer_key_code:${from["consumer_key_code"]}`;
    baseLabel = from["consumer_key_code"];
  } else if (typeof from["pointing_button"] === "string") {
    primaryKey = `pointing_button:${from["pointing_button"]}`;
    baseLabel = from["pointing_button"];
  } else if (
    Array.isArray(from["simultaneous"]) &&
    from["simultaneous"].length > 0
  ) {
    const keys = from["simultaneous"].map((item) =>
      isRecord(item)
        ? (asString(item["key_code"]) ??
          asString(item["consumer_key_code"]) ??
          asString(item["pointing_button"]) ??
          "?")
        : "?",
    );
    const options = isRecord(from["simultaneous_options"])
      ? from["simultaneous_options"]
      : undefined;
    const order = asString(options?.["key_down_order"]);
    const orderedKeys =
      order === "strict" || order === "strict_inverse"
        ? keys
        : [...keys].sort();
    primaryKey = `simultaneous:${orderedKeys.join("+")}`;
    baseLabel = `simultaneous(${orderedKeys.join("+")})`;
  } else if (typeof from["any"] === "string") {
    primaryKey = `any:${from["any"]}`;
    baseLabel = `any:${from["any"]}`;
  }

  if (!primaryKey || !baseLabel) {
    return null;
  }

  const modifiers = isRecord(from["modifiers"]) ? from["modifiers"] : undefined;
  const mandatory = Array.from(
    new Set(asStringArray(modifiers?.["mandatory"]) ?? []),
  ).sort();
  const optional = Array.from(
    new Set(asStringArray(modifiers?.["optional"]) ?? []),
  ).sort();

  const triggerLabel =
    mandatory.length > 0 ? `${mandatory.join("+")}+${baseLabel}` : baseLabel;

  return { primaryKey, mandatory, optional, triggerLabel };
}

function formatShortcutLabel(scopeLabel: string, triggerLabel: string): string {
  if (scopeLabel.startsWith("sublayer:")) {
    const sublayer = scopeLabel.slice("sublayer:".length);
    return `Hyper + ${sublayer} -> ${triggerLabel}`;
  }
  if (scopeLabel === "hyper") {
    return `Hyper + ${triggerLabel}`;
  }
  if (scopeLabel === "global") {
    return triggerLabel;
  }
  return `${triggerLabel} (${scopeLabel})`;
}

function collectShellCommands(manipulator: Record<string, unknown>): string[] {
  const commands: string[] = [];
  const inspectActions = (actions: unknown): void => {
    if (!Array.isArray(actions)) {
      return;
    }
    for (const action of actions) {
      if (isRecord(action) && typeof action["shell_command"] === "string") {
        commands.push(action["shell_command"]);
      }
    }
  };

  inspectActions(manipulator["to"]);
  inspectActions(manipulator["to_if_alone"]);
  inspectActions(manipulator["to_if_held_down"]);
  inspectActions(manipulator["to_after_key_up"]);

  const delayed = manipulator["to_delayed_action"];
  if (isRecord(delayed)) {
    inspectActions(delayed["to_if_invoked"]);
    inspectActions(delayed["to_if_canceled"]);
  }

  return commands;
}

function unescapeShellToken(value: string): string {
  return value.replace(/\\(.)/g, "$1");
}

function extractShellAppTargets(command: string): Array<{
  kind: AppTargetKind;
  target: string;
}> {
  const found: Array<{ kind: AppTargetKind; target: string }> = [];

  const openAppRegex =
    /(?:^|[;&|(\s])(?:\/usr\/bin\/)?open\b[^;&|\n]*?\s-[a-zA-Z]*a\s+(?:'([^']+)'|"((?:\\.|[^"\\])+)"|((?:\\.|[^\s;&|'"`])+))/g;
  for (const match of command.matchAll(openAppRegex)) {
    const rawTarget =
      match[1] ??
      (match[2] !== undefined ? unescapeShellToken(match[2]) : undefined) ??
      (match[3] !== undefined ? unescapeShellToken(match[3]) : undefined);
    if (rawTarget) {
      found.push({ kind: "open_app", target: rawTarget.trim() });
    }
  }

  const openBundleRegex =
    /(?:^|[;&|(\s])(?:\/usr\/bin\/)?open\b[^;&|\n]*?\s-[a-zA-Z]*b\s+(?:'([^']+)'|"((?:\\.|[^"\\])+)"|((?:\\.|[^\s;&|'"`])+))/g;
  for (const match of command.matchAll(openBundleRegex)) {
    const rawTarget =
      match[1] ??
      (match[2] !== undefined ? unescapeShellToken(match[2]) : undefined) ??
      (match[3] !== undefined ? unescapeShellToken(match[3]) : undefined);
    if (rawTarget) {
      found.push({ kind: "open_bundle", target: rawTarget.trim() });
    }
  }

  // Handle both unescaped "..." and shell-escaped \"...\" without consuming the closing \"
  const appleScriptBundleRegex =
    /\btell\s+application\s+id\s+(?:\\"((?:\\[^"]|[^"\\])+)\\"|"(?:((?:\\.|[^"\\])+))")/gi;
  for (const match of command.matchAll(appleScriptBundleRegex)) {
    const rawTarget = match[1] ?? match[2];
    if (rawTarget) {
      found.push({
        kind: "open_bundle",
        target: unescapeShellToken(rawTarget).trim(),
      });
    }
  }

  const appleScriptAppRegex =
    /\btell\s+application\s+(?:\\"((?:\\[^"]|[^"\\])+)\\"|"(?:((?:\\.|[^"\\])+))")/gi;
  for (const match of command.matchAll(appleScriptAppRegex)) {
    const rawTarget = match[1] ?? match[2];
    if (rawTarget) {
      found.push({
        kind: "applescript_app",
        target: unescapeShellToken(rawTarget).trim(),
      });
    }
  }

  return found;
}

function extractShellMachineSpecific(
  command: string,
  location: string,
): MachineSpecificItem[] {
  const items: MachineSpecificItem[] = [];

  const userPathRegex =
    /'(\/Users\/[^']+)'|"(\/Users\/[^"]+)"|(\/Users\/[^/\s'"`;|&)]+(?:\/[^\s'"`;|&)]*)?)/g;
  for (const match of command.matchAll(userPathRegex)) {
    const value = match[1] ?? match[2] ?? match[3];
    if (value) {
      items.push({
        kind: "user_path",
        value,
        location,
        note: "Hardcoded user home path; update if the macOS username differs on another machine.",
      });
    }
  }

  const volumePathRegex =
    /'(\/System\/Volumes\/Data\/[^']+)'|"(\/System\/Volumes\/Data\/[^"]+)"|(\/System\/Volumes\/Data\/[^\s'"`;|&)]+)/g;
  for (const match of command.matchAll(volumePathRegex)) {
    const value = match[1] ?? match[2] ?? match[3];
    if (value) {
      items.push({
        kind: "volume_path",
        value,
        location,
        note: "Hardcoded APFS Data volume path; prefer /Applications/... or app name.",
      });
    }
  }

  const urlRegex = /\b([a-zA-Z][a-zA-Z0-9+.-]*):\/\/[^\s'"`})$;|\n]+/g;
  for (const match of command.matchAll(urlRegex)) {
    const rawUrl = match[0];
    const scheme = match[1]?.toLowerCase() ?? "";
    if (!rawUrl || !scheme) {
      continue;
    }
    const fullUrl = rawUrl.replace(/&+$/, "").replace(/[?&][^=&]*=$/, "");

    if (scheme !== "http" && scheme !== "https") {
      items.push({
        kind: "custom_scheme",
        value: fullUrl,
        location,
        note: `Custom URL scheme (${scheme}://) requires the matching handler app/extension on each machine.`,
      });
      continue;
    }

    try {
      const parsed = new URL(fullUrl);
      const host = parsed.hostname.toLowerCase();
      const isLocalHost =
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "::1" ||
        !host.includes(".") ||
        INTERNAL_TLDS.some((suffix) => host.endsWith(suffix));
      const hasCustomPort = !STANDARD_WEB_PORTS.has(parsed.port);

      if (isLocalHost || hasCustomPort) {
        items.push({
          kind: "local_url",
          value: fullUrl,
          location,
          note: "Local or private-network URL; verify local dev server, VPN, or DNS/hosts setup on the target machine.",
        });
      }
    } catch {
      // Ignore unparseable URL templates (e.g. with shell interpolation)
    }
  }

  return items;
}

function expandHomePath(rawPath: string): string {
  if (rawPath.startsWith("~/")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  if (rawPath.startsWith("$HOME/")) {
    return path.join(os.homedir(), rawPath.slice("$HOME/".length));
  }
  if (rawPath.startsWith("${HOME}/")) {
    return path.join(os.homedir(), rawPath.slice("${HOME}/".length));
  }
  return rawPath;
}

function normalizeAppFilename(rawTarget: string): string {
  const trimmed = rawTarget.replace(/\/+$/, "");
  return trimmed.toLowerCase().endsWith(".app") ? trimmed : `${trimmed}.app`;
}

function mapAbsoluteAppPathToCustomRoots(
  absoluteTarget: string,
  appsRoots: string[],
): string[] {
  const normalizedTarget = normalizeAppFilename(absoluteTarget);
  const candidates: string[] = [];

  for (const root of appsRoots) {
    const resolvedRoot = path.resolve(root);
    const resolvedTarget = path.resolve(normalizedTarget);
    if (
      resolvedTarget === resolvedRoot ||
      resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)
    ) {
      candidates.push(resolvedTarget);
    }
  }

  let relativeInsideApps: string | undefined;
  for (const prefix of STANDARD_APP_PREFIXES) {
    if (normalizedTarget.startsWith(prefix)) {
      relativeInsideApps = normalizedTarget.slice(prefix.length);
      break;
    }
  }
  if (!relativeInsideApps) {
    const homeAppsPrefix = `${path.join(os.homedir(), "Applications")}${path.sep}`;
    if (normalizedTarget.startsWith(homeAppsPrefix)) {
      relativeInsideApps = normalizedTarget.slice(homeAppsPrefix.length);
    }
  }
  if (!relativeInsideApps) {
    const userAppsMatch = normalizedTarget.match(
      /^\/Users\/[^/]+\/Applications\/(.+)$/,
    );
    if (userAppsMatch?.[1]) {
      relativeInsideApps = userAppsMatch[1];
    }
  }

  if (relativeInsideApps) {
    for (const root of appsRoots) {
      candidates.push(path.join(root, relativeInsideApps));
    }
  }

  return candidates;
}

function resolveAppTarget(
  kind: AppTargetKind,
  target: string,
  installedApps: InstalledApp[],
  customAppsRoots: boolean,
  appsRoots: string[],
): { status: "installed" | "missing"; resolvedPaths: string[]; hint?: string } {
  if (kind === "open_app" || kind === "applescript_app") {
    const trimmed = expandHomePath(target.replace(/\/+$/, ""));
    if (trimmed.startsWith("/")) {
      const normalizedPath = normalizeAppFilename(trimmed);
      if (customAppsRoots) {
        const candidates = mapAbsoluteAppPathToCustomRoots(trimmed, appsRoots);
        const existing = candidates.filter((candidate) =>
          fs.existsSync(candidate),
        );
        if (existing.length > 0) {
          return { status: "installed", resolvedPaths: existing };
        }
      } else if (fs.existsSync(trimmed)) {
        return { status: "installed", resolvedPaths: [trimmed] };
      } else if (fs.existsSync(normalizedPath)) {
        return { status: "installed", resolvedPaths: [normalizedPath] };
      }

      const expectedFile = path.basename(normalizedPath).toLowerCase();
      const sameName = installedApps.find(
        (installed) => installed.appName.toLowerCase() === expectedFile,
      );
      return {
        status: "missing",
        resolvedPaths: [],
        hint: sameName
          ? `App with the same name exists at ${sameName.fullPath}`
          : undefined,
      };
    }

    const expectedFile = normalizeAppFilename(trimmed).toLowerCase();
    const expectedBase = trimmed.replace(/\.app$/i, "").toLowerCase();
    const matches = installedApps.filter(
      (installed) =>
        installed.appName.toLowerCase() === expectedFile ||
        installed.baseName.toLowerCase() === expectedBase ||
        installed.displayName?.toLowerCase() === expectedBase ||
        installed.bundleName?.toLowerCase() === expectedBase,
    );
    if (matches.length > 0) {
      return {
        status: "installed",
        resolvedPaths: matches.map((m) => m.fullPath),
      };
    }
    return { status: "missing", resolvedPaths: [] };
  }

  if (kind === "open_bundle") {
    const needle = target.toLowerCase();
    const matches = installedApps.filter(
      (installed) => installed.bundleId?.toLowerCase() === needle,
    );
    return matches.length > 0
      ? { status: "installed", resolvedPaths: matches.map((m) => m.fullPath) }
      : { status: "missing", resolvedPaths: [] };
  }

  let regex: RegExp;
  try {
    regex = new RegExp(target);
  } catch {
    return {
      status: "missing",
      resolvedPaths: [],
      hint: "Invalid regular expression",
    };
  }

  if (kind === "frontmost_bundle_id") {
    const matches = installedApps.filter(
      (installed) =>
        installed.bundleId !== undefined && regex.test(installed.bundleId),
    );
    return matches.length > 0
      ? { status: "installed", resolvedPaths: matches.map((m) => m.fullPath) }
      : { status: "missing", resolvedPaths: [] };
  }

  const matches = installedApps.filter((installed) => {
    const candidates = [installed.fullPath];
    if (installed.executable) {
      candidates.push(
        path.join(
          installed.fullPath,
          "Contents",
          "MacOS",
          installed.executable,
        ),
      );
    }
    return candidates.some((candidate) => regex.test(candidate));
  });
  return matches.length > 0
    ? { status: "installed", resolvedPaths: matches.map((m) => m.fullPath) }
    : { status: "missing", resolvedPaths: [] };
}

function isSubset(subset: string[], superset: string[]): boolean {
  return subset.every((item) => superset.includes(item));
}

function arraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return a.every((val, idx) => val === b[idx]);
}

function detectConflictKind(
  first: BindingRecord,
  second: BindingRecord,
): "duplicate" | "shadowed" | null {
  if (first.primaryKey !== second.primaryKey) {
    return null;
  }
  if (
    arraysEqual(first.mandatory, second.mandatory) &&
    arraysEqual(first.optional, second.optional)
  ) {
    return "duplicate";
  }
  const extraMandatory = second.mandatory.filter(
    (m) => !first.mandatory.includes(m),
  );
  const firstAllowed = new Set([...first.mandatory, ...first.optional]);
  const firstCoversSecond =
    first.optional.includes("any") ||
    (!second.optional.includes("any") &&
      extraMandatory.every((m) => first.optional.includes(m)) &&
      second.optional.every((m) => firstAllowed.has(m)));
  if (isSubset(first.mandatory, second.mandatory) && firstCoversSecond) {
    return "shadowed";
  }
  return null;
}

export function verifyKarabinerConfig(
  rawConfig: unknown,
  options: VerifyOptions = {},
): VerificationReport {
  const configPath = options.configPath ?? "<in-memory>";
  const offline = options.offline ?? false;
  const customAppsRoots =
    options.appsRoots !== undefined && options.appsRoots.length > 0;
  const appsRoots = customAppsRoots
    ? options.appsRoots!
    : offline
      ? []
      : getDefaultAppsRoots();
  const allowMissingApps = options.allowMissingApps ?? false;
  const strictSync = options.strictSync ?? false;
  const checkDrift = options.checkDrift ?? false;

  const structureIssues: StructureIssue[] = [];
  const conflicts: KeyConflict[] = [];
  const machineSpecific: MachineSpecificItem[] = [];
  const seenMachineSpecific = new Set<string>();
  const appTargetMap = new Map<
    string,
    { kind: AppTargetKind; target: string; references: BindingRef[] }
  >();

  const addMachineSpecific = (item: MachineSpecificItem): void => {
    const key = `${item.kind}|${item.value}|${item.location}`;
    if (!seenMachineSpecific.has(key)) {
      seenMachineSpecific.add(key);
      machineSpecific.push(item);
    }
  };

  const addAppTarget = (
    kind: AppTargetKind,
    target: string,
    ref: BindingRef,
  ): void => {
    const key = `${kind}|${target}`;
    const existing = appTargetMap.get(key);
    if (existing) {
      existing.references.push(ref);
    } else {
      appTargetMap.set(key, { kind, target, references: [ref] });
    }
  };

  let profilesCount = 0;
  let rulesCount = 0;
  let manipulatorsCount = 0;

  if (!isRecord(rawConfig)) {
    structureIssues.push({
      severity: "error",
      path: "$",
      message: "Root Karabiner config must be a JSON object.",
    });
  } else {
    const profiles = rawConfig["profiles"];
    if (!Array.isArray(profiles) || profiles.length === 0) {
      structureIssues.push({
        severity: "error",
        path: "$.profiles",
        message: "Config must contain a non-empty 'profiles' array.",
      });
    } else {
      profilesCount = profiles.length;

      profiles.forEach((profile, profileIndex) => {
        const profilePath = `$.profiles[${profileIndex}]`;
        if (!isRecord(profile)) {
          structureIssues.push({
            severity: "error",
            path: profilePath,
            message: "Profile entry must be an object.",
          });
          return;
        }

        const profileName = asString(profile["name"]);
        if (!profileName || profileName.trim().length === 0) {
          structureIssues.push({
            severity: "error",
            path: `${profilePath}.name`,
            message: "Profile must have a non-empty string 'name'.",
          });
        }
        const safeProfileName = profileName || `profile[${profileIndex}]`;

        // Inspect profile-level devices for machine-specific identifiers
        const devices = profile["devices"];
        if (Array.isArray(devices)) {
          devices.forEach((device, deviceIndex) => {
            if (!isRecord(device) || !isRecord(device["identifiers"])) {
              return;
            }
            const identifiers = device["identifiers"];
            const deviceLoc = `${safeProfileName} -> devices[${deviceIndex}]`;
            const deviceAddress = asString(identifiers["device_address"]);
            if (deviceAddress) {
              addMachineSpecific({
                kind: "device_address",
                value: deviceAddress,
                location: deviceLoc,
                note: "Bluetooth device MAC address is tied to a specific physical device.",
              });
            }
            if (
              identifiers["vendor_id"] !== undefined ||
              identifiers["product_id"] !== undefined ||
              identifiers["location_id"] !== undefined
            ) {
              const summary = ["vendor_id", "product_id", "location_id"]
                .filter((k) => identifiers[k] !== undefined)
                .map((k) => `${k}=${String(identifiers[k])}`)
                .join(", ");
              addMachineSpecific({
                kind: "device_identifier",
                value: summary,
                location: deviceLoc,
                note: "Profile device override tied to specific USB/HID hardware IDs.",
              });
            }
          });
        }

        const complex = profile["complex_modifications"];
        if (complex === undefined) {
          return;
        }
        if (!isRecord(complex)) {
          structureIssues.push({
            severity: "error",
            path: `${profilePath}.complex_modifications`,
            message: "'complex_modifications' must be an object.",
          });
          return;
        }

        const rules = complex["rules"];
        if (!Array.isArray(rules)) {
          structureIssues.push({
            severity: "error",
            path: `${profilePath}.complex_modifications.rules`,
            message: "'complex_modifications.rules' must be an array.",
          });
          return;
        }

        rulesCount += rules.length;
        const bindingsByScope = new Map<string, BindingRecord[]>();

        rules.forEach((rule, ruleIndex) => {
          const rulePath = `${profilePath}.complex_modifications.rules[${ruleIndex}]`;
          if (!isRecord(rule)) {
            structureIssues.push({
              severity: "error",
              path: rulePath,
              message: "Rule must be an object.",
            });
            return;
          }

          const ruleDescription =
            asString(rule["description"]) || `rule[${ruleIndex}]`;
          const manipulators = rule["manipulators"];
          if (!Array.isArray(manipulators)) {
            structureIssues.push({
              severity: "error",
              path: `${rulePath}.manipulators`,
              message: `Rule "${ruleDescription}" must have a 'manipulators' array.`,
            });
            return;
          }
          if (manipulators.length === 0) {
            structureIssues.push({
              severity: "warning",
              path: `${rulePath}.manipulators`,
              message: `Rule "${ruleDescription}" has no manipulators.`,
            });
            return;
          }

          manipulators.forEach((manipulator, manipulatorIndex) => {
            manipulatorsCount += 1;
            const manipPath = `${rulePath}.manipulators[${manipulatorIndex}]`;
            if (!isRecord(manipulator)) {
              structureIssues.push({
                severity: "error",
                path: manipPath,
                message: "Manipulator must be an object.",
              });
              return;
            }

            const manipType = asString(manipulator["type"]);
            if (!manipType || !VALID_MANIPULATOR_TYPES.has(manipType)) {
              structureIssues.push({
                severity: "error",
                path: `${manipPath}.type`,
                message: `Invalid manipulator type "${String(manipType ?? "")}".`,
              });
              return;
            }

            if (manipType !== "basic") {
              return;
            }

            const from = manipulator["from"];
            const trigger = isRecord(from) ? extractTrigger(from) : null;
            if (!trigger) {
              structureIssues.push({
                severity: "error",
                path: `${manipPath}.from`,
                message: `Manipulator in "${ruleDescription}" is missing a valid 'from' trigger.`,
              });
            }

            const hasAction = ACTION_KEYS.some(
              (key) => manipulator[key] !== undefined,
            );
            if (!hasAction) {
              structureIssues.push({
                severity: "error",
                path: manipPath,
                message: `Manipulator in "${ruleDescription}" defines no action ('to', 'to_if_alone', etc.).`,
              });
            }

            const rawConditions = manipulator["conditions"];
            if (rawConditions !== undefined && !Array.isArray(rawConditions)) {
              structureIssues.push({
                severity: "error",
                path: `${manipPath}.conditions`,
                message: "'conditions' must be an array.",
              });
            }

            const { scopeKey, scopeLabel } =
              canonicalizeConditions(rawConditions);
            const manipDescription = asString(manipulator["description"]);
            const shortcut = trigger
              ? formatShortcutLabel(scopeLabel, trigger.triggerLabel)
              : `manipulator[${manipulatorIndex}]`;
            const bindingRef: BindingRef = {
              profile: safeProfileName,
              rule: ruleDescription,
              shortcut,
              description: manipDescription,
            };

            // Conflict & shadowing check within same scope
            if (trigger) {
              const current: BindingRecord = {
                primaryKey: trigger.primaryKey,
                mandatory: trigger.mandatory,
                optional: trigger.optional,
                triggerLabel: trigger.triggerLabel,
                rule: ruleDescription,
                manipulatorIndex,
                description: manipDescription,
              };
              const existingList = bindingsByScope.get(scopeKey) ?? [];
              for (const prior of existingList) {
                const conflictKind = detectConflictKind(prior, current);
                if (conflictKind) {
                  conflicts.push({
                    profile: safeProfileName,
                    scope: scopeLabel,
                    trigger: current.triggerLabel,
                    kind: conflictKind,
                    first: {
                      rule: prior.rule,
                      manipulatorIndex: prior.manipulatorIndex,
                      description: prior.description,
                    },
                    second: {
                      rule: current.rule,
                      manipulatorIndex: current.manipulatorIndex,
                      description: current.description,
                    },
                  });
                }
              }
              existingList.push(current);
              bindingsByScope.set(scopeKey, existingList);
            }

            // Inspect conditions for frontmost app targets, regex validity, and device IDs
            if (Array.isArray(rawConditions)) {
              rawConditions.forEach((cond, condIndex) => {
                const condPath = `${manipPath}.conditions[${condIndex}]`;
                if (!isRecord(cond) || typeof cond["type"] !== "string") {
                  structureIssues.push({
                    severity: "error",
                    path: condPath,
                    message:
                      "Condition must be an object with a string 'type'.",
                  });
                  return;
                }

                const condType = cond["type"];
                if (
                  condType === "frontmost_application_if" ||
                  condType === "frontmost_application_unless"
                ) {
                  const bundleIds = cond["bundle_identifiers"];
                  const filePaths = cond["file_paths"];
                  const parsedBundles =
                    bundleIds === undefined ? [] : asStringArray(bundleIds);
                  const parsedPaths =
                    filePaths === undefined ? [] : asStringArray(filePaths);

                  if (parsedBundles === undefined) {
                    structureIssues.push({
                      severity: "error",
                      path: `${condPath}.bundle_identifiers`,
                      message:
                        "'bundle_identifiers' must be an array of strings.",
                    });
                  }
                  if (parsedPaths === undefined) {
                    structureIssues.push({
                      severity: "error",
                      path: `${condPath}.file_paths`,
                      message: "'file_paths' must be an array of strings.",
                    });
                  }
                  if (
                    (parsedBundles?.length ?? 0) === 0 &&
                    (parsedPaths?.length ?? 0) === 0
                  ) {
                    structureIssues.push({
                      severity: "error",
                      path: condPath,
                      message: `${condType} must specify at least one bundle_identifier or file_path.`,
                    });
                  }

                  for (const pattern of parsedBundles ?? []) {
                    try {
                      new RegExp(pattern);
                    } catch (err) {
                      structureIssues.push({
                        severity: "error",
                        path: `${condPath}.bundle_identifiers`,
                        message: `Invalid regex "${pattern}": ${err instanceof Error ? err.message : String(err)}`,
                      });
                    }
                    addAppTarget("frontmost_bundle_id", pattern, bindingRef);
                  }

                  for (const pattern of parsedPaths ?? []) {
                    try {
                      new RegExp(pattern);
                    } catch (err) {
                      structureIssues.push({
                        severity: "error",
                        path: `${condPath}.file_paths`,
                        message: `Invalid regex "${pattern}": ${err instanceof Error ? err.message : String(err)}`,
                      });
                    }
                    addAppTarget("frontmost_file_path", pattern, bindingRef);

                    if (pattern.includes("/Users/")) {
                      addMachineSpecific({
                        kind: "user_path",
                        value: pattern,
                        location: `${safeProfileName} -> ${ruleDescription} (${shortcut})`,
                        note: "Frontmost file_paths condition contains a hardcoded /Users/... path.",
                      });
                    }
                  }
                } else if (condType.startsWith("device_")) {
                  const identifiers = cond["identifiers"];
                  if (Array.isArray(identifiers)) {
                    for (const idObj of identifiers) {
                      if (!isRecord(idObj)) {
                        continue;
                      }
                      const loc = `${safeProfileName} -> ${ruleDescription} (${shortcut})`;
                      const addr = asString(idObj["device_address"]);
                      if (addr) {
                        addMachineSpecific({
                          kind: "device_address",
                          value: addr,
                          location: loc,
                          note: "Bluetooth device MAC address in condition is tied to a specific device.",
                        });
                      }
                      if (
                        idObj["vendor_id"] !== undefined ||
                        idObj["product_id"] !== undefined ||
                        idObj["location_id"] !== undefined
                      ) {
                        const summary = [
                          "vendor_id",
                          "product_id",
                          "location_id",
                        ]
                          .filter((k) => idObj[k] !== undefined)
                          .map((k) => `${k}=${String(idObj[k])}`)
                          .join(", ");
                        addMachineSpecific({
                          kind: "device_identifier",
                          value: summary,
                          location: loc,
                          note: "Hardware keyboard/device condition; verify the device exists on synced machines.",
                        });
                      }
                    }
                  }
                }
              });
            }

            // Inspect shell commands for app targets and machine-specific items
            const shellCommands = collectShellCommands(manipulator);
            const location = `${safeProfileName} -> ${ruleDescription} (${shortcut})`;
            for (const cmd of shellCommands) {
              for (const extracted of extractShellAppTargets(cmd)) {
                addAppTarget(extracted.kind, extracted.target, bindingRef);
              }
              for (const item of extractShellMachineSpecific(cmd, location)) {
                addMachineSpecific(item);
              }
            }
          });
        });
      });
    }
  }

  // Resolve app targets against macOS app directories (unless offline)
  const installedApps = offline ? [] : scanInstalledApps(appsRoots);
  const appTargets: AppTargetResult[] = [];
  for (const entry of appTargetMap.values()) {
    if (offline) {
      appTargets.push({
        kind: entry.kind,
        target: entry.target,
        status: "skipped",
        resolvedPaths: [],
        references: entry.references,
      });
    } else {
      const resolution = resolveAppTarget(
        entry.kind,
        entry.target,
        installedApps,
        customAppsRoots,
        appsRoots,
      );
      appTargets.push({
        kind: entry.kind,
        target: entry.target,
        status: resolution.status,
        resolvedPaths: resolution.resolvedPaths,
        hint: resolution.hint,
        references: entry.references,
      });
    }
  }

  // Optional drift check vs generated config (in-memory only)
  const driftChecked = checkDrift && options.expectedConfig !== undefined;
  const drift: DriftResult = { checked: driftChecked, inSync: true };
  if (driftChecked) {
    const actualJson = JSON.stringify(rawConfig, null, 2);
    const expectedJson = JSON.stringify(options.expectedConfig, null, 2);
    if (actualJson !== expectedJson) {
      drift.inSync = false;
      drift.message =
        "karabiner.json differs from the config generated by index.ts. Run `bun run build` after reviewing changes.";
    }
  }

  const structureErrors = structureIssues.filter(
    (issue) => issue.severity === "error",
  ).length;
  const appsInstalled = appTargets.filter(
    (a) => a.status === "installed",
  ).length;
  const appsMissing = appTargets.filter((a) => a.status === "missing").length;
  const appsSkipped = appTargets.filter((a) => a.status === "skipped").length;
  const driftDetected = drift.checked && !drift.inSync;

  const hasErrors =
    structureErrors > 0 ||
    conflicts.length > 0 ||
    driftDetected ||
    (!allowMissingApps && appsMissing > 0) ||
    (strictSync && machineSpecific.length > 0);

  return {
    configPath,
    ok: !hasErrors,
    exitCode: hasErrors ? EXIT_FAILURE : EXIT_OK,
    mode: {
      offline,
      appsRoots,
      allowMissingApps,
      strictSync,
      checkDrift: driftChecked,
    },
    summary: {
      profiles: profilesCount,
      rules: rulesCount,
      manipulators: manipulatorsCount,
      structureErrors,
      conflicts: conflicts.length,
      appsTotal: appTargets.length,
      appsInstalled,
      appsMissing,
      appsSkipped,
      machineSpecificCount: machineSpecific.length,
      driftDetected,
    },
    drift,
    structureIssues,
    conflicts,
    appTargets,
    machineSpecific,
  };
}

export function verifyKarabinerFile(
  configPath: string,
  options: Omit<VerifyOptions, "configPath"> = {},
): VerificationReport {
  const resolvedPath = path.resolve(configPath);
  let rawText: string;
  try {
    rawText = fs.readFileSync(resolvedPath, "utf8");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return buildFatalReport(
      resolvedPath,
      `Failed to read config file: ${message}`,
      options,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return buildFatalReport(
      resolvedPath,
      `Invalid JSON syntax: ${message}`,
      options,
    );
  }

  return verifyKarabinerConfig(parsed, {
    ...options,
    configPath: resolvedPath,
  });
}

function buildFatalReport(
  configPath: string,
  message: string,
  options: Omit<VerifyOptions, "configPath">,
): VerificationReport {
  const offline = options.offline ?? false;
  const appsRoots =
    options.appsRoots && options.appsRoots.length > 0
      ? options.appsRoots
      : offline
        ? []
        : getDefaultAppsRoots();
  return {
    configPath,
    ok: false,
    exitCode: EXIT_FAILURE,
    mode: {
      offline,
      appsRoots,
      allowMissingApps: options.allowMissingApps ?? false,
      strictSync: options.strictSync ?? false,
      checkDrift: options.checkDrift ?? false,
    },
    summary: {
      profiles: 0,
      rules: 0,
      manipulators: 0,
      structureErrors: 1,
      conflicts: 0,
      appsTotal: 0,
      appsInstalled: 0,
      appsMissing: 0,
      appsSkipped: 0,
      machineSpecificCount: 0,
      driftDetected: false,
    },
    drift: { checked: false, inSync: true },
    structureIssues: [{ severity: "error", path: "$", message }],
    conflicts: [],
    appTargets: [],
    machineSpecific: [],
  };
}

export function formatHumanReport(report: VerificationReport): string {
  const lines: string[] = [];
  const statusTag = report.ok ? "PASS" : "FAIL";
  lines.push(`Karabiner verification: ${statusTag}`);
  lines.push(`Config: ${report.configPath}`);
  lines.push(
    `Scope: ${report.summary.profiles} profile(s), ${report.summary.rules} rule(s), ${report.summary.manipulators} manipulator(s)`,
  );

  if (report.drift.checked) {
    lines.push(
      `Index drift: ${report.drift.inSync ? "in sync with index.ts" : `OUT OF SYNC — ${report.drift.message}`}`,
    );
  }

  if (report.structureIssues.length > 0) {
    lines.push("");
    lines.push(`Structure issues (${report.structureIssues.length}):`);
    for (const issue of report.structureIssues) {
      lines.push(
        `  - [${issue.severity.toUpperCase()}] ${issue.path}: ${issue.message}`,
      );
    }
  }

  if (report.conflicts.length > 0) {
    lines.push("");
    lines.push(`Key conflicts (${report.conflicts.length}):`);
    for (const conflict of report.conflicts) {
      lines.push(
        `  - [${conflict.kind.toUpperCase()}] ${conflict.profile} | ${conflict.scope} | ${conflict.trigger}`,
      );
      lines.push(
        `      1st: ${conflict.first.rule} (manipulator #${conflict.first.manipulatorIndex}${conflict.first.description ? `: ${conflict.first.description}` : ""})`,
      );
      lines.push(
        `      2nd: ${conflict.second.rule} (manipulator #${conflict.second.manipulatorIndex}${conflict.second.description ? `: ${conflict.second.description}` : ""})`,
      );
    }
  }

  lines.push("");
  if (report.mode.offline) {
    lines.push(
      `Application targets (${report.summary.appsTotal}, offline mode — local lookup skipped):`,
    );
    for (const app of report.appTargets) {
      const shortcuts = app.references.map((r) => r.shortcut).join(", ");
      lines.push(`  - [SKIP] (${app.kind}) ${app.target} <- ${shortcuts}`);
    }
  } else {
    lines.push(
      `Application targets: ${report.summary.appsInstalled} installed, ${report.summary.appsMissing} missing (total ${report.summary.appsTotal})`,
    );
    const missing = report.appTargets.filter((a) => a.status === "missing");
    const installed = report.appTargets.filter((a) => a.status === "installed");
    for (const app of missing) {
      const shortcuts = app.references.map((r) => r.shortcut).join(", ");
      const hintText = app.hint ? ` [hint: ${app.hint}]` : "";
      lines.push(
        `  - [MISSING] (${app.kind}) ${app.target} <- ${shortcuts}${hintText}`,
      );
    }
    for (const app of installed) {
      lines.push(
        `  - [OK] (${app.kind}) ${app.target} -> ${app.resolvedPaths[0]}`,
      );
    }
  }

  if (report.machineSpecific.length > 0) {
    lines.push("");
    const headerNote = report.mode.strictSync
      ? "failing due to --strict-sync"
      : "review when syncing between machines";
    lines.push(
      `Machine-specific items (${report.machineSpecific.length}, ${headerNote}):`,
    );
    for (const item of report.machineSpecific) {
      lines.push(`  - [${item.kind}] ${item.value} (${item.location})`);
    }
  }

  return lines.join("\n");
}

function printHelp(): void {
  console.log(`Usage: bun run verify.ts [options]

Read-only verification of karabiner.json shortcuts, app targets, and cross-machine sync items.
Never modifies ~/.config/karabiner or restarts Karabiner services.

Options:
  --config <path>       Path to karabiner.json (default: ./karabiner.json)
  --json                Emit machine-readable JSON output
  --offline             Skip local macOS app lookup (structure, conflicts, sync review only)
  --apps-root <dir>     Search installed .app bundles only in <dir> (repeatable)
  --allow-missing-apps  Report missing apps without failing exit code (useful for cross-machine review)
  --strict-sync         Exit non-zero if machine-specific items are present
  --check-drift         Compare target config against in-memory index.ts output
  --no-drift            Skip comparing default ./karabiner.json against index.ts
  -h, --help            Show this help message`);
}

export function parseCliArgs(
  argv: string[],
  defaultConfigPath: string,
): { options?: ParsedCliOptions; error?: string } {
  const options: ParsedCliOptions = {
    configPath: defaultConfigPath,
    configPathExplicit: false,
    json: false,
    offline: false,
    appsRoots: [],
    allowMissingApps: false,
    strictSync: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--offline") {
      options.offline = true;
    } else if (arg === "--allow-missing-apps") {
      options.allowMissingApps = true;
    } else if (arg === "--strict-sync") {
      options.strictSync = true;
    } else if (arg === "--check-drift") {
      options.checkDrift = true;
    } else if (arg === "--no-drift") {
      options.checkDrift = false;
    } else if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "--config") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        return { error: "Missing value for --config" };
      }
      options.configPath = value;
      options.configPathExplicit = true;
      i += 1;
    } else if (arg === "--apps-root") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        return { error: "Missing value for --apps-root" };
      }
      options.appsRoots.push(value);
      i += 1;
    } else {
      return { error: `Unknown option: ${arg}` };
    }
  }

  return { options };
}

function main(): void {
  const defaultConfigPath = path.resolve(import.meta.dir, "karabiner.json");
  const { options, error } = parseCliArgs(
    process.argv.slice(2),
    defaultConfigPath,
  );

  if (error || !options) {
    console.error(`Error: ${error}`);
    printHelp();
    process.exit(EXIT_USAGE);
  }

  if (options.help) {
    printHelp();
    process.exit(EXIT_OK);
  }

  const checkDrift =
    options.checkDrift !== undefined
      ? options.checkDrift
      : !options.configPathExplicit;

  const report = verifyKarabinerFile(options.configPath, {
    offline: options.offline,
    appsRoots: options.appsRoots.length > 0 ? options.appsRoots : undefined,
    allowMissingApps: options.allowMissingApps,
    strictSync: options.strictSync,
    checkDrift,
    expectedConfig: checkDrift ? buildKarabinerConfig() : undefined,
  });

  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatHumanReport(report));
  }

  process.exit(report.exitCode);
}

if (import.meta.main) {
  main();
}
