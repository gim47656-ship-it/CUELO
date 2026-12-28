//! CUELO's retained workspace. Native windows and browser surfaces use the
//! same elements, input handlers, command model and per-mount editor state.
#![forbid(unsafe_code)]
#[cfg(target_arch = "wasm32")]
extern crate rune_el as rune;
mod artwork;
mod state;
#[cfg(test)]
mod tests;
mod tildes;
mod view;
pub mod wire;

#[cfg(not(target_arch = "wasm32"))]
use rune::{App, AppSpec};
#[cfg(not(target_arch = "wasm32"))]
use state::{Dispatch, Workspace};
#[cfg(not(target_arch = "wasm32"))]
use wire::Frame;

#[cfg(not(target_arch = "wasm32"))]
fn application(frame: Frame, dispatch: Dispatch) -> App<Workspace> {
    let spec = AppSpec {
        min_size: Some((360.0, 350.0)),
        setup: Some(|s: &mut Workspace, waker| s.images = Some(rune::ImageCache::new(waker))),
        poll: Some(Workspace::poll),
        ..AppSpec::without_init(frame.title.clone(), (1180.0, 800.0), view::workspace)
    };
    spec.with_state(Workspace::new(frame, dispatch))
        .on_key_capture(Workspace::key)
        .on_focus(|s, focused, _| {
            if !focused {
                s.flush_draft();
            }
            s.focused(focused);
        })
        .on_quit(|s, _| s.flush_draft())
}

#[cfg(not(target_arch = "wasm32"))]
pub fn desktop(
    first: Frame,
    updates: impl Iterator<Item = Result<Frame, String>> + Send + 'static,
) -> Result<(), String> {
    use std::io::Write;
    let app = application(
        first,
        Box::new(|action| {
            let json = serde_json::to_string(action).map_err(|e| e.to_string())?;
            writeln!(std::io::stdout().lock(), "{json}").map_err(|e| e.to_string())
        }),
    );
    let handle = app.handle();
    std::thread::Builder::new()
        .name("workspace-input".into())
        .spawn(move || {
            for result in updates {
                match result {
                    Ok(frame) => {
                        if frame.raise {
                            handle.show();
                            handle.focus();
                        }
                        handle.update(move |s, tx| s.apply(frame, tx));
                    }
                    Err(error) => {
                        eprintln!("[workspace] {error}");
                        handle.update(move |s, _| s.notice = Some(error));
                    }
                }
            }
            handle.quit();
        })
        .map_err(|err| err.to_string())?;
    app.try_run()
}

#[cfg(target_arch = "wasm32")]
mod browser;
