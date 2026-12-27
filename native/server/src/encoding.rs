/// Encodings for the three representations of a built, immutable resource.
/// Do not apply this policy to responses with account or session data.
#[derive(Clone, Copy, PartialEq, Debug)]
#[repr(u8)]
pub enum Coding {
    Identity = 0,
    Gzip = 1,
    Brotli = 2,
}

pub fn preferred(header: &str) -> Coding {
    let (mut br, mut gzip, mut wildcard, mut plain) = (None, None, 0., 0.);
    for part in header.split(',') {
        let mut fields = part.split(';');
        let name = fields.next().unwrap_or_default().trim();
        let quality = fields
            .find_map(|param| {
                let (key, value) = param.split_once('=')?;
                if !key.trim().eq_ignore_ascii_case("q") {
                    return None;
                }
                Some(
                    value
                        .trim()
                        .parse::<f32>()
                        .ok()
                        .filter(|q| (0.0..=1.0).contains(q))
                        .unwrap_or(0.),
                )
            })
            .unwrap_or(1.);
        if name.eq_ignore_ascii_case("br") {
            br = Some(quality);
        } else if name.eq_ignore_ascii_case("gzip") {
            gzip = Some(quality);
        } else if name.eq_ignore_ascii_case("identity") {
            plain = quality;
        } else if name == "*" {
            wildcard = quality;
        }
    }
    let br = br.unwrap_or(wildcard);
    let gzip = gzip.unwrap_or(wildcard);
    if br > 0. && br >= gzip && br >= plain {
        Coding::Brotli
    } else if gzip > 0. && gzip >= plain {
        Coding::Gzip
    } else {
        Coding::Identity
    }
}
