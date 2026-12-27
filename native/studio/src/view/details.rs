use super::*;
#[cfg(not(target_arch = "wasm32"))]
use rune::SurfaceFit;

// These URLs come from the app's asset manifest, not a message, account
// response, document or selected file.
fn image(s: &Workspace, p: Paint, url: &str, action: Option<&str>, key: &str) -> Option<El> {
    crate::artwork::resource(url)?;
    let tool = s
        .data
        .tools
        .iter()
        .find(|t| Some(t.id.as_str()) == action && !t.disabled);
    let frame = if let Some(tool) = tool {
        let id = tool.id.clone();
        hit(key, &tool.label, p)
            .help(&tool.label)
            .on_press(move |s: &mut Workspace, tx: &mut Tx| s.activate(&id, tx))
    } else {
        el().key(key.to_owned())
    };
    #[cfg(target_arch = "wasm32")]
    return Some(frame.radius(10.));
    #[cfg(not(target_arch = "wasm32"))]
    {
        let fit = if key == "portrait" {
            SurfaceFit::Fit
        } else {
            SurfaceFit::Fill
        };
        let side = if key == "portrait" { 100. } else { 320. };
        let image = crate::artwork::load(s.images.as_ref()?, url, side)?;
        Some(frame.radius(10.).pixels_fit(image.pixels(), fit))
    }
}

pub(super) fn backdrop(s: &Workspace, p: Paint, stage: El) -> El {
    let Some(url) = s.data.art.as_ref().and_then(|a| a.background.as_deref()) else {
        return stage;
    };
    if crate::artwork::resource(url).is_none() {
        return stage;
    }
    #[cfg(not(target_arch = "wasm32"))]
    let Some(picture) = s
        .images
        .as_ref()
        .and_then(|cache| crate::artwork::load(cache, url, 1024.))
    else {
        return stage;
    };
    let layer = col().key("backdrop").grow(1.).shrink().min_w(0.).h_full();
    #[cfg(not(target_arch = "wasm32"))]
    let layer = layer.pixels_fit(picture.pixels(), SurfaceFit::Fill);
    layer.child(
        stage
            .w_full()
            .fill(p.canvas.alpha(if p.dark { 0.83 } else { 0.87 })),
    )
}

pub(super) fn welcome(s: &Workspace, p: Paint) -> Option<El> {
    let art = s.data.art.as_ref()?;
    if p.height < 560. || !s.search.text.is_empty() {
        return None;
    }
    let picture = art
        .image
        .as_deref()
        .and_then(|url| image(s, p, url, art.image_tool.as_deref(), "art"));
    let portrait = if s.data.active.is_none() {
        art.portrait
            .as_deref()
            .and_then(|url| image(s, p, url, art.portrait_tool.as_deref(), "portrait"))
    } else {
        None
    };
    let names = art.title.as_deref().filter(|title| !title.is_empty());
    if picture.is_none() && portrait.is_none() && names.is_none() {
        return None;
    }
    let mut strip = row()
        .key("welcome")
        .w_full()
        .center_y()
        .gap(8.)
        .padding(7.)
        .radius(12.)
        .fill(p.field);
    if let Some(icon) = portrait {
        strip = strip.child(icon.size(44., 44.));
    }
    if let Some(title) = names {
        let mut message = col().grow(1.).shrink().min_w(0.).px(3.).gap(5.).child(
            text(title.to_owned())
                .font(LABEL)
                .color(p.ink)
                .wrap()
                .w_full(),
        );
        if let Some(subtitle) = &art.subtitle {
            message = message.child(line(subtitle, CAPTION, p.muted).w_full().help(subtitle));
        }
        strip = strip.child(message);
    }
    if let Some(picture) = picture {
        let tile = if names.is_some() {
            picture.w(if p.compact { 110. } else { 91. })
        } else {
            picture.grow(1.)
        };
        strip = strip.child(tile.h(if p.compact { 74. } else { 84. }));
    }
    Some(strip)
}

pub(super) fn portrait(s: &Workspace, p: Paint) -> Option<El> {
    let art = s.data.art.as_ref()?;
    let icon = image(
        s,
        p,
        art.portrait.as_deref()?,
        art.portrait_tool.as_deref(),
        "portrait",
    )?;
    Some(icon.size(42., 42.))
}

pub(super) fn status(s: &Workspace, p: Paint) -> Option<El> {
    let mode = s.data.mode.as_deref().filter(|v| !v.is_empty());
    let branch = s.data.branch.as_deref().filter(|v| !v.is_empty());
    let usage = s.data.usage.as_ref().filter(|v| !v.label.is_empty());
    if mode.is_none() && branch.is_none() && usage.is_none() {
        return None;
    }
    let mut strip = row()
        .key("vitals")
        .w_full()
        .center_y()
        .px(if p.compact { 12. } else { 22. })
        .pb(5.)
        .gap(10.);
    if let Some(title) = mode {
        strip = strip.child(
            row()
                .key("mode")
                .px(8.)
                .py(4.)
                .radius(6.)
                .fill(p.accent.alpha(0.14))
                .child(line(title, LABEL, p.ink).help(title)),
        );
    }
    if let Some(title) = branch {
        strip = strip.child(line(title, CAPTION, p.muted).help(title));
    }
    strip = strip.child(el().grow(1.));
    if let Some(info) = usage {
        if let Some(n) = info.fraction.filter(|n| n.is_finite())
            && p.width >= 510.
        {
            let color = if n >= 0.9 { p.alert } else { p.accent };
            strip = strip.child(
                row()
                    .key("budget")
                    .size(65., 5.)
                    .radius(2.5)
                    .fill(p.raised)
                    .child(el().size(65. * n.clamp(0., 1.), 5.).radius(2.5).fill(color)),
            );
        }
        strip = strip.child(line(&info.label, CAPTION, p.muted).help(&info.label));
    }
    Some(strip)
}
