// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Per-page title, description and link-preview tags for public pages.
//!
//! The React app sets the title in the browser, but link previews (iMessage,
//! Slack, Facebook, LinkedIn, X) read the HTML the server sends and run no
//! scripts, so every shared link showed the generic Menustead tags from
//! `index.html`. For the pages listed here the server rewrites those tags in
//! `index.html` before sending it.

use std::sync::LazyLock;

use regex::{Captures, Regex};

use crate::email::esc;

/// A public page's own title, description and share picture.
pub struct PageMeta {
    pub title: &'static str,
    pub description: &'static str,
    /// A 1200 × 630 file in `client/public/`.
    pub image: &'static str,
    /// What the picture says, for people who can't see it.
    pub image_alt: &'static str,
}

/// The free cake price calculator. Keep in step with `TITLE` and
/// `DESCRIPTION` in `client/src/pages/CakePriceCalculator.tsx`.
pub const CAKE_CALCULATOR: PageMeta = PageMeta {
    title: "Free cake price calculator | Menustead",
    description: "Price a custom cake from what it really costs: ingredients, supplies, your time, \
                  overhead and profit, with servings by tier, delivery, tax, deposit and a customer \
                  quote. Free, no sign-up.",
    image: "/og-cake-calculator.png",
    image_alt: "Menustead: what should that cake cost? A free cake price calculator.",
};

/// The home page, `/welcome`, where signed-out visitors to the site's root
/// land. These are also the tags in `client/index.html`.
pub const WELCOME: PageMeta = PageMeta {
    title: "Menustead | Software for private chefs and home bakers",
    description: "Clients, menus, grocery lists, quotes, invoices and profit in one web app, for \
                  private chefs and home bakers. Try the free cake price calculator, no account \
                  needed.",
    image: "/og-image.png",
    image_alt: "Menustead: run your home food business from your phone.",
};

/// What's stored and who can see it. Keep in step with `TITLE` and
/// `DESCRIPTION` in `client/src/pages/Privacy.tsx`.
pub const PRIVACY: PageMeta = PageMeta {
    title: "Privacy and your data | Menustead",
    description: "What Menustead stores for private chefs, home bakers and their clients, who can \
                  see it, which outside services it uses, and how to export or delete it.",
    image: "/og-privacy.png",
    image_alt: "Menustead: what we store, who can see it, and how to take it with you.",
};

/// The page's own tags, if `path` is one of the public pages that has them.
pub fn for_path(path: &str) -> Option<&'static PageMeta> {
    match path.trim_end_matches('/') {
        "/cake-price-calculator" => Some(&CAKE_CALCULATOR),
        "" | "/welcome" => Some(&WELCOME),
        "/privacy" => Some(&PRIVACY),
        _ => None,
    }
}

/// Where share pictures are served: previews need a full address, as in `index.html`.
const SITE_URL: &str = "https://menustead.com";

static TITLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<title>.*?</title>").expect("regex"));
/// `<meta name="description" …>`, `<meta property="og:title" …>` and the
/// like, with the attribute that names the tag before `content`, as in
/// `index.html`.
static META: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)(<meta\s+(?:name|property)="(description|og:title|og:description|og:image|og:image:alt|twitter:title|twitter:description|twitter:image)"\s+content=")[^"]*(")"#,
    )
    .expect("regex")
});

/// `html` with its title, description, Open Graph and Twitter tags set to
/// `meta`'s. Tags that `html` doesn't have are left out, not added.
pub fn apply(html: &str, meta: &PageMeta) -> String {
    let title = esc(meta.title);
    let description = esc(meta.description);
    let image = format!("{SITE_URL}{}", meta.image);
    let image_alt = esc(meta.image_alt);
    let html = TITLE.replace(html, format!("<title>{title}</title>").as_str());
    META.replace_all(&html, |c: &Captures| {
        let value = match c[2].to_ascii_lowercase().as_str() {
            "description" | "og:description" | "twitter:description" => &description,
            "og:image" | "twitter:image" => &image,
            "og:image:alt" => &image_alt,
            _ => &title,
        };
        format!("{}{value}{}", &c[1], &c[3])
    })
    .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    const INDEX: &str = r#"<head>
    <title>Menustead — for home &amp; personal chefs</title>
    <meta name="description" content="Generic." />
    <meta property="og:title" content="Menustead — for home &amp; personal chefs" />
    <meta property="og:description" content="Generic." />
    <meta property="og:type" content="website" />
    <meta property="og:image" content="https://menustead.com/og-image.png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:alt" content="Generic." />
    <meta name="twitter:card" content="summary" />
    <meta name="twitter:image" content="https://menustead.com/og-image.png" />
    <meta name="twitter:title" content="Menustead" />
    <meta name="twitter:description" content="Generic." />
</head>"#;

    #[test]
    fn rewrites_every_preview_tag() {
        let out = apply(INDEX, &CAKE_CALCULATOR);
        assert!(out.contains("<title>Free cake price calculator | Menustead</title>"));
        for tag in ["og:title", "twitter:title"] {
            assert!(
                out.contains(&format!(
                    r#""{tag}" content="Free cake price calculator | Menustead""#
                )),
                "{tag}: {out}"
            );
        }
        assert_eq!(
            out.matches("Price a custom cake from what it really costs")
                .count(),
            3
        );
        assert!(!out.contains("Generic."));
        assert_eq!(
            out.matches("https://menustead.com/og-cake-calculator.png")
                .count(),
            2
        );
        assert!(out.contains(r#""og:image:alt" content="Menustead: what should that cake cost?"#));
        // Tags it doesn't own are kept as they were.
        assert!(out.contains(r#"<meta property="og:image:width" content="1200" />"#));
        assert!(out.contains(r#"<meta property="og:type" content="website" />"#));
        assert!(out.contains(r#"<meta name="twitter:card" content="summary" />"#));
    }

    #[test]
    fn escapes_and_matches_only_its_pages() {
        let meta = PageMeta {
            title: r#"A "b" & <c>"#,
            description: "d",
            image: "/i.png",
            image_alt: "a",
        };
        let out = apply(INDEX, &meta);
        assert!(out.contains("<title>A &quot;b&quot; &amp; &lt;c&gt;</title>"));
        assert!(for_path("/cake-price-calculator").is_some());
        assert!(for_path("/cake-price-calculator/").is_some());
        assert_eq!(for_path("/welcome").map(|m| m.title), Some(WELCOME.title));
        assert!(for_path("/clients/42").is_none());
        assert_eq!(for_path("/").map(|m| m.title), Some(WELCOME.title));
        assert_eq!(for_path("/privacy").map(|m| m.title), Some(PRIVACY.title));
        assert!(for_path("/login").is_none());
    }
}
