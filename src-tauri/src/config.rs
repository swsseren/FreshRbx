use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub const CONFIG_FILENAME: &str = "config.json";
pub const CUSTOM_CSS_FILENAME: &str = "custom.css";
pub const PORTABLE_MARKER_FILENAME: &str = ".portable";

pub const DEFAULT_PRESET: &str = "pitch-black";
pub const DEFAULT_BLUR_PX: f32 = 12.0;
pub const DEFAULT_OVERLAY_OPACITY: f32 = 0.72;
pub const DEFAULT_CARD_OPACITY: f32 = 0.78;
pub const DEFAULT_ACCENT_COLOR: &str = "#e4e4e7";
pub const DEFAULT_START_FULLSCREEN: bool = true;
pub const DEFAULT_CLOSE_TO_TRAY: bool = true;
pub const DEFAULT_AUTO_HIDE_ON_PLAY: bool = true;

pub const MIN_BLUR_PX: f32 = 0.0;
pub const MAX_BLUR_PX: f32 = 40.0;
pub const MIN_OVERLAY_OPACITY: f32 = 0.0;
pub const MAX_OVERLAY_OPACITY: f32 = 0.95;
pub const MIN_CARD_OPACITY: f32 = 0.10;
pub const MAX_CARD_OPACITY: f32 = 1.0;

/// Maximum allowed raw background image file size (25 MiB).
pub const MAX_BACKGROUND_IMAGE_BYTES: usize = 25 * 1024 * 1024;
/// Maximum allowed custom CSS file size (512 KiB).
pub const MAX_CUSTOM_CSS_BYTES: usize = 512 * 1024;

const ALLOWED_PRESETS: [&str; 3] = ["pitch-black", "obsidian-glass", "default"];

const ALLOWED_DATA_URL_PREFIXES: [&str; 5] = [
    "data:image/png;base64,",
    "data:image/jpeg;base64,",
    "data:image/webp;base64,",
    "data:image/gif;base64,",
    "data:image/avif;base64,",
];

static WRITE_PROBE_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ThemeConfig {
    pub preset: String,
    pub background_data_url: Option<String>,
    pub background_path: Option<String>,
    pub blur_px: f32,
    pub overlay_opacity: f32,
    pub card_opacity: f32,
    pub accent_color: String,
    pub start_fullscreen: bool,
    pub close_to_tray: bool,
    pub auto_hide_on_play: bool,
}

impl Default for ThemeConfig {
    fn default() -> Self {
        Self {
            preset: DEFAULT_PRESET.to_string(),
            background_data_url: None,
            background_path: None,
            blur_px: DEFAULT_BLUR_PX,
            overlay_opacity: DEFAULT_OVERLAY_OPACITY,
            card_opacity: DEFAULT_CARD_OPACITY,
            accent_color: DEFAULT_ACCENT_COLOR.to_string(),
            start_fullscreen: DEFAULT_START_FULLSCREEN,
            close_to_tray: DEFAULT_CLOSE_TO_TRAY,
            auto_hide_on_play: DEFAULT_AUTO_HIDE_ON_PLAY,
        }
    }
}

