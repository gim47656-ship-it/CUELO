//! The host sends logical artwork names, never filesystem paths. The renderer
//! reads only images installed together with the application, not the cwd.
#[cfg(not(target_arch = "wasm32"))]
use rune::{Image, ImageCache};

pub fn resource(url: &str) -> Option<&str> {
    let name = url.strip_prefix("/assets/")?;
    if !name.split('/').all(|part| {
        !part.is_empty()
            && !part.starts_with('.')
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
    }) {
        return None;
    }
    [".webp", ".png", ".jpg", ".jpeg", ".avif"]
        .iter()
        .any(|ext| name.ends_with(ext))
        .then_some(name)
}

#[cfg(not(target_arch = "wasm32"))]
mod packaged {
    use super::*;
    use serde::Deserialize;
    use std::collections::HashMap;
    use std::path::PathBuf;
    use std::sync::OnceLock;

    #[derive(Deserialize)]
    struct Asset {
        file: String,
    }
    struct Catalog {
        files: HashMap<String, PathBuf>,
    }

    impl Catalog {
        fn open() -> Option<Self> {
            let exe = std::env::current_exe().ok()?;
            let studio = exe.parent()?;
            if studio.file_name()? != "studio" {
                return None;
            }
            let resources = studio.parent()?;
            let packed = resources.join("app.asar.unpacked");
            let root = if packed.is_dir() {
                packed.as_path()
            } else {
                resources.parent()?
            };
            let root = root.join("dist/renderer").canonicalize().ok()?;
            let manifest = std::fs::read(root.join("theme-files.json")).ok()?;
            let assets: HashMap<String, Asset> = serde_json::from_slice(&manifest).ok()?;
            let mut files = HashMap::new();
            for (key, asset) in assets {
                let Some((_, name)) = key.rsplit_once("/assets/") else {
                    continue;
                };
                if !asset.file.starts_with("assets/") || !asset.file.ends_with(".webp") {
                    continue;
                }
                if let Ok(path) = root.join(asset.file).canonicalize()
                    && path.starts_with(&root)
                {
                    files.insert(name.to_owned(), path);
                }
            }
            // Vite copies public scenery unchanged, outside the fingerprinted manifest.
            for dir in ["", "travel"] {
                let Ok(entries) = std::fs::read_dir(root.join(dir)) else {
                    continue;
                };
                for entry in entries.flatten() {
                    let file = entry.path();
                    if file.extension().is_none_or(|ext| ext != "webp") {
                        continue;
                    }
                    if let Ok(path) = file.canonicalize()
                        && path.starts_with(&root)
                    {
                        files.insert(file.strip_prefix(&root).ok()?.to_str()?.to_owned(), path);
                    }
                }
            }
            Some(Self { files })
        }
    }

    pub fn load(cache: &ImageCache, url: &str, side: f32) -> Option<Image> {
        static CATALOG: OnceLock<Option<Catalog>> = OnceLock::new();
        let name = resource(url)?;
        let catalog = CATALOG.get_or_init(Catalog::open).as_ref()?;
        let path = catalog.files.get(name)?;
        Some(cache.file_scaled(path, side, 1.))
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub use packaged::load;
