// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

// Cook-day sheet, for the chef: when and where, who to call, the client's
// allergies and diet up top, the menu and the grocery checklist. Only what
// the chef entered, and never a fee, cost or margin.
#import "theme.typ": *
#let d = json("data.json")

#let alert-fill = rgb("#FDECEC")
#let alert-text = rgb("#9B2C2C")

#show: doc-page.with(website: d.website, footer-right: [Printed #d.prepared])

#let when = (d.date, d.time).filter(x => x != "").join(" · ")
#header-card(
  height: 36mm,
  d.business,
  [Cook-day sheet — #d.client],
  "",
  aside: pill(fill: warm-accent, size: 7.5pt, bold: true)[Serves #d.serves],
  extra: {
    text(size: 12pt, weight: "bold", if when == none { "No date set" } else { when })
    let bits = ()
    if d.window != "" { bits.push([#d.window on site]) }
    if d.tz != "" { bits.push([Times are #d.tz time]) }
    if bits.len() > 0 {
      v(2mm)
      text(size: 7.5pt, fill: header-muted, bits.join(" · "))
    }
  },
)

#v(4mm)

// Allergies and diet: first thing on the page.
#let has-diet = d.diet.len() > 0 or d.dislikes != "" or d.diet_notes != ""
#block(
  width: 100%,
  breakable: false,
  fill: if d.allergens.len() > 0 { alert-fill } else { soft-green },
  stroke: if d.allergens.len() > 0 { 0.6mm + alert-text } else { none },
  radius: 3mm,
  inset: (x: 6mm, top: 4.5mm, bottom: 4.5mm),
  below: 5mm,
  {
    if d.allergens.len() > 0 {
      set text(fill: alert-text)
      text(size: 13pt, weight: "bold")[ALLERGIES: #d.allergens.join(", ")]
      v(1mm)
      set text(size: 8.5pt)
      for c in d.contains {
        v(2mm)
        strong[On today's menu — contains #c.allergen: #c.dishes.join(", ").]
      }
      if d.unchecked.len() > 0 {
        v(2mm)
        [Not checked against the ingredients: #d.unchecked.join(", ").]
      }
    } else {
      text(size: 10pt, weight: "bold")[No allergies on file]
    }
    if has-diet {
      set text(size: 8.5pt, fill: if d.allergens.len() > 0 { alert-text } else { primary })
      if d.diet.len() > 0 { v(2mm); [*Diet:* #d.diet.join(", ")] }
      if d.dislikes != "" { v(2mm); [*Avoid:* #d.dislikes] }
      if d.diet_notes != "" { v(2mm); [*Dietary notes:* #d.diet_notes] }
    }
  },
)

#let field(label, value) = if value != "" {
  block(below: 2.6mm, breakable: false, {
    text(size: 7pt, weight: "bold", fill: secondary, upper(label))
    v(1mm)
    text(size: 9pt, value)
  })
}

#grid(
  columns: (1fr, 1fr),
  column-gutter: 6mm,
  // Where and who
  block(width: 100%, fill: white, stroke: 0.3mm + card-border, radius: 3mm, inset: 5mm, {
    text(size: 9pt, weight: "bold")[Where & who]
    v(3mm)
    field("Address", d.address)
    field("Parking & access", d.parking)
    field("Client phone", d.phone)
    field("Session notes", d.notes)
    if d.address == "" and d.parking == "" and d.phone == "" and d.notes == "" {
      text(size: 8pt, fill: secondary)[No address, phone or notes on file.]
    }
  }),
  // Menu
  block(width: 100%, fill: white, stroke: 0.3mm + card-border, radius: 3mm, inset: 5mm, {
    grid(
      columns: (1fr, auto),
      text(size: 9pt, weight: "bold")[Menu],
      text(size: 7.5pt, fill: secondary)[#d.serves servings each],
    )
    v(3mm)
    if d.menu.len() == 0 {
      text(size: 8pt, fill: secondary)[No dishes on this session yet.]
    }
    for dish in d.menu {
      block(below: 2.6mm, breakable: false, grid(
        columns: (4.5mm, 1fr),
        column-gutter: 2.5mm,
        checkbox(),
        {
          text(size: 9pt, weight: "bold", dish.name)
          if dish.detail != "" {
            v(1.2mm)
            text(size: 7pt, fill: footer-text, dish.detail)
          }
        },
      ))
    }
  }),
)

#v(5mm)

// Grocery checklist
#text(size: 10pt, weight: "bold")[Grocery checklist]
#v(2.5mm)
#if d.sections.len() == 0 {
  text(size: 8pt, fill: secondary)[No ingredients on this session's recipes.]
}
#columns(2, gutter: 6mm, {
  for sec in d.sections {
    section-bar(sec.name, sec.count)
    v(1.6mm)
    for item in sec.items {
      block(breakable: false, below: 2.2mm, inset: (left: 1.5mm), grid(
        columns: (4.5mm, 1fr),
        column-gutter: 2.2mm,
        checkbox(),
        {
          text(size: 8.5pt, weight: "bold", item.name)
          if item.quantity != "" {
            h(1mm)
            text(size: 8.5pt, fill: secondary)[— #item.quantity]
          }
        },
      ))
    }
    v(3mm)
  }
})
