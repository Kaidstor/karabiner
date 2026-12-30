# Shortcut & Cross-Machine Verification

`bun run verify` runs a **strictly read-only** check of `karabiner.json`. It never writes to `~/.config/karabiner`, never restarts Karabiner (`launchctl kickstart`), and never modifies `karabiner.json`.

## Commands

```bash
# Full local check (structure, index.ts drift, key conflicts, installed macOS apps, sync items)
bun run verify

# Machine-readable JSON report
bun run verify -- --json

# Cross-machine / CI pre-flight (skip local macOS app lookup)
bun run verify -- --offline

# Inspect another machine's config locally without failing on missing apps
bun run verify -- --allow-missing-apps

# Fail if any machine-specific items remain (Bluetooth MAC, /Users/<name>, local URLs, etc.)
bun run verify -- --offline --strict-sync

# Deterministic check against a custom app directory (repeatable)
bun run verify -- --apps-root /path/to/apps --no-drift --config /path/to/karabiner.json
```

## Checklist: After Replacing or Removing Apps

1. Run `bun run verify` in the repository directory.
2. Inspect every `[MISSING]` entry:
   - `open_app` / `open_bundle`: shortcuts using `open -a` or `open -b` (for example `Hyper + o -> ...`).
   - `applescript_app`: shortcuts using `osascript` `tell application "..."` (for example `browser()` shortcuts under `Hyper + b` / `Hyper + l`).
   - `frontmost_bundle_id` / `frontmost_file_path`: app-scoped `frontmost_application_if` / `frontmost_application_unless` rules whose bundle ID or path changed.
3. Update `index.ts` / `utils.ts` with the replacement app name, path, or bundle ID (or remove unused bindings).
4. Regenerate the repo `karabiner.json` with `bun run build` and re-run `bun run verify` until `Index drift: in sync with index.ts`, `Key conflicts: 0`, and `missing: 0`.
5. Only after verification passes, apply/reload Karabiner manually on the target Mac.

## Checklist: After Syncing Between Machines

1. Pull the latest repository changes and run `bun run verify`.
2. Review the `Machine-specific items` section:
   - **`device_address`**: Bluetooth keyboard MAC addresses (`profiles[].devices[].identifiers.device_address`) differ per physical keyboard/pairing.
   - **`device_identifier`**: `vendor_id` / `product_id` / `location_id` rules (for example external Magic Keyboard remaps) only apply when that hardware is attached.
   - **`user_path`**: hardcoded `/Users/<username>/...` paths break if the macOS username differs on the second Mac.
   - **`volume_path`**: `/System/Volumes/Data/Applications/...` paths are fragile; prefer bare app names (`app("...")`) or `/Applications/...`.
   - **`local_url`**: `localhost`, internal hostnames (`.rebrandy`, `.local`), and custom-port URLs depend on local services, VPN, or `/etc/hosts`.
   - **`custom_scheme`**: deep links (`raycast://`, `raycast-x://`, `xraymanager://`) require the matching app and extension to be installed on the target machine.
3. Verify `Key conflicts` is empty and `Index drift` is in sync (`bun run build` if `index.ts` was edited).
4. If reviewing a config intended for another Mac where apps are not installed locally, use `bun run verify -- --allow-missing-apps` or `bun run verify -- --offline`.
