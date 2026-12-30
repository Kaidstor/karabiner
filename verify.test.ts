import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  formatHumanReport,
  parseCliArgs,
  scanInstalledApps,
  verifyKarabinerConfig,
  verifyKarabinerFile,
} from "./verify";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeApp(
  appsRoot: string,
  appFileName: string,
  info: {
    bundleId?: string;
    displayName?: string;
    executable?: string;
  } = {},
): string {
  const appPath = path.join(appsRoot, appFileName);
  const contentsDir = path.join(appPath, "Contents");
  fs.mkdirSync(contentsDir, { recursive: true });

  const entries: string[] = [];
  if (info.bundleId) {
    entries.push(
      `  <key>CFBundleIdentifier</key>\n  <string>${info.bundleId}</string>`,
    );
  }
  if (info.displayName) {
    entries.push(
      `  <key>CFBundleDisplayName</key>\n  <string>${info.displayName}</string>`,
    );
  }
  if (info.executable) {
    entries.push(
      `  <key>CFBundleExecutable</key>\n  <string>${info.executable}</string>`,
    );
  }

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
${entries.join("\n")}
</dict>
</plist>
`;
  fs.writeFileSync(path.join(contentsDir, "Info.plist"), plist, "utf8");
  return appPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("karabiner shortcut verification", () => {
  test("rejects malformed JSON and invalid profile/manipulator/regex structure", () => {
    const tempDir = makeTempDir("karabiner-invalid-");
    const brokenJsonPath = path.join(tempDir, "broken.json");
    fs.writeFileSync(brokenJsonPath, "{ not valid json", "utf8");

    const parseFailure = verifyKarabinerFile(brokenJsonPath, { offline: true });
    expect(parseFailure.ok).toBe(false);
    expect(parseFailure.exitCode).toBe(1);
    expect(parseFailure.structureIssues[0]?.message).toContain(
      "Invalid JSON syntax",
    );

    const structuralFailure = verifyKarabinerConfig(
      {
        profiles: [
          {
            name: "Default",
            complex_modifications: {
              rules: [
                {
                  description: "Broken rule",
                  manipulators: [
                    {
                      type: "basic",
                      from: {},
                      conditions: [
                        {
                          type: "frontmost_application_if",
                          bundle_identifiers: ["[unclosed-regex"],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
      { offline: true },
    );

    const expectedStructuralErrors = 3;
    expect(structuralFailure.ok).toBe(false);
    expect(structuralFailure.summary.structureErrors).toBe(
      expectedStructuralErrors,
    );
    expect(
      structuralFailure.structureIssues.some((issue) =>
        issue.message.includes("Invalid regex"),
      ),
    ).toBe(true);
  });

  test("detects duplicate and shadowed bindings within the same scope without false positives across scopes", () => {
    const report = verifyKarabinerConfig(
      {
        profiles: [
          {
            name: "Default",
            complex_modifications: {
              rules: [
                {
                  description: "Sublayer O",
                  manipulators: [
                    {
                      type: "basic",
                      description: "First O->a",
                      from: { key_code: "a", modifiers: { optional: ["any"] } },
                      to: [{ key_code: "escape" }],
                      conditions: [
                        {
                          type: "variable_if",
                          name: "hyper_sublayer_o",
                          value: 1,
                        },
                      ],
                    },
                    {
                      type: "basic",
                      description: "Duplicate O->a",
                      from: { key_code: "a", modifiers: { optional: ["any"] } },
                      to: [{ key_code: "tab" }],
                      conditions: [
                        {
                          type: "variable_if",
                          name: "hyper_sublayer_o",
                          value: 1,
                        },
                      ],
                    },
                    {
                      type: "basic",
                      description: "Broad O->b",
                      from: { key_code: "b", modifiers: { optional: ["any"] } },
                      to: [{ key_code: "escape" }],
                      conditions: [
                        {
                          type: "variable_if",
                          name: "hyper_sublayer_o",
                          value: 1,
                        },
                      ],
                    },
                    {
                      type: "basic",
                      description: "Shadowed O->Cmd+b",
                      from: {
                        key_code: "b",
                        modifiers: { mandatory: ["left_command"] },
                      },
                      to: [{ key_code: "tab" }],
                      conditions: [
                        {
                          type: "variable_if",
                          name: "hyper_sublayer_o",
                          value: 1,
                        },
                      ],
                    },
                  ],
                },
                {
                  description: "Sublayer V (distinct scope, no conflict)",
                  manipulators: [
                    {
                      type: "basic",
                      description: "V->a",
                      from: { key_code: "a", modifiers: { optional: ["any"] } },
                      to: [{ key_code: "left_arrow" }],
                      conditions: [
                        {
                          type: "variable_if",
                          name: "hyper_sublayer_v",
                          value: 1,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
      { offline: true },
    );

    expect(report.ok).toBe(false);
    expect(report.conflicts).toHaveLength(2);
    expect(report.conflicts[0]?.kind).toBe("duplicate");
    expect(report.conflicts[0]?.scope).toBe("sublayer:o");
    expect(report.conflicts[1]?.kind).toBe("shadowed");
    expect(report.conflicts[1]?.trigger).toBe("left_command+b");
  });

  test("flags replaced or missing macOS apps in open -a and AppleScript commands against synthetic apps-root", () => {
    const appsRoot = makeTempDir("karabiner-apps-");
    createFakeApp(appsRoot, "Ghostty.app", {
      bundleId: "com.mitchellh.ghostty",
    });
    createFakeApp(appsRoot, "Ardia.app", {
      bundleId: "com.ardia.browser",
    });
    createFakeApp(appsRoot, "Xray Manager.app", {
      bundleId: "ru.kaidstor.xraymanager",
    });

    const config = {
      profiles: [
        {
          name: "Default",
          complex_modifications: {
            rules: [
              {
                description: "Apps and browser",
                manipulators: [
                  {
                    type: "basic",
                    from: { key_code: "g", modifiers: { optional: ["any"] } },
                    to: [{ shell_command: "open -a 'Ghostty.app'" }],
                    conditions: [
                      {
                        type: "variable_if",
                        name: "hyper_sublayer_o",
                        value: 1,
                      },
                    ],
                  },
                  {
                    type: "basic",
                    from: { key_code: "x", modifiers: { optional: ["any"] } },
                    to: [
                      {
                        shell_command:
                          "/usr/bin/open -a '/System/Volumes/Data/Applications/Xray Manager.app'",
                      },
                    ],
                    conditions: [
                      {
                        type: "variable_if",
                        name: "hyper_sublayer_o",
                        value: 1,
                      },
                    ],
                  },
                  {
                    type: "basic",
                    from: { key_code: "w", modifiers: { optional: ["any"] } },
                    to: [{ shell_command: "open -a 'Warp.app'" }],
                    conditions: [
                      {
                        type: "variable_if",
                        name: "hyper_sublayer_o",
                        value: 1,
                      },
                    ],
                  },
                  {
                    type: "basic",
                    from: { key_code: "y", modifiers: { optional: ["any"] } },
                    to: [
                      {
                        shell_command:
                          "osascript -e 'tell application \"Arc\" to activate'",
                      },
                    ],
                    conditions: [
                      {
                        type: "variable_if",
                        name: "hyper_sublayer_b",
                        value: 1,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      ],
    };

    const strictReport = verifyKarabinerConfig(config, {
      appsRoots: [appsRoot],
    });
    expect(strictReport.ok).toBe(false);
    expect(strictReport.exitCode).toBe(1);
    expect(strictReport.summary.appsInstalled).toBe(2);
    expect(strictReport.summary.appsMissing).toBe(2);

    const missingTargets = strictReport.appTargets
      .filter((t) => t.status === "missing")
      .map((t) => `${t.kind}:${t.target}`);
    expect(missingTargets).toEqual([
      "open_app:Warp.app",
      "applescript_app:Arc",
    ]);

    const arcEntry = strictReport.appTargets.find((t) => t.target === "Arc");
    expect(arcEntry?.references[0]?.shortcut).toBe("Hyper + b -> y");

    const allowMissing = verifyKarabinerConfig(config, {
      appsRoots: [appsRoot],
      allowMissingApps: true,
    });
    expect(allowMissing.ok).toBe(true);
    expect(allowMissing.exitCode).toBe(0);
    expect(allowMissing.summary.appsMissing).toBe(2);

    const expectedTotalTargets = 4;
    const offlineReport = verifyKarabinerConfig(config, { offline: true });
    expect(offlineReport.ok).toBe(true);
    expect(offlineReport.summary.appsSkipped).toBe(expectedTotalTargets);
  });

  test("extracts and matches bundle IDs and file paths from frontmost conditions and open -b", () => {
    const appsRoot = makeTempDir("karabiner-bundles-");
    createFakeApp(appsRoot, "Zed.app", {
      bundleId: "dev.zed.Zed",
      executable: "zed",
    });

    const report = verifyKarabinerConfig(
      {
        profiles: [
          {
            name: "Default",
            complex_modifications: {
              rules: [
                {
                  description: "App-scoped bindings",
                  manipulators: [
                    {
                      type: "basic",
                      from: { key_code: "j" },
                      to: [{ shell_command: "open -b dev.zed.Zed" }],
                      conditions: [
                        {
                          type: "frontmost_application_if",
                          bundle_identifiers: ["^dev\\.zed\\.Zed$"],
                          file_paths: ["Zed\\.app/Contents/MacOS/zed$"],
                        },
                      ],
                    },
                    {
                      type: "basic",
                      from: { key_code: "k" },
                      to: [{ key_code: "up_arrow" }],
                      conditions: [
                        {
                          type: "frontmost_application_unless",
                          bundle_identifiers: [
                            "^company\\.thebrowser\\.Browser$",
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
      { appsRoots: [appsRoot] },
    );

    expect(report.ok).toBe(false);
    const byTarget = new Map(
      report.appTargets.map((entry) => [
        `${entry.kind}:${entry.target}`,
        entry.status,
      ]),
    );
    expect(byTarget.get("open_bundle:dev.zed.Zed")).toBe("installed");
    expect(byTarget.get("frontmost_bundle_id:^dev\\.zed\\.Zed$")).toBe(
      "installed",
    );
    expect(
      byTarget.get("frontmost_file_path:Zed\\.app/Contents/MacOS/zed$"),
    ).toBe("installed");
    expect(
      byTarget.get("frontmost_bundle_id:^company\\.thebrowser\\.Browser$"),
    ).toBe("missing");
  });

  test("surfaces cross-machine identifiers and fails only when strictSync is enabled", () => {
    const config = {
      profiles: [
        {
          name: "Default",
          devices: [
            {
              identifiers: {
                device_address: "aa-bb-cc-dd-ee-ff",
                is_keyboard: true,
              },
              ignore: false,
            },
          ],
          complex_modifications: {
            rules: [
              {
                description: "Machine-specific shortcuts",
                manipulators: [
                  {
                    type: "basic",
                    from: { key_code: "backslash" },
                    to: [{ key_code: "return_or_enter" }],
                    conditions: [
                      {
                        type: "device_if",
                        identifiers: [{ vendor_id: 76, product_id: 666 }],
                      },
                    ],
                  },
                  {
                    type: "basic",
                    from: { key_code: "x" },
                    to: [
                      {
                        shell_command:
                          'q=1; /usr/bin/open -a \'/System/Volumes/Data/Applications/Xray Manager.app\'; /usr/bin/open "xraymanager://users?q64=$(printf %s "$q")"',
                      },
                    ],
                  },
                  {
                    type: "basic",
                    from: { key_code: "k" },
                    to: [
                      {
                        shell_command:
                          "open -a '/Users/alice/Applications/My Tool.app'",
                      },
                    ],
                  },
                  {
                    type: "basic",
                    from: { key_code: "l" },
                    to: [{ shell_command: "open http://localhost:5173" }],
                  },
                ],
              },
            ],
          },
        },
      ],
    };

    const warnReport = verifyKarabinerConfig(config, { offline: true });
    expect(warnReport.ok).toBe(true);
    expect(warnReport.exitCode).toBe(0);

    const kinds = new Set(warnReport.machineSpecific.map((item) => item.kind));
    expect(kinds).toEqual(
      new Set([
        "device_address",
        "device_identifier",
        "volume_path",
        "custom_scheme",
        "user_path",
        "local_url",
      ]),
    );

    const volumeItem = warnReport.machineSpecific.find(
      (item) => item.kind === "volume_path",
    );
    expect(volumeItem?.value).toBe(
      "/System/Volumes/Data/Applications/Xray Manager.app",
    );

    const userPathItem = warnReport.machineSpecific.find(
      (item) => item.kind === "user_path",
    );
    expect(userPathItem?.value).toBe("/Users/alice/Applications/My Tool.app");

    const schemeItem = warnReport.machineSpecific.find(
      (item) => item.kind === "custom_scheme",
    );
    expect(schemeItem?.value).toBe("xraymanager://users");

    const strictReport = verifyKarabinerConfig(config, {
      offline: true,
      strictSync: true,
    });
    expect(strictReport.ok).toBe(false);
    expect(strictReport.exitCode).toBe(1);
    expect(formatHumanReport(strictReport)).toContain(
      "failing due to --strict-sync",
    );
  });

  test("detects in-memory drift against expected generated config and parses CLI flags", () => {
    const expected = {
      profiles: [
        {
          name: "Default",
          complex_modifications: { rules: [] },
        },
      ],
    };
    const drifted = {
      profiles: [
        {
          name: "Stale",
          complex_modifications: { rules: [] },
        },
      ],
    };

    const driftedReport = verifyKarabinerConfig(drifted, {
      offline: true,
      checkDrift: true,
      expectedConfig: expected,
    });
    expect(driftedReport.ok).toBe(false);
    expect(driftedReport.summary.driftDetected).toBe(true);

    const syncedReport = verifyKarabinerConfig(expected, {
      offline: true,
      checkDrift: true,
      expectedConfig: expected,
    });
    expect(syncedReport.ok).toBe(true);
    expect(syncedReport.summary.driftDetected).toBe(false);

    const uncheckedDriftReport = verifyKarabinerConfig(expected, {
      offline: true,
      checkDrift: true,
    });
    expect(uncheckedDriftReport.drift.checked).toBe(false);
    expect(uncheckedDriftReport.mode.checkDrift).toBe(false);

    const parsed = parseCliArgs(
      [
        "--config",
        "/tmp/custom.json",
        "--apps-root",
        "/tmp/apps1",
        "--apps-root",
        "/tmp/apps2",
        "--json",
        "--allow-missing-apps",
        "--strict-sync",
      ],
      "/repo/karabiner.json",
    );
    expect(parsed.error).toBeUndefined();
    expect(parsed.options?.configPath).toBe("/tmp/custom.json");
    expect(parsed.options?.appsRoots).toEqual(["/tmp/apps1", "/tmp/apps2"]);
    expect(parsed.options?.allowMissingApps).toBe(true);
    expect(parsed.options?.strictSync).toBe(true);

    const badArgs = parseCliArgs(["--unknown-flag"], "/repo/karabiner.json");
    expect(badArgs.error).toContain("Unknown option");
  });

  test("evaluates modifier subset coverage accurately for shadowed vs non-shadowed bindings", () => {
    const report = verifyKarabinerConfig(
      {
        profiles: [
          {
            name: "Default",
            complex_modifications: {
              rules: [
                {
                  description: "Modifier coverage",
                  manipulators: [
                    // Narrower optional does NOT shadow wider optional
                    {
                      type: "basic",
                      description: "Cmd+a only",
                      from: {
                        key_code: "a",
                        modifiers: { mandatory: ["left_command"] },
                      },
                      to: [{ key_code: "escape" }],
                    },
                    {
                      type: "basic",
                      description: "Cmd+a optional Shift",
                      from: {
                        key_code: "a",
                        modifiers: {
                          mandatory: ["left_command"],
                          optional: ["left_shift"],
                        },
                      },
                      to: [{ key_code: "tab" }],
                    },
                    // Optional Shift DOES shadow mandatory Cmd+Shift
                    {
                      type: "basic",
                      description: "Cmd+b optional Shift",
                      from: {
                        key_code: "b",
                        modifiers: {
                          mandatory: ["left_command"],
                          optional: ["left_shift"],
                        },
                      },
                      to: [{ key_code: "escape" }],
                    },
                    {
                      type: "basic",
                      description: "Cmd+Shift+b",
                      from: {
                        key_code: "b",
                        modifiers: {
                          mandatory: ["left_command", "left_shift"],
                        },
                      },
                      to: [{ key_code: "tab" }],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
      { offline: true },
    );

    expect(report.conflicts).toHaveLength(1);
    expect(report.conflicts[0]?.kind).toBe("shadowed");
    expect(report.conflicts[0]?.trigger).toBe("left_command+left_shift+b");
  });

  test("parses combined open flags, escaped paths/AppleScript quotes, tilde paths, and shell-delimited URLs", () => {
    const appsRoot = makeTempDir("karabiner-shell-");
    createFakeApp(appsRoot, "Ghostty.app", {
      bundleId: "com.mitchellh.ghostty",
    });
    createFakeApp(appsRoot, "Google Chrome.app", {
      bundleId: "com.google.Chrome",
    });
    createFakeApp(appsRoot, "Zed.app", {
      bundleId: "dev.zed.Zed",
    });
    createFakeApp(appsRoot, "KkProxy.app", {
      bundleId: "ru.kaidstor.kkproxy",
    });

    const report = verifyKarabinerConfig(
      {
        profiles: [
          {
            name: "Default",
            complex_modifications: {
              rules: [
                {
                  description: "Shell edge cases",
                  manipulators: [
                    {
                      type: "basic",
                      from: { key_code: "1" },
                      to: [
                        { shell_command: "open -na Ghostty" },
                        { shell_command: "open -nb dev.zed.Zed" },
                        {
                          shell_command:
                            "open -a /Applications/Google\\ Chrome.app",
                        },
                        {
                          shell_command:
                            'osascript -e "tell application \\"Ghostty\\" to activate"',
                        },
                        {
                          shell_command:
                            'osascript -e "tell application id \\"dev.zed.Zed\\" to activate"',
                        },
                        {
                          shell_command: "open -a '~/Applications/KkProxy.app'",
                        },
                        {
                          shell_command:
                            'open -a "$HOME/Applications/KkProxy.app"',
                        },
                        {
                          shell_command:
                            "open http://localhost:3000?a=1&b=2&& echo done; open raycast://foo|cat",
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
      { appsRoots: [appsRoot] },
    );

    expect(report.ok).toBe(true);
    expect(report.summary.appsMissing).toBe(0);
    const installedSet = new Set(
      report.appTargets
        .filter((t) => t.status === "installed")
        .map((t) => `${t.kind}:${t.target}`),
    );
    expect(installedSet.has("open_app:Ghostty")).toBe(true);
    expect(installedSet.has("open_bundle:dev.zed.Zed")).toBe(true);
    expect(installedSet.has("open_app:/Applications/Google Chrome.app")).toBe(
      true,
    );
    expect(installedSet.has("applescript_app:Ghostty")).toBe(true);
    expect(installedSet.has("open_app:~/Applications/KkProxy.app")).toBe(true);
    expect(installedSet.has("open_app:$HOME/Applications/KkProxy.app")).toBe(
      true,
    );

    const localUrl = report.machineSpecific.find((m) => m.kind === "local_url");
    expect(localUrl?.value).toBe("http://localhost:3000?a=1&b=2");
    const customScheme = report.machineSpecific.find(
      (m) => m.kind === "custom_scheme",
    );
    expect(customScheme?.value).toBe("raycast://foo");
    expect(report.machineSpecific.some((m) => m.kind === "user_path")).toBe(
      false,
    );
  });

  test("follows symlinked app subdirectories while guarding against symlink cycles", () => {
    const appsRoot = makeTempDir("karabiner-symlink-root-");
    const externalSubdir = makeTempDir("karabiner-symlink-ext-");
    createFakeApp(externalSubdir, "Linked.app", {
      bundleId: "com.example.linked",
    });

    fs.symlinkSync(externalSubdir, path.join(appsRoot, "LinkedGroup"));
    fs.symlinkSync(appsRoot, path.join(appsRoot, "SelfLoop"));

    const discovered = scanInstalledApps([appsRoot]);
    expect(discovered.map((app) => app.appName)).toEqual(["Linked.app"]);
    expect(discovered[0]?.bundleId).toBe("com.example.linked");
  });
});
