# Breakline Design System

Breakline's UI follows the **Cadence** design language. It also uses the **sales-marketing-rooms** variant of Cadence, which is the same system in white, grey and black. The look is Apple-like and calm: a light grey canvas, white cards, hairline borders, very soft shadows, 13px type and compact controls.

> **Rule of colour:** the interface is monochrome. Colour appears only when it **means something**: severity (P0/P1/P2), health status, diffs, and links to external sources. Primary actions use the brand indigo (§9). Cadence's system blue is used only for *info / P2* and for links.

All tokens are CSS custom properties defined in `public/index.html` (`:root` and `[data-theme="dark"]`). Components must use the tokens; never hard-code hex values in markup.

---

## 1. Colour tokens

| Token | Light | Dark | Use |
|---|---|---|---|
| `--canvas` | `#f7f7f7` | `#000000` | Page background behind cards |
| `--surface` | `#ffffff` | `#1c1c1e` | Cards, sidebar, inputs |
| `--surface-elev` | `#ffffff` | `#2c2c2e` | Dialogs, drawers, toasts, menus |
| `--border` | `#ebebeb` | `#38383c` | All 1px hairlines and dividers |
| `--border-strong` | `#d1d1d1` | `#48484c` | Hover borders, dashed empty zones |
| `--text` | `#171717` | `#f5f5f7` | Primary text |
| `--muted` | `#5c5c5c` | `#98989f` | Secondary text (a **text** colour, not a background) |
| `--faint` | `#a3a3a3` | `#6e6e73` | Placeholders, chevrons, separators |
| `--fill` | `#f5f5f5` | `#2c2c2e` | Hover wash, active nav pill, code panels |
| `--fill-strong` | `#ebebeb` | `#3a3a3e` | Segmented-control track, count pills |
| `--primary` | `#171717` | `#f5f5f7` | Primary buttons, active tab underline, focus |
| `--primary-hover` | `#262626` | `#e5e5ea` | |
| `--primary-fg` | `#ffffff` | `#171717` | Text on primary |
| `--info` / `--info-soft` | `#007aff` / `#ebf3ff` | `#0a84ff` / `#122640` | P2, links, informational callouts (Cadence blue) |
| `--success` / `--success-soft` | `#1fc16b` / `#e0faec` | `#30d158` / `#123020` | Healthy, PR opened, diff additions |
| `--warning` / `--warning-soft` | `#e96d50` / `#fff3eb` | `#ff9f0a` / `#382612` | P1, bootstrap scan, needs human review |
| `--danger` / `--danger-soft` | `#df2020` / `#fdecec` | `#ff453a` / `#381e1c` | P0, critical, diff deletions, errors |
| `--notify` | `#df2020` | `#ff453a` | Red count bubbles (P0 counts in the sidebar) |

### Breakline semantic mapping

| Meaning | Badge | Dot |
|---|---|---|
| **P0 Critical** | `.badge-danger` | `--danger` |
| **P1 High** | `.badge-warning` | `--warning` |
| **P2 Medium** | `.badge-info` | `--info` |
| **SKIP / noise** | `.badge` (neutral) | hollow ring |
| Repo healthy | — | `--success` |
| Incremental scan | `.badge-success` | |
| Bootstrap full scan | `.badge-warning` | |
| PR opened | `.badge-success` / `.btn-secondary` + success text | |

---

## 2. Typography

- **Sans:** `-apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", system-ui, sans-serif`. Inter is loaded from Google Fonts as the fallback for non-Apple systems.
- **Mono:** `ui-monospace, "SF Mono", Menlo, "JetBrains Mono", monospace`. Use mono **only** for code-like data: repo slugs, `file:line`, versions, SHAs, diffs, IDs.
- `-webkit-font-smoothing: antialiased`. Headings are weight 600 with `letter-spacing: -0.01em`. Numbers use `font-variant-numeric: tabular-nums` (`.num`).

| Class | Size / line height | Weight | Use |
|---|---|---|---|
| `.t-display` | 30 / 36 | 600, −0.02em | Connect screen hero |
| `.t-page` | 22 / 28 | 600, −0.01em | Page titles, KPI values |
| `.t-title` | 17 / 22 | 600 | Dialog titles |
| `.t-heading` | 15 / 20 | 600 | Card titles, section heads, finding titles |
| `.t-body` | 14 / 20 | 400 | Buttons, row titles |
| *(default)* | 13 / 18 | 400 | **Everything else**: inputs, nav, body copy |
| `.t-meta` | 12 / 16 | 400, muted | Timestamps, meta lines |
| `.t-caption` | 11 / 16 | 500 | Badges, table headers |
| `.t-overline` | 10.5 / 14 | 600, +0.06em, UPPERCASE, muted | KPI labels, sidebar section labels |

---

## 3. Shape, depth and motion

