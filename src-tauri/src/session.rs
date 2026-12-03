use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::WebviewWindow;

const POLL_INTERVAL: Duration = Duration::from_millis(1_000);
const LAUNCH_GRACE: Duration = Duration::from_secs(120);
const EXIT_CONFIRMATIONS: u32 = 5;

/// Shared runtime switches mirrored from `ThemeConfig` so the navigation and window
/// event handlers can read them without blocking on disk I/O.
pub struct RuntimeState {
    pub close_to_tray: AtomicBool,
    pub auto_hide_on_play: AtomicBool,
    pub session_watch_running: AtomicBool,
    pub panel_hidden_for_play: AtomicBool,
}

impl RuntimeState {
    #[must_use]
    pub fn new(close_to_tray: bool, auto_hide_on_play: bool) -> Self {
        Self {
            close_to_tray: AtomicBool::new(close_to_tray),
            auto_hide_on_play: AtomicBool::new(auto_hide_on_play),
            session_watch_running: AtomicBool::new(false),
            panel_hidden_for_play: AtomicBool::new(false),
        }
    }

    #[must_use]
    pub fn close_to_tray(&self) -> bool {
        self.close_to_tray.load(Ordering::Relaxed)
    }

    #[must_use]
    pub fn auto_hide_on_play(&self) -> bool {
        self.auto_hide_on_play.load(Ordering::Relaxed)
    }
}

/// Polls for a live Roblox game window and restores the FreshRbx panel once the player
/// leaves the experience. Returns immediately if a watch is already running.
pub fn watch_session(window: WebviewWindow, state: Arc<RuntimeState>) {
    if state.session_watch_running.swap(true, Ordering::SeqCst) {
        return;
    }

    std::thread::spawn(move || {
        let started = Instant::now();
        let mut saw_game = false;
        let mut missed = 0_u32;

        while started.elapsed() < LAUNCH_GRACE || saw_game {
            std::thread::sleep(POLL_INTERVAL);

            if game_window_present() {
                saw_game = true;
                missed = 0;
                continue;
            }

            if saw_game {
                missed += 1;
                if missed >= EXIT_CONFIRMATIONS {
                    break;
                }
            }
        }

        restore_panel(&window, &state);
        state.session_watch_running.store(false, Ordering::SeqCst);
    });
}

fn restore_panel(window: &WebviewWindow, state: &RuntimeState) {
    // Only raise the panel when the play hand-off is what hid it, so a panel the player
    // deliberately opened during a session never gets its focus stolen at game exit.
    if !state.panel_hidden_for_play.swap(false, Ordering::SeqCst) {
        return;
    }
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

#[cfg(windows)]
fn game_window_present() -> bool {
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM, TRUE};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowTextLengthW, GetWindowThreadProcessId, IsWindowVisible,
    };

    struct Probe {
        pids: Vec<u32>,
        matched: bool,
    }

    unsafe extern "system" fn on_window(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let probe = &mut *(lparam.0 as *mut Probe);
        let mut pid = 0_u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        // An idle client still owns hidden top-levels (a titled "Default IME" and an
        // untitled "SystrayIcon"), so visibility is what separates a live game from a tray.
        if probe.pids.contains(&pid)
            && IsWindowVisible(hwnd).0 != 0
            && GetWindowTextLengthW(hwnd) > 0
        {
            probe.matched = true;
        }
        TRUE
    }

    let player_pids = match roblox_player_pids() {
        Ok(pids) if !pids.is_empty() => pids,
        _ => return false,
    };

    let mut probe = Probe {
        pids: player_pids,
        matched: false,
    };

    let result = unsafe { EnumWindows(Some(on_window), LPARAM(&mut probe as *mut Probe as isize)) };

    result.is_ok() && probe.matched
}

#[cfg(windows)]
fn roblox_player_pids() -> Result<Vec<u32>, ()> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };

    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).map_err(|_| ())?;
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };

        let mut pids = Vec::new();
        if Process32FirstW(snapshot, &mut entry).is_ok() {
            loop {
                if exe_matches(&entry.szExeFile) {
                    pids.push(entry.th32ProcessID);
                }
                if Process32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }

        let _ = CloseHandle(snapshot);
        Ok(pids)
    }
}

/// Matches the Roblox client executable case-insensitively; it is always UTF-16 NUL terminated.
#[cfg(windows)]
fn exe_matches(raw: &[u16; 260]) -> bool {
    let end = raw.iter().position(|&c| c == 0).unwrap_or(raw.len());
    let name = String::from_utf16_lossy(&raw[..end]);
    name.eq_ignore_ascii_case("RobloxPlayerBeta.exe")
}

#[cfg(not(windows))]
fn game_window_present() -> bool {
    false
}