impl ThemeConfig {
    /// Returns a sanitized copy of the theme configuration with clamped numeric values,
    /// allow-listed presets, validated `#RRGGBB` accent color, and validated image data URL.
    #[must_use]
    pub fn sanitized(&self) -> Self {
        let preset = if ALLOWED_PRESETS.contains(&self.preset.as_str()) {
            self.preset.clone()
        } else {
            DEFAULT_PRESET.to_string()
        };

        let background_data_url = self
            .background_data_url
            .as_deref()
            .filter(|v| is_valid_image_data_url(v))
            .map(str::to_owned);

        let background_path = self
            .background_path
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(str::to_owned);

        let accent_trimmed = self.accent_color.trim();
        let accent_color = if is_valid_hex_color(accent_trimmed) {
            accent_trimmed.to_ascii_lowercase()
        } else {
            DEFAULT_ACCENT_COLOR.to_string()
        };

        Self {
            preset,
            background_data_url,
            background_path,
            blur_px: clamp_finite(self.blur_px, MIN_BLUR_PX, MAX_BLUR_PX, DEFAULT_BLUR_PX),
            overlay_opacity: clamp_finite(
                self.overlay_opacity,
                MIN_OVERLAY_OPACITY,
                MAX_OVERLAY_OPACITY,
                DEFAULT_OVERLAY_OPACITY,
            ),
            card_opacity: clamp_finite(
                self.card_opacity,
                MIN_CARD_OPACITY,
                MAX_CARD_OPACITY,
                DEFAULT_CARD_OPACITY,
            ),
            accent_color,
            start_fullscreen: self.start_fullscreen,
            close_to_tray: self.close_to_tray,
            auto_hide_on_play: self.auto_hide_on_play,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickedBackground {
    pub path: String,
    pub data_url: String,
}

fn clamp_finite(value: f32, min: f32, max: f32, default: f32) -> f32 {
    if value.is_finite() {
        value.clamp(min, max)
    } else {
        default
    }
}

/// Validates a strict 7-character `#RRGGBB` hexadecimal color string.
#[must_use]
pub fn is_valid_hex_color(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 7 && bytes[0] == b'#' && bytes[1..].iter().all(u8::is_ascii_hexdigit)
}

/// Detects an allow-listed raster image MIME type by inspecting real magic bytes.
///
/// Never trusts file extensions alone and explicitly rejects SVG/HTML/XML/script extensions
/// as defense-in-depth against XSS payloads.
#[must_use]
pub fn detect_image_mime(bytes: &[u8], ext: Option<&str>) -> Option<&'static str> {
    if let Some(ext_str) = ext {
        let normalized = ext_str.trim_start_matches('.').to_ascii_lowercase();
        if matches!(
            normalized.as_str(),
            "svg" | "svgz" | "html" | "htm" | "xhtml" | "xml" | "js" | "mjs" | "css"
        ) {
            return None;
        }
    }

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if bytes.len() >= 8 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }

    // JPEG: FF D8 FF
    if bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        return Some("image/jpeg");
    }

    // GIF: GIF87a or GIF89a
    if bytes.len() >= 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return Some("image/gif");
    }

    // WebP: RIFF....WEBP
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }

    // AVIF: ISO BMFF `ftyp` box with `avif`/`avis` major brand or compatible brand under `mif1`/`msf1`
    if is_avif_magic(bytes) {
        return Some("image/avif");
    }

    None
}

fn is_avif_magic(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || &bytes[4..8] != b"ftyp" {
        return false;
    }

    let major_brand = &bytes[8..12];
    if major_brand == b"avif" || major_brand == b"avis" {
        return true;
    }

    if major_brand == b"mif1" || major_brand == b"msf1" {
        let box_size = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
        let scan_end = if box_size == 0 {
            bytes.len().min(64)
        } else {
            box_size.min(bytes.len()).min(64)
        };
        if scan_end >= 20 {
            for brand in bytes[16..scan_end].as_chunks::<4>().0 {
                if brand == b"avif" || brand == b"avis" {
                    return true;
                }
            }
        }
    }

    false
}

/// Validates image size & magic bytes and encodes the raw image into a `data:image/...;base64,...` URL.
pub fn encode_image_data_url(bytes: &[u8], ext: Option<&str>) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("Background image file is empty.".to_string());
    }
    if bytes.len() > MAX_BACKGROUND_IMAGE_BYTES {
        return Err(format!(
            "Background image exceeds maximum size of {} MB.",
            MAX_BACKGROUND_IMAGE_BYTES / (1024 * 1024)
        ));
    }

    let mime = detect_image_mime(bytes, ext).ok_or_else(|| {
        "Unsupported or invalid image file. Allowed formats: PNG, JPEG, WebP, GIF, AVIF."
            .to_string()
    })?;

    let encoded = BASE64_STANDARD.encode(bytes);
    Ok(format!("data:{mime};base64,{encoded}"))
}

