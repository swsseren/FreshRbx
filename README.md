# FreshRbx

Lightweight, portable, open-source Roblox desktop launcher built with Rust and Tauri v2. Zero Node.js, zero Electron, zero frontend framework overhead.

[Releases](https://github.com/swsseren/FreshRbx/releases) · [Source](https://github.com/swsseren/FreshRbx) · [Issues](https://github.com/swsseren/FreshRbx/issues)

## Download

Download the standalone `freshrbx.exe` directly — or grab the portable Windows x64 archive (`FreshRbx-windows-x64-portable.zip`) — from the [GitHub Releases](https://github.com/swsseren/FreshRbx/releases) page, and run `freshrbx.exe`.

Verify integrity against the accompanying `SHA256SUMS.txt`:

```powershell
Get-FileHash .\freshrbx.exe -Algorithm SHA256
Get-FileHash .\FreshRbx-windows-x64-portable.zip -Algorithm SHA256
```

## Key Features

- **Native WebView2 Launcher**: Opens `https://www.roblox.com/home` directly in a dedicated, lightweight desktop window backed by the system WebView2 runtime.
- **Runs in the Background**: Closing the window hides FreshRbx to the system tray instead of quitting. Tray left-click and the tray menu both toggle the panel, and Quit exits for real.
- **Fullscreen by Default**: The panel launches fullscreen; `F11` drops back to the windowed size and `F11` again re-enters fullscreen. Toggle the launch behaviour from the settings drawer.
- **Plays, Then Comes Back**: Pressing Play hands the launch URI to the Roblox client and hides the panel. A lightweight watchdog watches for a live `RobloxPlayerBeta.exe` game window and restores the panel when you leave the experience.
- **Zero Node.js Runtime**: Pure Rust backend with an embedded Vanilla JS/CSS theme engine — no `node_modules`, no bundler toolchain, no Electron memory footprint.
- **Built-in Theme Engine**: Switch live between three presets (`Pitch Black`, `Obsidian Glass`, `Default`), choose a custom wallpaper, tune blur, dimmer, and card opacity sliders, customize the accent color, and write live overrides in a built-in `custom.css` editor.
- **Floating Settings Overlay**: Toggle the in-app theme and configuration drawer from the corner button or with `Ctrl+Shift+T`. `F11` toggles fullscreen from anywhere in the panel.
- **Smart Protocol and URL Routing**:
  - Hands off `roblox-player:` and `roblox:` launch URIs natively to the operating system protocol handler, then parks itself in the tray for the length of the session.
  - Keeps Roblox domains, static CDNs, and Arkose verification flows inside the application window.
  - Opens unrelated external links in your default system browser.
- **Portable-First Configuration**: Stores `config.json` and `custom.css` alongside `freshrbx.exe` whenever the executable directory is writable (or when a `.portable` marker file is present). Automatically falls back to the OS configuration directory (`%APPDATA%\io.github.freshrbx.launcher` on Windows) when running from a read-only location.

## Theme Presets

| Preset | Appearance |
| :--- | :--- |
| `Pitch Black` | True `#000000` canvas, `#0a0a0c` elevated surfaces, and crisp subtle borders. |
| `Obsidian Glass` | Full-viewport blurred wallpaper backdrop with a frosted header, sidebar and modals over an adjustable dimmer overlay. |
| `Default` | Disables FreshRbx styling and renders stock Roblox unmodified. |

## Privacy and Security

FreshRbx is designed around strict isolation and zero data collection:

- **Zero Cookie or Token Access**: FreshRbx never reads, accesses, logs, stores, or transmits `.ROBLOSECURITY` or any browser cookies, session tokens, or credentials.
- **Isolated Native Session**: Authentication and account state remain strictly inside WebView2's native isolated Roblox session.
- **Zero Telemetry**: No analytics, no crash reporting, and no background network requests.
- **Strict Tauri v2 Capability Scoping**: [`src-tauri/capabilities/default.json`](src-tauri/capabilities/default.json) exposes only the 6 theme/configuration commands and the native file-open dialog, and only to the `main` window. Because `build.frontendDist` is `https://www.roblox.com/home`, Tauri counts every `https://www.roblox.com/*` page as the local app origin, so the capability sets `local: true` for that origin and additionally allows the listed `https://*.roblox.com/*` / `https://roblox.com/*` remote origins. No other site can reach IPC. Tray, window visibility and fullscreen are driven entirely from Rust, so they need no webview permission at all.

## Performance

Roblox ships one of the largest DOMs on the web, so the overlay is tuned for paint cost first:

- **Content cards are flat.** Live `backdrop-filter` was removed from the ~40-selector card group (game tiles, avatars, catalog items, panels) because Chromium re-blurs every region on every scroll frame. The permanently visible header, sidebar, tabs and modals keep their frosted look.
- **Wallpaper URL is memoized.** The blurred background can be a ~33 MB base64 string; the previous code re-sanitized and re-assigned it on every slider event. It is now cached and only written to CSS when the value actually changes.
- **No needless invalidation.** Inline theme custom properties are diffed against the last applied values, `will-change` no longer lists `background-image`, and the chat-dock layout read is skipped entirely on pages without a docked chat.

## Portable Configuration

FreshRbx resolves its configuration directory automatically on startup:

1. **Portable mode**: Used when a `.portable` marker file exists next to `freshrbx.exe` or when the executable directory is writable. Configuration files (`config.json` and `custom.css`) are stored alongside `freshrbx.exe`.
2. **Standard fallback**: If the executable directory is not writable and portable mode is not forced, FreshRbx stores configuration in `%APPDATA%\io.github.freshrbx.launcher` on Windows.

Release archives ship with a `.portable` marker file pre-included so you can extract and run FreshRbx from any folder or USB drive.

## Building from Source

### Prerequisites (Windows)

- [Rust stable toolchain](https://rustup.rs/) (`rustup`, `cargo`, `rustc`)
- [Microsoft C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) (Desktop development with C++ / MSVC toolchain)
- [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) (pre-installed on Windows 11 and most Windows 10 systems)
- Optional: Tauri v2 CLI (`cargo install tauri-cli --version "^2"`)

### Clone Repository

```sh
git clone https://github.com/swsseren/FreshRbx.git
cd FreshRbx
```

### Pure Cargo Build

Build the standalone portable executable without installing the Tauri CLI:

```sh
cargo build --release --manifest-path src-tauri/Cargo.toml
```

The compiled binary is written to `src-tauri/target/release/freshrbx.exe`.

### Tauri CLI Build (Debug / Release)

If you have `tauri-cli` v2 installed:

```sh
# Release build
cd src-tauri && cargo tauri build
```

For an interactive debug/development run:

```sh
cd src-tauri && cargo tauri dev
```

### Tests and Linting

```sh
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

## License

Licensed under the [MIT License](LICENSE).

## Disclaimer

FreshRbx is an independent, community-maintained open-source project. It is not affiliated with, endorsed by, sponsored by, or otherwise associated with Roblox Corporation. Roblox and related marks are trademarks of Roblox Corporation.