**Radius**

| Token | Value | Use |
|---|---|---|
| `--r-sm` | 8px | Brand mark, small chips |
| `--r` | 10px | Skeletons |
| `--r-md` | 12px | Buttons, inputs, tab triggers, KPI tiles |
| `--r-lg` | 16px | Cards, nav pill, segmented track, toasts |
| `--r-xl` | 20px | Dialogs, list cards (rows) |
| `--r-2xl` | 24px | Connect (login) card |
| `999px` | | Badges, pills, avatars, dots |

**Shadows.** They are black at very low opacity; never use a coloured glow.

| Token | Value |
|---|---|
| `--sh-xs` | `0 1px 2px rgb(0 0 0/.04)`. Used on buttons and inputs. |
| `--sh-sm` | `0 1px 2px rgb(0 0 0/.04), 0 1px 3px rgb(0 0 0/.06)`. Used on list rows. |
| `--sh-card` | `0 1px 2px rgb(0 0 0/.04), 0 2px 8px rgb(0 0 0/.06)`. Used on cards. |
| `--sh-card-hover` | `0 2px 4px rgb(0 0 0/.05), 0 10px 28px -8px rgb(0 0 0/.10)` |
| `--sh-drop` | `0 4px 16px rgb(0 0 0/.10), 0 1px 4px rgb(0 0 0/.06)`. Used on toasts and menus. |
| `--sh-pop` | `0 16px 48px -12px rgb(0 0 0/.20), 0 4px 12px -6px rgb(0 0 0/.10)`. Used on dialogs and drawers. |

**Borders.** Always 1px `--border`. On hover use `--border-strong`. Empty and drop zones use a dashed `--border-strong` on `--fill`.

**Motion.** The easing is `--ease: cubic-bezier(.32,.72,0,1)` (iOS-style), at 150–200ms. Buttons press to `scale(.98)`. Clickable cards lift by `translateY(-1px)` and switch to `--sh-card-hover`. Dialogs fade and zoom in from 0.96. Avoid animation for its own sake.

**Spacing rhythm.** The page uses `24px 32px` padding, with 20px between sections. Card padding is 20px with a 16px internal gap. Grids use a 12–16px gap, and list rows are 8–10px apart.

---

## 4. Layout and app shell

```
┌────────────┬──────────────────────────────────────────────────────┐
│ Floating   │  Page (max-width 1100px, padding 24px 32px)            │
│ sidebar    │  ┌ Page header: title + subtitle ───── actions ┐       │
│ surface    │  │                                             │       │
│ border-r   │  ├ Content (main column) ─────┬ Aside 300px ─┤       │
│            │  │  KPI tiles                  │ Automation    │       │
│ brand      │  │  Detected stack             │ Alerts        │       │
│ nav        │  │  Page tabs                  │ Scan trace    │       │
│ monitored  │  │  Finding cards              │               │       │
│ repos      │  └─────────────────────────────┴───────────────┘       │
│ ─────────  │                                                        │
│ account    │                                                        │
└────────────┴──────────────────────────────────────────────────────┘
```

- **Sidebar (floating, from the sales-marketing-rooms viewer):** a sticky 268px column with `12px` inset (top, bottom and left). Inside it is a card: `--surface`, 1px border, `--r-2xl` (24px) radius, `--sh-card`. From top to bottom: brand → Overview (count of monitored repos) → *Repositories* list (indented names, red count of open issues; the open repo expands into its section sub-menu, see §10) → footer (account, theme, disconnect). A round 28px toggle on the middle of the right edge collapses it to a **76px icon rail**: repos become 2-letter tiles with a status dot, and labels move into tooltips. The width animates over .3s on `--ease`. The state is saved in `localStorage` (`breakline_sidebar`); below 900px the sidebar stacks on top and can't be collapsed.
- **Nav item:** `8px 10px`, `r-lg`, 13px, weight 500, muted. On hover it gets a `--fill` background and `--text` colour. **Active** is `--fill` + `--text` + weight 600, a grey pill rather than a coloured background. Icons are 17px.
- **Page header:** the left side has the `.t-page` title with a 13px muted subtitle below it; the right side has the action buttons (gap 8px). Bottom margin is 4px, because sections are already spaced 20px apart.
- **Section head:** a `.t-heading` title plus a `.count-pill`, sitting on a hairline `border-bottom` with 8px padding below it.
- **Responsive:** below 900px the sidebar collapses into a top bar, and the dashboard aside stacks under the main column.

---

## 5. Components

### Buttons (`.btn`)
The base is 36px high with `0 16px` padding, `r-md`, 14px/500 text, 16px icons, a gap of 8px, `active: scale(.98)` and `disabled: opacity .45`. Focus shows a ring: `0 0 0 2px surface, 0 0 0 4px rgb(primary/.55)`.