/// Validates that a string is a safe, allow-listed base64 raster image data URL without
/// whitespace, control characters, or CSS-breaking syntax characters.
#[must_use]
pub fn is_valid_image_data_url(value: &str) -> bool {
    let max_encoded_len = 64 + MAX_BACKGROUND_IMAGE_BYTES.div_ceil(3) * 4;
    if value.len() > max_encoded_len {
        return false;
    }

    let Some(payload) = ALLOWED_DATA_URL_PREFIXES
        .iter()
        .find_map(|prefix| value.strip_prefix(prefix))
    else {
        return false;
    };

    if payload.is_empty() {
        return false;
    }

    // Strict base64 character set automatically rejects quotes, parens, semicolons,
    // backslashes, whitespace, and control characters.
    if !payload
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
    {
        return false;
    }

    match BASE64_STANDARD.decode(payload) {
        Ok(decoded) => !decoded.is_empty() && decoded.len() <= MAX_BACKGROUND_IMAGE_BYTES,
        Err(_) => false,
    }
}

fn is_dir_writable(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }

    let seq = WRITE_PROBE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let probe = dir.join(format!(
        ".freshrbx-write-probe-{}-{seq}",
        std::process::id()
    ));

    match OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(file) => {
            drop(file);
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// Resolves the configuration directory using FreshRbx's portable-first strategy:
/// 1. If `exe_dir` contains `config.json` or `.portable`, use `exe_dir`.
/// 2. Else if `fallback_dir` already contains `config.json`, use `fallback_dir`.
/// 3. Else if `exe_dir` is writable, use `exe_dir` (portable by default).
/// 4. Else fall back to `fallback_dir`.
pub fn resolve_config_dir(
    exe_dir: Option<&Path>,
    fallback_dir: Option<&Path>,
) -> Result<PathBuf, String> {
    if let Some(exe) = exe_dir {
        if exe.join(CONFIG_FILENAME).is_file() || exe.join(PORTABLE_MARKER_FILENAME).exists() {
            return Ok(exe.to_path_buf());
        }
    }

    if let Some(fallback) = fallback_dir {
        if fallback.join(CONFIG_FILENAME).is_file() {
            return Ok(fallback.to_path_buf());
        }
    }

    if let Some(exe) = exe_dir {
        if is_dir_writable(exe) {
            return Ok(exe.to_path_buf());
        }
    }

    if let Some(fallback) = fallback_dir {
        return Ok(fallback.to_path_buf());
    }

    Err("Unable to resolve a configuration directory.".to_string())
}

fn can_hydrate_image_file(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file()
        || metadata.len() == 0
        || metadata.len() > MAX_BACKGROUND_IMAGE_BYTES as u64
    {
        return false;
    }
    let Ok(bytes) = fs::read(path) else {
        return false;
    };
    let ext = path.extension().and_then(|e| e.to_str());
    detect_image_mime(&bytes, ext).is_some()
}

/// Loads `config.json` from `dir`, sanitizes it, and gracefully hydrates `background_data_url`
/// from `background_path` if `background_data_url` is absent.
pub fn load_config_from_dir(dir: &Path) -> Result<ThemeConfig, String> {
    let config_path = dir.join(CONFIG_FILENAME);
    if !config_path.exists() {
        return Ok(ThemeConfig::default());
    }

    let raw =
        fs::read_to_string(&config_path).map_err(|e| format!("Failed to read config file: {e}"))?;
    let parsed: ThemeConfig =
        serde_json::from_str(&raw).map_err(|e| format!("Failed to parse config.json: {e}"))?;
    let mut config = parsed.sanitized();

    if config.background_data_url.is_none() {
        if let Some(bg_path_str) = config.background_path.as_deref() {
            let bg_path = Path::new(bg_path_str);
            if let Ok(metadata) = fs::metadata(bg_path) {
                if metadata.is_file() && metadata.len() <= MAX_BACKGROUND_IMAGE_BYTES as u64 {
                    if let Ok(bytes) = fs::read(bg_path) {
                        let ext = bg_path.extension().and_then(|e| e.to_str());
                        if let Ok(data_url) = encode_image_data_url(&bytes, ext) {
                            config.background_data_url = Some(data_url);
                        }
                    }
                }
            }
        }
    }

    Ok(config)
}

/// Persists `config` into `dir/config.json`.
///
/// Sanitizes all fields prior to writing. When `background_path` points to a readable, valid
/// image file on disk, `background_data_url` is omitted from the saved JSON so `config.json`
/// remains lightweight and clean while `load_config_from_dir` re-hydrates it on launch.
pub fn save_config_to_dir(dir: &Path, config: &ThemeConfig) -> Result<(), String> {
    fs::create_dir_all(dir)
        .map_err(|e| format!("Failed to create configuration directory: {e}"))?;

    let mut to_persist = config.sanitized();
    if let Some(bg_path_str) = to_persist.background_path.as_deref() {
        if can_hydrate_image_file(Path::new(bg_path_str)) {
            to_persist.background_data_url = None;
        }
    }

    let serialized = serde_json::to_string_pretty(&to_persist)
        .map_err(|e| format!("Failed to serialize configuration: {e}"))?;
    fs::write(dir.join(CONFIG_FILENAME), format!("{serialized}\n"))
        .map_err(|e| format!("Failed to write config.json: {e}"))?;

    Ok(())
}

/// Saves configuration to the resolved directory, falling back to `fallback_dir` if the
/// primary portable directory is read-only or cannot be written.
pub fn save_config_with_fallback(
    exe_dir: Option<&Path>,
    fallback_dir: Option<&Path>,
    config: &ThemeConfig,
) -> Result<PathBuf, String> {
    let primary = resolve_config_dir(exe_dir, fallback_dir)?;
    match save_config_to_dir(&primary, config) {
        Ok(()) => Ok(primary),
        Err(primary_err) => {
            if let Some(fallback) = fallback_dir {
                if fallback != primary {
                    save_config_to_dir(fallback, config)?;
                    return Ok(fallback.to_path_buf());
                }
            }
            Err(primary_err)
        }
    }
}

/// Loads `custom.css` from `dir`, returning an empty string if the file does not exist.
pub fn load_custom_css_from_dir(dir: &Path) -> Result<String, String> {
    let css_path = dir.join(CUSTOM_CSS_FILENAME);
    if !css_path.exists() {
        return Ok(String::new());
    }

    let metadata =
        fs::metadata(&css_path).map_err(|e| format!("Failed to inspect custom.css: {e}"))?;
    if metadata.len() > MAX_CUSTOM_CSS_BYTES as u64 {
        return Err(format!(
            "custom.css exceeds maximum size of {} KB.",
            MAX_CUSTOM_CSS_BYTES / 1024
        ));
    }

    fs::read_to_string(&css_path).map_err(|e| format!("Failed to read custom.css: {e}"))
}

/// Saves `custom.css` to `dir`, enforcing the 512 KiB size cap.
pub fn save_custom_css_to_dir(dir: &Path, css: &str) -> Result<(), String> {
    if css.len() > MAX_CUSTOM_CSS_BYTES {
        return Err(format!(
            "Custom CSS exceeds maximum size of {} KB.",
            MAX_CUSTOM_CSS_BYTES / 1024
        ));
    }

    fs::create_dir_all(dir)
        .map_err(|e| format!("Failed to create configuration directory: {e}"))?;
    fs::write(dir.join(CUSTOM_CSS_FILENAME), css)
        .map_err(|e| format!("Failed to write custom.css: {e}"))?;

    Ok(())
}

/// Saves `custom.css` to the resolved directory, falling back to `fallback_dir` if the
/// primary portable directory cannot be written.
pub fn save_custom_css_with_fallback(
    exe_dir: Option<&Path>,
    fallback_dir: Option<&Path>,
    css: &str,
) -> Result<PathBuf, String> {
    if css.len() > MAX_CUSTOM_CSS_BYTES {
        return Err(format!(
            "Custom CSS exceeds maximum size of {} KB.",
            MAX_CUSTOM_CSS_BYTES / 1024
        ));
    }

    let primary = resolve_config_dir(exe_dir, fallback_dir)?;
    match save_custom_css_to_dir(&primary, css) {
        Ok(()) => Ok(primary),
        Err(primary_err) => {
            if let Some(fallback) = fallback_dir {
                if fallback != primary {
                    save_custom_css_to_dir(fallback, css)?;
                    return Ok(fallback.to_path_buf());
                }
            }
            Err(primary_err)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    const SAMPLE_PNG: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01";
    const SAMPLE_JPEG: &[u8] = b"\xFF\xD8\xFF\xE0\x00\x10JFIF";
    const SAMPLE_GIF: &[u8] = b"GIF89a\x01\x00\x01\x00";
    const SAMPLE_WEBP: &[u8] = b"RIFF\x24\x00\x00\x00WEBPVP8 ";
    const SAMPLE_AVIF: &[u8] = b"\x00\x00\x00\x1cftypavif\x00\x00\x00\x00avifmif1";
    const SAMPLE_AVIF_MIF1: &[u8] = b"\x00\x00\x00\x1cftypmif1\x00\x00\x00\x00miafavif";

    #[test]
    fn default_config_serializes_as_camel_case() {
        let cfg = ThemeConfig::default();
        let value = serde_json::to_value(&cfg).expect("serialize default config");
        assert_eq!(value["preset"], "pitch-black");
        assert!(value["backgroundDataUrl"].is_null());
        assert!(value["backgroundPath"].is_null());
        assert_eq!(value["blurPx"], 12.0);
        assert!((value["overlayOpacity"].as_f64().unwrap() - 0.72).abs() < 1e-5);
        assert!((value["cardOpacity"].as_f64().unwrap() - 0.78).abs() < 1e-5);
        assert_eq!(value["accentColor"], "#e4e4e7");
    }

    #[test]
    fn partial_json_uses_defaults() {
        let parsed: ThemeConfig =
            serde_json::from_str(r#"{"preset": "obsidian-glass", "blurPx": 20}"#)
                .expect("deserialize partial config");
        assert_eq!(parsed.preset, "obsidian-glass");
        assert_eq!(parsed.blur_px, 20.0);
        assert_eq!(parsed.overlay_opacity, DEFAULT_OVERLAY_OPACITY);
        assert_eq!(parsed.card_opacity, DEFAULT_CARD_OPACITY);
        assert_eq!(parsed.accent_color, DEFAULT_ACCENT_COLOR);
        assert_eq!(parsed.background_data_url, None);
        assert_eq!(parsed.background_path, None);
    }

    #[test]
    fn sanitized_clamps_numbers_and_rejects_invalid_values() {
        let dirty = ThemeConfig {
            preset: "neon-malicious".to_string(),
            background_data_url: Some("javascript:alert(1)".to_string()),
            background_path: Some("   ".to_string()),
            blur_px: 999.0,
            overlay_opacity: -5.0,
            card_opacity: f32::NAN,
            accent_color: "red; background: url(evil)".to_string(),
            ..ThemeConfig::default()
        };

        let clean = dirty.sanitized();
        assert_eq!(clean.preset, DEFAULT_PRESET);
        assert_eq!(clean.background_data_url, None);
        assert_eq!(clean.background_path, None);
        assert_eq!(clean.blur_px, MAX_BLUR_PX);
        assert_eq!(clean.overlay_opacity, MIN_OVERLAY_OPACITY);
        assert_eq!(clean.card_opacity, DEFAULT_CARD_OPACITY);
        assert_eq!(clean.accent_color, DEFAULT_ACCENT_COLOR);

        let inf_dirty = ThemeConfig {
            blur_px: f32::INFINITY,
            overlay_opacity: f32::NEG_INFINITY,
            card_opacity: 0.01,
            accent_color: " #A1B2C3 ".to_string(),
            preset: "default".to_string(),
            ..ThemeConfig::default()
        };
        let inf_clean = inf_dirty.sanitized();
        assert_eq!(inf_clean.blur_px, DEFAULT_BLUR_PX);
        assert_eq!(inf_clean.overlay_opacity, DEFAULT_OVERLAY_OPACITY);
        assert_eq!(inf_clean.card_opacity, MIN_CARD_OPACITY);
        assert_eq!(inf_clean.accent_color, "#a1b2c3");
        assert_eq!(inf_clean.preset, "default");
    }

    #[test]
    fn detect_image_mime_validates_magic_bytes_and_rejects_fakes() {
        assert_eq!(
            detect_image_mime(SAMPLE_PNG, Some("png")),
            Some("image/png")
        );
        assert_eq!(
            detect_image_mime(SAMPLE_JPEG, Some("jpg")),
            Some("image/jpeg")
        );
        assert_eq!(
            detect_image_mime(SAMPLE_GIF, Some("gif")),
            Some("image/gif")
        );
        assert_eq!(
            detect_image_mime(SAMPLE_WEBP, Some("webp")),
            Some("image/webp")
        );
        assert_eq!(
            detect_image_mime(SAMPLE_AVIF, Some("avif")),
            Some("image/avif")
        );
        assert_eq!(
            detect_image_mime(SAMPLE_AVIF_MIF1, None),
            Some("image/avif")
        );

        // Reject SVG/HTML disguised with a .png extension
        assert_eq!(
            detect_image_mime(
                b"<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>",
                Some("png")
            ),
            None
        );
        assert_eq!(
            detect_image_mime(b"<!DOCTYPE html><html><body>xss</body></html>", Some("jpg")),
            None
        );
        // Reject PNG magic bytes if extension explicitly declares SVG/HTML
        assert_eq!(detect_image_mime(SAMPLE_PNG, Some("svg")), None);
        assert_eq!(detect_image_mime(SAMPLE_PNG, Some("html")), None);
    }

    #[test]
    fn encode_and_validate_image_data_url() {
        let data_url = encode_image_data_url(SAMPLE_PNG, Some("png")).expect("encode PNG");
        assert!(data_url.starts_with("data:image/png;base64,"));
        assert!(is_valid_image_data_url(&data_url));

        // Reject empty and oversized payloads
        assert!(encode_image_data_url(&[], Some("png")).is_err());
        let mut oversized = vec![0u8; MAX_BACKGROUND_IMAGE_BYTES + 1];
        oversized[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        assert!(encode_image_data_url(&oversized, Some("png")).is_err());

        // Reject SVG / non-image / CSS injection in data URLs
        assert!(!is_valid_image_data_url(
            "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="
        ));
        assert!(!is_valid_image_data_url(
            "data:text/html;base64,PGgxPkhlbGxvPC9oMT4="
        ));
        assert!(!is_valid_image_data_url("data:image/png;base64,"));
        assert!(!is_valid_image_data_url(
            "data:image/png;base64,iVBORw0KGgo=\");background:red;"
        ));
        assert!(!is_valid_image_data_url(
            "data:image/png;base64,iVBORw0KGgo=\n"
        ));
        assert!(!is_valid_image_data_url(
            "data:image/png;base64,iVBORw0KGgo='"
        ));
        assert!(!is_valid_image_data_url(
            "data:image/png;base64,***not-base64***"
        ));
    }

    #[test]
    fn resolve_config_dir_portable_and_fallback_precedence() {
        let exe_dir = TempDir::new().expect("exe temp dir");
        let fallback_dir = TempDir::new().expect("fallback temp dir");

        // 1. Fresh writable exe_dir -> portable by default
        let resolved = resolve_config_dir(Some(exe_dir.path()), Some(fallback_dir.path()))
            .expect("resolve writable exe_dir");
        assert_eq!(resolved, exe_dir.path());

        // 2. Existing fallback config.json (no exe_dir config/.portable) -> respects fallback_dir
        fs::write(fallback_dir.path().join(CONFIG_FILENAME), "{}").unwrap();
        let resolved = resolve_config_dir(Some(exe_dir.path()), Some(fallback_dir.path()))
            .expect("resolve existing fallback config");
        assert_eq!(resolved, fallback_dir.path());

        // 3. .portable marker in exe_dir overrides existing fallback config.json
        fs::write(exe_dir.path().join(PORTABLE_MARKER_FILENAME), "").unwrap();
        let resolved = resolve_config_dir(Some(exe_dir.path()), Some(fallback_dir.path()))
            .expect("resolve .portable marker");
        assert_eq!(resolved, exe_dir.path());

        // 4. exe_dir/config.json overrides existing fallback config.json even without .portable
        fs::remove_file(exe_dir.path().join(PORTABLE_MARKER_FILENAME)).unwrap();
        fs::write(exe_dir.path().join(CONFIG_FILENAME), "{}").unwrap();
        let resolved = resolve_config_dir(Some(exe_dir.path()), Some(fallback_dir.path()))
            .expect("resolve exe_dir config.json");
        assert_eq!(resolved, exe_dir.path());

        // 5. Missing/non-existent exe_dir falls back to fallback_dir
        let missing_dir = exe_dir.path().join("does-not-exist");
        let resolved = resolve_config_dir(Some(&missing_dir), Some(fallback_dir.path()))
            .expect("fallback on non-existent exe_dir");
        assert_eq!(resolved, fallback_dir.path());

        // 6. None for both returns error
        assert!(resolve_config_dir(None, None).is_err());
    }

    #[test]
    fn config_persistence_round_trip_and_background_rehydration() {
        let dir = TempDir::new().expect("temp dir");
        let bg_file = dir.path().join("wallpaper.png");
        fs::write(&bg_file, SAMPLE_PNG).expect("write wallpaper");
        let expected_data_url =
            encode_image_data_url(SAMPLE_PNG, Some("png")).expect("encode sample png");

        let cfg = ThemeConfig {
            preset: "obsidian-glass".to_string(),
            background_data_url: Some(expected_data_url.clone()),
            background_path: Some(bg_file.to_string_lossy().into_owned()),
            blur_px: 18.5,
            overlay_opacity: 0.65,
            card_opacity: 0.82,
            accent_color: "#22C55E".to_string(),
            start_fullscreen: false,
            close_to_tray: false,
            auto_hide_on_play: true,
        };

        save_config_to_dir(dir.path(), &cfg).expect("save config");

        // Stored JSON should omit large inline data URL when background_path is valid on disk
        let stored_raw = fs::read_to_string(dir.path().join(CONFIG_FILENAME)).expect("read json");
        let stored_val: serde_json::Value = serde_json::from_str(&stored_raw).expect("parse json");
        assert!(stored_val["backgroundDataUrl"].is_null());
        assert_eq!(stored_val["accentColor"], "#22c55e");
        assert_eq!(stored_val["startFullscreen"], false);
        assert_eq!(stored_val["closeToTray"], false);

        // Loading automatically re-hydrates background_data_url from background_path
        let loaded = load_config_from_dir(dir.path()).expect("load config");
        assert_eq!(loaded.preset, "obsidian-glass");
        assert_eq!(loaded.background_data_url, Some(expected_data_url));
        assert_eq!(loaded.blur_px, 18.5);
        assert_eq!(loaded.accent_color, "#22c55e");
        assert!(!loaded.start_fullscreen);
        assert!(!loaded.close_to_tray);
        assert!(loaded.auto_hide_on_play);

        // If the wallpaper file is later removed, loading still succeeds gracefully
        fs::remove_file(&bg_file).unwrap();
        let loaded_missing_bg = load_config_from_dir(dir.path()).expect("load without bg");
        assert_eq!(loaded_missing_bg.background_data_url, None);
    }

    #[test]
    fn custom_css_persistence_and_size_limit() {
        let dir = TempDir::new().expect("temp dir");

        assert_eq!(load_custom_css_from_dir(dir.path()).unwrap(), "");

        let css = "body { background-color: #000000 !important; }\n";
        save_custom_css_to_dir(dir.path(), css).expect("save custom css");
        assert_eq!(load_custom_css_from_dir(dir.path()).unwrap(), css);

        let oversized_css = "a".repeat(MAX_CUSTOM_CSS_BYTES + 1);
        assert!(save_custom_css_to_dir(dir.path(), &oversized_css).is_err());
    }
}
