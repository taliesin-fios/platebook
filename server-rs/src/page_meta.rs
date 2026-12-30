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

/// A public page's own title and description.
pub struct PageMeta {
    pub title: &'static str,
    pub description: &'static str,
}

/// The free cake price calculator. Keep in step with `TITLE` and
/// `DESCRIPTION` in `client/src/pages/CakePriceCalculator.tsx`.
pub const CAKE_CALCULATOR: PageMeta = PageMeta {
    title: "Free cake price calculator | Menustead",
    description: "Price a custom cake from what it really costs: ingredients, supplies, your time, \
                  overhead and profit, with servings by tier, delivery, tax, deposit and a customer \
                  quote. Free, no sign-up.",
};

/// The welcome page, where signed-out visitors to the site's root land.
pub const WELCOME: PageMeta = PageMeta {
    title: "Menustead | Software for personal chefs who cook for households",
    description: "Every household you cook for, in one place: allergies and preferences, scaled \
                  recipes, a grocery list per cook day, meal-plan PDFs and invoices. Made for \
                  personal chefs, and it works in a phone browser.",
};

/// The page's own tags, if `path` is one of the public pages that has them.
pub fn for_path(path: &str) -> Option<&'static PageMeta> {
    match path.trim_end_matches('/') {
        "/cake-price-calculator" => Some(&CAKE_CALCULATOR),
        "/welcome" => Some(&WELCOME),
        _ => None,
    }
}

static TITLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)<title>.*?</title>").expect("regex"));
/// `<meta name="description" …>`, `<meta property="og:title" …>` and the
/// like, with the attribute that names the tag before `content`, as in
/// `index.html`.
static META: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)(<meta\s+(?:name|property)="(description|og:title|og:description|twitter:title|twitter:description)"\s+content=")[^"]*(")"#,
    )
    .expect("regex")
});

/// `html` with its title, description, Open Graph and Twitter tags set to
/// `meta`'s. Tags that `html` doesn't have are left out, not added.
pub fn apply(html: &str, meta: &PageMeta) -> String {
    let title = esc(meta.title);
    let description = esc(meta.description);
    let html = TITLE.replace(html, format!("<title>{title}</title>").as_str());
    META.replace_all(&html, |c: &Captures| {
        let value = match c[2].to_ascii_lowercase().as_str() {
            "description" | "og:description" | "twitter:description" => &description,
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
    <meta name="twitter:card" content="summary" />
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
        // Tags it doesn't own are kept as they were.
        assert!(out.contains(r#"<meta property="og:type" content="website" />"#));
        assert!(out.contains(r#"<meta name="twitter:card" content="summary" />"#));
    }

    #[test]
    fn escapes_and_matches_only_its_pages() {
        let meta = PageMeta {
            title: r#"A "b" & <c>"#,
            description: "d",
        };
        let out = apply(INDEX, &meta);
        assert!(out.contains("<title>A &quot;b&quot; &amp; &lt;c&gt;</title>"));
        assert!(for_path("/cake-price-calculator").is_some());
        assert!(for_path("/cake-price-calculator/").is_some());
        assert_eq!(for_path("/welcome").map(|m| m.title), Some(WELCOME.title));
        assert!(for_path("/clients/42").is_none());
        assert!(for_path("/").is_none());
    }
}