| Variant | Style | Use |
|---|---|---|
| `.btn-primary` | `--primary` background, `--primary-fg` text | The single most important action (Connect, Scan, Run now, Raise Fix PR) |
| `.btn-secondary` | surface background, border; hover fill | Secondary actions (Copy diff, Send digest) |
| `.btn-outline` | transparent, border | Tertiary actions |
| `.btn-ghost` | no border; hover fill | Icon buttons, toolbar actions |
| `.btn-danger` | `--danger` background, white text | Destructive actions |
| `.btn-warning-soft` | `--warning-soft` background, `--warning` text | "AI Rewrite & Draft PR" (needs human review) |
| `.btn-link` | `--info` text; underline on hover | Inline links (Official source ↗) |

Sizes: `.btn-sm` is 32px high with 13px text and 14px icons; `.btn-lg` is 44px with 15px text; `.btn-icon` is a square 36px (32px with `.btn-sm`).

**At most one primary button per region.**

### Badges (`.badge`)
`2px 10px` padding, pill-shaped, 11px/500 text. Variants:

| Variant | Style |
|---|---|
| (default) | `--fill` background, muted text |
| `-info` | soft background, solid-colour text |
| `-success` | soft background, solid-colour text |
| `-warning` | soft background, solid-colour text |
| `-danger` | soft background, solid-colour text |
| `-strong` | primary background |
| `-outline` | transparent, border |
| `.badge-mono` | adds the mono font; for SHAs and versions |

### Status dot (`.dot`)
A 7px circle followed by its label. Variants are `.dot-success`, `.dot-warning`, `.dot-danger` and `.dot-info`. `.dot-idle` is a hollow ring.

### Count pill and count bubble
- **`.count-pill`:** `--fill-strong` background, 11px/600, 18px tall. Used for neutral counts next to section heads and tabs.
- **`.count-bubble`:** `--notify` background, white 10px/600, 18px tall. Used for urgent counts (P0) in the sidebar.

### Cards
- **`.card`:** surface background, border, `r-lg`, `--sh-card`. Use `.card-pad` for 20px padding.
- **`.card-hover`:** a clickable card that lifts and strengthens its border on hover.
- **`.callout`:** a tinted `r-lg` box for contextual notes. Variants are `-info`, `-success`, `-warning` and `-danger` (soft background, 30%-alpha border and coloured text).

### KPI tile (`.kpi`)
Card styling with `16px 18px` padding. The label is `.t-overline`. The value is 22px/600 with tabular numbers, coloured `--danger` for critical, `--success` for good and `--info` for savings. An optional `.kpi-hint` is 12px muted.

### Inputs
- **`.input` / `.select`:** 36px high, `r-md`, border, surface background, `--sh-xs`, 13px text. On focus the border becomes `--primary` and a 3px ring appears at `rgb(primary/.12)`. Placeholders use `--faint`.
- **`.search`:** an input with a 15px leading search icon and a `--fill`-tinted background that turns to surface on focus.
- **`.switch-row` / checkbox:** native checkbox with `accent-color: var(--primary)`.

### Tabs
- **Page tabs (`.page-tabs` / `.page-tab`):** a row on a hairline bottom border. Each tab is `10px 14px`, 13px/500, muted. The active tab has `--text` colour and a 2px `--primary` underline drawn with an inset box-shadow. An optional `.count-pill` sits inside.
- **Segmented (`.seg` / `.seg-btn`):** a `--fill-strong` track, 36px high. The active segment is a surface "chip" with `--sh-xs`.

### List rows (`.row`)
These are separate rounded cards, not table rows. Each is `12px 16px`, `r-xl`, with a border and `--sh-sm`; the border goes to `--border-strong` on hover. Title is 14px/600, meta is 12px muted with `·` separators, and a trailing chevron uses `--faint`.

### Code and diff
- **`.code-panel`:** `--fill` background, border, `r-md`, mono 12px.
- **`.match-row`:** `file:line` in `--info` followed by the snippet in muted text.
- **`.diff`:** rows use mono 12px. `.diff-del` lines have a `--danger-soft` background with `--danger` text; `.diff-add` lines have `--success-soft` with `--success` text; context lines are muted.

### Overlays
- **Overlay:** `rgb(0 0 0/.4)` with `blur(2px)`.
- **`.dialog`:** `--surface-elev`, `r-xl`, `--sh-pop`, `max-width: 760px` for content-heavy dialogs and 512px for confirmations. The header is a 17px title with a round 28px `--fill` close disc.
- **`.toast`:** placed top-right. `--surface-elev`, border, `r-lg`, `--sh-drop`, 13px. Slides in.

