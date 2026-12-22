---
name: NeuronPool
description: Pool your Compute. Run models on hardware you already own and get paid for it.
colors:
  paper: "light-dark(#f6f5f1, #0d0d0e)"
  mist: "light-dark(#eae8e2, #19191b)"
  ink: "light-dark(#121213, #f4f2ed)"
  soft: "light-dark(#5a5852, #aaa79f)"
  amber: "light-dark(#f5a300, #ffb52e)"
  on-amber: "#171204"
  signal: "light-dark(#8a5600, #ffb52e)"
  tint: "light-dark(#fbe7bd, #3a2a08)"
  secondary: "light-dark(#dedcd5, #262628)"
  rack: "light-dark(#161618, #1c1c1f)"
  danger: "light-dark(#b3200a, #ff9c78)"
typography:
  display:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Helvetica Neue, sans-serif"
    fontSize: "clamp(2.25rem, 1.2rem + 4.2vw, 4rem)"
    fontWeight: 700
    lineHeight: 1.05
    letterSpacing: "-0.035em"
  title:
    fontSize: "clamp(1.75rem, 1.35rem + 1.5vw, 2.625rem)"
    fontWeight: 700
    lineHeight: 1.1
    letterSpacing: "-0.028em"
  lead:
    fontSize: "clamp(1.1875rem, 1.1rem + 0.45vw, 1.5rem)"
    fontWeight: 400
    lineHeight: 1.4
    letterSpacing: "-0.012em"
  body:
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.55
rounded:
  sm: "6px"
  md: "10px"
  xl: "14px"
  2xl: "18px"
  3xl: "28px"
components:
  button-primary:
    backgroundColor: "{colors.amber}"
    textColor: "{colors.on-amber}"
    rounded: "{rounded.md}"
    height: "44px"
  button-secondary:
    backgroundColor: "{colors.secondary}"
    textColor: "{colors.ink}"
    rounded: "{rounded.md}"
    height: "44px"
  panel:
    backgroundColor: "{colors.mist}"
    textColor: "{colors.ink}"
    rounded: "{rounded.2xl}"
    padding: "24px"
  window:
    backgroundColor: "{colors.paper}"
    textColor: "{colors.ink}"
    rounded: "{rounded.2xl}"
---

# NeuronPool Design

## Overview

**North star: a machine room.** Warm paper pages, bold plain words, and a graphite rack of compute cells wherever something important happens. A few cells are lit amber. The rack is the only decoration.

References studied on inspo.context.dev: cipherdigital.com (dark machined blocks, led to the cell grid), shift5.io and ori.co (one hot color used as whole slabs, led to the amber panels), omn.com (a compute market on near-black with a warm metal accent, led to graphite and amber), firmus.co (a bright slab holding plain dark type, led to dark text on amber buttons).

References for the signed-in pages, looked at rendered: shadcn/ui `dashboard-01` (sidebar on a gray frame, content on a rounded sheet, figures over one wide chart over a table), shadcn/ui `sidebar-07` (account menu at the sidebar foot), shadcn-admin (side menu inside settings, tables with a row menu), shadcnuikit's default dashboard (a grid that mixes people, chart and payment blocks), Lighten and Blank `dashboard-06`, structure only (keys table beside its form, settings as a name at the left and controls at the right, spend beside daily bars).

The tokens live in `apps/web/src/styles.css`. Pages are in `apps/web/src/pages`, and shared parts are in `apps/web/src/components`.

## Colors

- **Paper** is the page. **Mist** is the gray of panels, table rows and the sidebar. **Ink** is text and **Soft** is secondary text.
- **Amber** means "you can act here" or "this is on". It is a fill with ink text on it. Each view has one amber button.
- **Signal** is amber dark enough to read as text: links, an active icon, a state word.
- **Tint** marks an icon tile or a share of a bar. It is never a background for a section.
- **Danger** is only for errors and for deleting things.
- Every color is a `light-dark()` pair, so dark mode needs no extra classes. Text meets 4.5:1 in both.

**The rack.** `Rack` draws a grid of compute cells in CSS, with no image files. `tone="rack"` is graphite with amber cells and is for main moments. `tone="amber"` is an amber slab with ink cells and tells sections apart. Never put text straight on a rack. Put it in a window.

## Typography

