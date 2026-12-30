import fs from "fs";

import type { KarabinerRules } from "./types";
import {
  createHyperSubLayers,
  app,
  browser,
  open,
  openWithClipboardQuery,
} from "./utils";

// для bluetooth клавиатуры и auto ansi
const custom = {
  devices: [
    {
      identifiers: {
        device_address: "cf-f9-08-a8-41-c1",
        is_keyboard: true,
        is_pointing_device: true,
      },
      ignore: false,
    },
  ],
  virtual_hid_keyboard: { keyboard_type_v2: "ansi" },
} as any;

const rules: KarabinerRules[] = [
  {
    description: "Magic Keyboard (Max): ё -> Enter",
    manipulators: [
      {
        type: "basic",
        from: {
          key_code: "backslash",
          modifiers: {
            optional: ["any"],
          },
        },
        to: [{ key_code: "return_or_enter" }],
        conditions: [
          {
            type: "device_if",
            identifiers: [
              { vendor_id: 76, product_id: 666, is_keyboard: true },
            ],
          },
        ],
      },
    ],
  },
  {
    description: "Hyper Key (⌃⌥⇧⌘)",
    manipulators: [
      {
        description: "Caps Lock -> Hyper Key",
        from: {
          key_code: "caps_lock",
          modifiers: {
            optional: ["any"],
          },
        },
        to: [
          {
            set_variable: {
              name: "hyper",
              value: 1,
            },
          },
        ],
        to_after_key_up: [
          {
            set_variable: {
              name: "hyper",
              value: 0,
            },
          },
        ],
        to_if_alone: [
          {
            key_code: "escape",
          },
        ],
        type: "basic",
      },
    ],
  },

  ...createHyperSubLayers({
    // b = "B"rowse
    b: {
      a: browser("amd.online", "Personal"),
      s: browser(
        "https://cliproxy.kai.kaidstor.ru:8317/management.html#/quota",
        "Personal",
      ),
      c: browser("https://chat.kaidstor.ru/admin", "Personal"),
      p: browser("paytracker.ru", "Personal"),
      y: browser("youtube.com", "Personal"),
      g: browser("gitlab.rebrandy", "rebrandy"),
      n: browser("nam-nam.ru/stolovaya-sibinformbyuro/products", "Personal"),
      v: browser("http://localhost:8000/dashboard/#/", "rebrandy"),
      h: browser("console.hetzner.cloud/projects/4308753/servers", "rebrandy"),
    },
    l: {
      3: browser("http://localhost:3000", "rebrandy"),
      v: browser("http://localhost:5173", "rebrandy"),
    },
    // o = "Open" applicationsod
    o: {
      1: app("1Password"),
      2: app("Ghostty"),
      3: app("/Applications/T3 Code (Nightly)"),
      z: app("Zed"),
      g: app("ChatGPT"),
      x: openWithClipboardQuery(
        "/System/Volumes/Data/Applications/Xray Manager",
        "xraymanager://users",
      ),
      t: app("/Applications/tcp-kai"),
      s: app("/Applications/sec"),
      k: app("/Users/kaidstor/Applications/KkProxy"),

      n: app("Obsidian"),
      m: app("Telegram"),
      a: app("Arc"),
      d: app("/Applications/sql-kai"),
      w: app("Warp"),
    },

    s: open("raycast-x://extensions/kaidstor/sec/search-secrets"),
    // o = "Open" applications
    r: {
      t: open(
        "raycast://extensions/kaidstor/paytracker-payments/create-from-template",
      ),
    },
    // v = "moVe" which isn't "m" because we want it to be on the left hand
    // so that hjkl work like they do in vim
    v: {
      h: {
        to: [{ key_code: "left_arrow" }],
      },
      j: {
        to: [{ key_code: "down_arrow" }],
      },
      k: {
        to: [{ key_code: "up_arrow" }],
      },
      l: {
        to: [{ key_code: "right_arrow" }],
      },
    },
  }),
];

export function buildKarabinerConfig(): {
  global: { show_in_menu_bar: boolean };
  profiles: Array<Record<string, unknown>>;
} {
  return {
    global: {
      show_in_menu_bar: false,
    },
    profiles: [
      {
        name: "Default",
        complex_modifications: {
          rules,
        },
        ...custom,
      },
    ],
  };
}

if (import.meta.main) {
  fs.writeFileSync(
    "karabiner.json",
    JSON.stringify(buildKarabinerConfig(), null, 2),
  );
}