### Empty and loading states
- **`.empty`:** content is centred. There's a 44px round icon disc (border and surface, 20px muted icon), a 14px/600 title, and a 13px muted description (max 360px wide), with an optional action. Wrap it in `.dashed` for zero-data regions.
- **`.skeleton`:** a `--fill` block that pulses. Lay skeletons out in the real shape of the content.
- **`.spinner`:** 16px, 2px border in `currentColor` with a transparent top.

---

## 6. Iconography

[Lucide](https://lucide.dev) line icons, inlined as SVG with `stroke="currentColor"`, `stroke-width: 2`, `fill: none` and round caps and joins.

| Context | Size |
|---|---|
| Nav | 17px |
| Buttons | 16px |
| Small buttons | 14px |
| Search field | 15px |
| Empty-state disc | 20px |

Icons inherit the text colour; never colour an icon independently of its label.

---

## 7. Dark mode

Set it with `data-theme="dark"` on `<html>`. The user's choice is saved in `localStorage` (`breakline_theme`); the first visit follows `prefers-color-scheme`. Every token has a dark value, so components need no dark-specific CSS. Primary inverts to white-on-black text.

---

## 8. Do and don't

| Do | Don't |
|---|---|
| Use tokens (`var(--…)`) | Hard-code hex values or Tailwind colour names |
| Keep one primary action per region | Use more than one primary button side by side |
| Use colour only for meaning (severity, status, diff) | Add decorative gradients, glows, coloured shadows |
| Use 13px as the default size; overline caps for labels | Shout with large bold text |
| Use mono only for code-like data | Set whole paragraphs or UI labels in mono |
| Use hairline borders with soft shadows | Combine heavy borders and heavy shadows |
| Use tabular numbers in KPIs and counts | Let numbers jitter between renders |

---

## 9. Brand palette: Indigo Night (chosen)

Indigo Night won the palette test and is now the base token set; the tester and the other five palettes (Monochrome, Cadence Blue, Guardian Teal, Iris, Sand) were removed. It replaces the neutrals and primary in §1:

| Token | Light | Dark |
|---|---|---|
| `--canvas` | `#f6f7fb` | `#0b0d14` |
| `--surface` / `--surface-elev` | `#ffffff` / `#ffffff` | `#141724` / `#1c2031` |
| `--border` / `--border-strong` | `#e6e8f0` / `#d2d6e2` | `#262b3d` / `#343a52` |
| `--text` / `--muted` / `--faint` | `#111827` / `#5b6275` / `#9aa1b2` | `#eef0f7` / `#9aa1b8` / `#646b82` |
| `--fill` / `--fill-strong` | `#f1f3f9` / `#e5e8f2` | `#1c2031` / `#262b3d` |
| `--primary` / `--primary-hover` / `--primary-fg` | `#4f46e5` / `#4338ca` / `#ffffff` | `#818cf8` / `#a5b4fc` / `#0b0d14` |
| `--nav-active` | `var(--primary)` | `var(--primary)` |

The severity colours (danger, warning, info, success) are unchanged. Primary actions are indigo, not black.

---

## 10. Repo sections live in the sidebar

There are no page tabs. The open repo expands in the sidebar into an indented sub-menu (`.subnav`, with a hairline guide on the left): **Issues · Stack · Job history · Settings**. Each item has a 15px icon and a neutral count. The active item gets `--fill` and `--nav-active` text. When the sidebar is collapsed, the sub-menu becomes four icon buttons under the open repo's tile. The page shows the current section as a `.t-heading` title with a count. (A tab-style tester was tried and removed once tabs moved into the sidebar.)

---

## 11. Product tour

This follows the shared `Tour` in sales-marketing-rooms, which comes from Cadence. The page dims (`0 0 0 9999px rgb(0 0 0/.5)`) apart from a rounded spotlight, 6px larger than the target. Next to it is a 320px card (`--surface`, `--r-xl`, `--sh-pop`) containing *Step X of N*, a `.t-heading` title, muted body text, **Skip tour** on the left, and **Back** / **Next → Finish** on the right.

- Steps point at `[data-tour="…"]` anchors: `nav-overview`, `add-repo`, `repo-list`, `repo-sections`, `issue`, `run-now`, `collapse` and `take-tour`. A step may switch page first (`onEnter`).
- The card goes on the step's preferred side and flips when that side has no room. If a target isn't visible within 3s, the card is centred over a full dim.
- **Esc** skips, and **←/→** step through.
- The tour starts automatically once per browser after the first landing in the app. It remembers completion in `localStorage` under `breakline:tour:v1`; bump the version to show a changed tour again. The **?** button in the sidebar footer replays it.
- Repo steps only appear when at least one repo is monitored.

---

*Sources: the Cadence client (`client/src/index.css`, `tailwind.config.js`, `components/ui/*`, `AppShell`) and the sales-marketing-rooms UI package (`packages/ui/src/styles.css`, `components/*`, `AdminShell`, `docs/plan/17-cadence-ui/`).*
