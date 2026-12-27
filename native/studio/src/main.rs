#![deny(unsafe_code)]
use cuelo_studio::wire::Frame;
use std::io::{self, BufRead};

// Rune opens X connections from several threads at startup. Without XAUTHORITY,
// libXau builds the default path in one static buffer that it frees and rewrites
// without a lock, which corrupted the heap in about one of twenty launches. A set
// variable is returned as is, so supply the same default path up front.
#[cfg(target_os = "linux")]
#[allow(unsafe_code)]
fn pin_x_authority() {
    if std::env::var_os("XAUTHORITY").is_some() {
        return;
    }
    if let Some(mut path) = std::env::var_os("HOME") {
        path.push("/.Xauthority");
        // SAFETY: main calls this first, before the process has a second thread.
        unsafe { std::env::set_var("XAUTHORITY", path) };
    }
}

// The application ID comes from the installed launcher, never a server
// message or conversation title. Standalone tools have no enclosing bundle.
fn configure_window() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    if !exe.ends_with("resources/studio/cuelo-studio") {
        return Ok(());
    }
    let id =
        std::fs::read_to_string(exe.with_file_name("desktop.id")).map_err(|e| e.to_string())?;
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-_".contains(&c))
    {
        return Err("Invalid installed desktop ID".into());
    }
    rune::set_app_id(id);
    rune::set_app_icon(std::fs::read(exe.with_file_name("icon.png")).map_err(|e| e.to_string())?)
}

fn run() -> Result<(), String> {
    let mut frames = io::BufReader::new(io::stdin())
        .lines()
        .map(|line| Frame::parse(&line.map_err(|e| e.to_string())?));
    let frame = frames.next().ok_or("No workspace state supplied")??;
    configure_window()?;
    cuelo_studio::desktop(frame, frames)
}

fn main() {
    #[cfg(target_os = "linux")]
    pin_x_authority();
    if let Err(error) = run() {
        eprintln!("[workspace] {error}");
        std::process::exit(1);
    }
}
