use url::Url;

const ALLOWED_INTERNAL_DOMAINS: [&str; 3] = ["roblox.com", "rbxcdn.com", "arkoselabs.com"];

/// Security classification for any navigation request inside the FreshRbx WebView.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NavigationAction {
    /// Permit navigation inside the embedded FreshRbx WebView.
    AllowInternal,
    /// Hand off custom Roblox client protocol (`roblox-player:` / `roblox:`) to the OS launcher.
    LaunchProtocol,
    /// Open untrusted external HTTP(S) destinations in the user's default system browser.
    OpenExternal,
    /// Block dangerous or unexpected URI schemes completely.
    Block,
}

fn is_allowed_internal_host(host: &str) -> bool {
    if host.is_empty() || host.starts_with('.') {
        return false;
    }

    let lowered = host.to_ascii_lowercase();
    ALLOWED_INTERNAL_DOMAINS.iter().any(|domain| {
        lowered == *domain
            || (lowered.len() > domain.len()
                && lowered.ends_with(domain)
                && lowered.as_bytes()[lowered.len() - domain.len() - 1] == b'.')
    })
}

/// Classifies a navigation target URL according to FreshRbx's strict security boundary.
#[must_use]
pub fn classify_navigation(url: &Url) -> NavigationAction {
    match url.scheme() {
        "roblox-player" | "roblox" => NavigationAction::LaunchProtocol,
        "about" => {
            if url.as_str() == "about:blank" {
                NavigationAction::AllowInternal
            } else {
                NavigationAction::Block
            }
        }
        "https" => match url.host_str() {
            Some(host) if is_allowed_internal_host(host) => NavigationAction::AllowInternal,
            Some(_) => NavigationAction::OpenExternal,
            None => NavigationAction::Block,
        },
        "http" => {
            if url.host_str().is_some() {
                NavigationAction::OpenExternal
            } else {
                NavigationAction::Block
            }
        }
        _ => NavigationAction::Block,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn classify(raw: &str) -> NavigationAction {
        let parsed = Url::parse(raw).expect("valid test URL");
        classify_navigation(&parsed)
    }

    #[test]
    fn launches_roblox_client_protocols() {
        assert_eq!(
            classify("roblox-player:1+launchmode:play+gameinfo:abc+placelauncherurl:https%3A%2F%2Fassetgame.roblox.com"),
            NavigationAction::LaunchProtocol
        );
        assert_eq!(
            classify("roblox://experiences/start?placeId=12345"),
            NavigationAction::LaunchProtocol
        );
    }

    #[test]
    fn allows_roblox_cdn_and_captcha_https_domains() {
        assert_eq!(
            classify("https://www.roblox.com/home"),
            NavigationAction::AllowInternal
        );
        assert_eq!(
            classify("https://roblox.com/"),
            NavigationAction::AllowInternal
        );
        assert_eq!(
            classify("https://create.roblox.com/dashboard"),
            NavigationAction::AllowInternal
        );
        assert_eq!(
            classify("https://auth.roblox.com/v2/login"),
            NavigationAction::AllowInternal
        );
        assert_eq!(
            classify("https://tr.rbxcdn.com/assets/icon.png"),
            NavigationAction::AllowInternal
        );
        assert_eq!(
            classify("https://rbxcdn.com/"),
            NavigationAction::AllowInternal
        );
        assert_eq!(
            classify("https://roblox-api.arkoselabs.com/fc/gc/"),
            NavigationAction::AllowInternal
        );
        assert_eq!(
            classify("https://arkoselabs.com/"),
            NavigationAction::AllowInternal
        );
        assert_eq!(classify("about:blank"), NavigationAction::AllowInternal);
    }

    #[test]
    fn rejects_subdomain_spoofing_to_external_browser() {
        assert_eq!(
            classify("https://evilroblox.com/login"),
            NavigationAction::OpenExternal
        );
        assert_eq!(
            classify("https://roblox.com.evil.com/home"),
            NavigationAction::OpenExternal
        );
        assert_eq!(
            classify("https://notrbxcdn.com/a.js"),
            NavigationAction::OpenExternal
        );
        assert_eq!(
            classify("https://arkoselabs.com.attacker.org/"),
            NavigationAction::OpenExternal
        );
    }

    #[test]
    fn routes_external_and_plaintext_http_to_external_browser() {
        assert_eq!(
            classify("https://discord.gg/roblox"),
            NavigationAction::OpenExternal
        );
        assert_eq!(
            classify("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
            NavigationAction::OpenExternal
        );
        assert_eq!(
            classify("http://www.roblox.com/home"),
            NavigationAction::OpenExternal
        );
        assert_eq!(
            classify("http://example.com/"),
            NavigationAction::OpenExternal
        );
    }

    #[test]
    fn blocks_dangerous_and_unsupported_schemes() {
        assert_eq!(
            classify("file:///C:/Windows/System32/cmd.exe"),
            NavigationAction::Block
        );
        assert_eq!(classify("javascript:alert(1)"), NavigationAction::Block);
        assert_eq!(
            classify("data:text/html,<script>alert(1)</script>"),
            NavigationAction::Block
        );
        assert_eq!(
            classify("ftp://files.example.com/archive.zip"),
            NavigationAction::Block
        );
        assert_eq!(classify("vbscript:msgbox(1)"), NavigationAction::Block);
        assert_eq!(classify("about:srcdoc"), NavigationAction::Block);
    }
}