The computer's own font, in two weights: Regular and Bold. There are four sizes.

| Size | Used for |
| --- | --- |
| `text-display` | The one headline of a public page |
| `text-title` | Section headlines, page titles in the app, big numbers |
| `text-lead` | The sentence under a headline, section titles in the app |
| `text-base` | Everything else, including labels, buttons and tables |

Nothing is smaller than 1rem. Lines of reading text stop at about 80 characters (`max-w-[60ch]`). Titles use Title Case. Numbers line up, because digits have equal widths everywhere.

## Layout

- `.wrap` is the column of a public page, up to 1,220 pixels. App pages sit on a rounded paper sheet inside a mist frame that holds the sidebar, up to 96rem wide.
- The sidebar has five rows, one per job: Home, Run, Compute, Billing, Account. The pages of one job are its title tabs: the open page is the bold title, its sibling a regular link beside it at the same size. A page is never named twice.
- App pages choose their columns by the room on the sheet (`@4xl/page:`), never by the window, so a sidebar or larger text never squeezes a column. The main table takes two thirds and what you do with it takes one.
- Space separates things, not lines. 20 pixels inside a section, 16 between blocks and 32 between sections in the app, and 112 or more between sections of a public page.
- Two or three buttons in a row share its width. A single button keeps its own.
- Every page works from 320 to 1,920 pixels wide and with text at 150%. When a table has less than 36rem, its rows become stacked cards, with the row menu at the top right. The `tight:` variant is for a small phone with large text, where padding shrinks so words never split.
- Anything you can press is at least 44 pixels tall.
- Print drops menus, buttons and backgrounds, opens every closed answer, and never cuts a card or a row, so paper holds the whole page.
- A link is named like the page it opens, so people know they arrived.

## Elevation & Depth

Pages are flat. `shadow-window` belongs only to a window floating on a rack, and to nothing else. Menus and dialogs use `shadow-lift`.

## Shapes

Buttons and inputs have 10 pixel corners. Panels, windows and racks have 18. The large pictures on the home page have 28. There are no outlines: a panel is a change of color.

## Components

Start with a file in `components/ui`. They come from shadcn's UI SDK template, so keyboard use, focus and screen readers already work. Then use the shared parts:

| Part | Use it for |
| --- | --- |
| `SiteLayout` | Public pages |
| `AppLayout` | Signed-in pages, with the sidebar |
| `FocusLayout` | One task on one page, such as joining a pool: a window on a rack |
| `Card` | Signing in and creating an account: shadcn's `login-04` block, the form beside a rack, with no outline or divider line |
| `Block` | A titled part of an app page: a mist card with its action beside the title, and paper rows inside |
| `Topic` | One settings topic: its name at the left, its controls at the right. Deleting comes last |
| `Section`, `Panel`, `Figure` | A titled part without a card, a gray box, and a number |
| `PageTitle` | The title tabs |
| `DayChart` | One count a day. Bars are Signal, because Amber on paper is too faint. The line above says the day under the pointer |
| `Nothing` | An empty list. It says what to do first and has the button to do it |
| `Confirm` | Anything that can't be undone |
| `StateWord` | Online, Offline and other states, always with the word |
| `CopyButton`, `Snippet` | An address, key or command to paste |
| `Facts` | A short list of names and values |
| `Rack` | The grid of compute cells |

Show a product's real logo beside its name. Icons are Lucide at a 1.75 stroke.

Motion answers something the visitor did: a menu opens, an answer arrives. It stops for people who ask their computer for less motion.

## Do's and Don'ts

Do:

- Say it the way you would to a friend who has never used AI. Write "computer", not "node", "host" or "device".
- Put the thing to do first, then the proof, then the explanation.
- Say what went wrong and what to do next in every error.
- Leave out a feature that is off. Render nothing.
- Put a list of things in a table. Main action in the row, everything else in its menu, deleting last.
- Shorten counts from a million ("2.6M"). Never shorten money.
- Make pictures of the product with real components. Name computers by place or use ("Studio Mac"), never by a person: no people's names in product pictures.

Don't:

- Add a third weight, a fifth size, another typeface or a second accent color.
- Add outlines, divider lines, rounded tags, gradients or line drawings.
- Put small print under a control, or an arrow after a label.
- Use em dashes.
- Mention what the product lacks.
