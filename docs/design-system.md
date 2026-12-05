# Design System: Calcloak

Covers the web app (`packages/web`) and the project website (`website`). Tokens live in `packages/ui/src/styles/theme.css`, which both import; if this document and that file disagree, the file wins.

Calcloak is dark only. There is no light theme and no theme toggle.

---

## 1. Brand Identity

### Product Personality

**Private. Precise. Polished.**

Calcloak is a privacy-preserving calendar sync tool for developers and knowledge workers. The visual language communicates trust through technical sophistication: layered dark surfaces, restrained use of color, and precise typography. It should feel like a well-made developer tool where every detail is intentional.

### Visual Direction

The aesthetic is **obsidian precision with gradient depth**. Deep blue-black backgrounds create a calm, focused environment. Surfaces layer through subtle brightness differences. A teal-to-violet gradient is the signature accent, used sparingly for text highlights, dividers, and a few CTA buttons (see Section 7).

Density is **medium-tight**: generous line heights for readability, compact component spacing.

**Inspirations**: Linear (layered dark surfaces), Raycast (bold accent on dark), Neon.tech (gradient depth), Vercel (precision typography).

### Voice and Copy

- **Direct, understated, honest.** Show real state ("Last synced 3 minutes ago", not "Everything is up to date!"). No hype; at most one exclamation mark per page, and never in errors, headings, or buttons.
- **Sentence case** for headings, buttons, labels, nav items, and badges ("Create account", not "Create Account"). Overlines are all caps, 2-3 words ("HOW IT WORKS").
- **Buttons start with a verb** ("Create mapping", "Start syncing"). Destructive buttons name the action ("Delete", "Disconnect"). Confirmation dialogs ask the action as a question and state the consequence; never "Are you sure?".
- **Errors say what went wrong and what to do next.** Never blame the user or expose technical details. Auth errors stay vague on purpose ("This link didn't work").
- **Terminology**: "busy block", "sync mapping", "source calendar", "destination calendar", "Calcloak" (never "CalCloak"). Avoid "just", "simply", "successfully", "oops", and "we" in app copy. Loading labels are a present participle plus ellipsis ("Connecting…").
- **i18n**: `{{variable}}` interpolation, i18next `_one` / `_other` plural keys, and never split one sentence across keys.

### Logo Usage

- **Mark**: two overlapping rounded squares on a 24x24 grid (back `x=1 y=3`, front `x=7 y=6`, both 13x13, `rx=3.25`). Don't rotate it, rearrange the squares, recolor it in semantic colors, or add borders, shadows, or glows.
- **Files** (`docs/logos/`): on dark backgrounds use `calcloak-mark-accent-dark.svg` (teal back, light front) or `calcloak-mark-dark.svg` (gray back). `calcloak-mark-accent.svg` and `calcloak-mark.svg` are for light backgrounds only, such as the README in GitHub's light theme.
- **Static contexts** (favicon, app icons, OG image) always use the teal-back variant. The OG image is 1200x630 (`packages/web/public/og-image.png`); its design source is `packages/web/src/og/og-image.tsx`.
- **In the UI**, the mark is inline SVG from `@calcloak/ui/calcloak-logo` so CSS can recolor it (see 5.23).
- **Clear space**: 25% of the mark's height on all sides. **Minimum size**: 16px for the mark, 120px wide for the horizontal lockup.

---

## 2. Color Palette

All colors are OKLCH, as defined in `theme.css`. Tailwind v4 generates `bg-X`, `text-X`, and `border-X` utilities from each `--color-X`, so token names describe the color, not its use (`bg-surface`, `text-secondary`, `border-subtle`).

### Surfaces

| Token            | OKLCH                           | Typical Usage                        |
| ---------------- | ------------------------------- | ------------------------------------ |
| `canvas`         | `oklch(0.145 0.014 275)`        | Page background (`bg-canvas`)        |
| `surface`        | `oklch(0.175 0.014 275)`        | Cards, panels, inputs (`bg-surface`) |
| `surface-hover`  | `oklch(0.205 0.014 275)`        | Hover states (`bg-surface-hover`)    |
| `surface-active` | `oklch(0.225 0.012 275)`        | Active/pressed (`bg-surface-active`) |
| `overlay`        | `oklch(0.145 0.014 275 / 0.82)` | Header and dialog backdrop           |

> **Why `canvas` instead of `base`?** Tailwind has a built-in `text-base` utility (`font-size: 1rem`). A color token named `base` would collide with it.

### Edges

| Token        | OKLCH                    | Typical Usage                                        |
| ------------ | ------------------------ | ---------------------------------------------------- |
| `subtle`     | `oklch(0.235 0.014 275)` | Dividers, card edges (`border-subtle`)               |
| `emphasis`   | `oklch(0.305 0.018 275)` | Hover borders, menus, tooltips (`border-emphasis`)   |
| `focus-ring` | `oklch(0.620 0.104 220)` | Focus rings (`ring-focus-ring`, `border-focus-ring`) |

### Content

| Token       | OKLCH                    | Typical Usage                              |
| ----------- | ------------------------ | ------------------------------------------ |
| `primary`   | `oklch(0.945 0.004 270)` | Headings, primary content (`text-primary`) |
| `secondary` | `oklch(0.700 0.020 275)` | Descriptions, labels (`text-secondary`)    |
| `muted`     | `oklch(0.625 0.020 275)` | Placeholders, timestamps, disabled         |
| `inverse`   | `oklch(0.145 0.014 275)` | Text on light backgrounds                  |

### Accent (Teal)

The primary interactive color: links, active navigation, selected states, icon highlights.

| Token               | OKLCH                           | Usage                                |
| ------------------- | ------------------------------- | ------------------------------------ |
| `accent`            | `oklch(0.720 0.104 220)`        | Links, active nav, primary buttons   |
| `accent-hover`      | `oklch(0.780 0.104 220)`        | Hover state for accent elements      |
| `accent-active`     | `oklch(0.660 0.104 220)`        | Pressed accent elements              |
| `accent-subtle`     | `oklch(0.720 0.104 220 / 0.10)` | Selected rows, active nav background |
| `accent-foreground` | `oklch(0.145 0.014 275)`        | Text on accent backgrounds           |

### Violet (Gradient Only)

| Token    | OKLCH                    | Usage                                  |
| -------- | ------------------------ | -------------------------------------- |
| `violet` | `oklch(0.640 0.180 290)` | Gradient endpoint (incl. stepper line) |

Violet never appears as a standalone color for buttons, badges, text, or UI elements.

### Semantic Colors

| Token                | OKLCH                           | Usage                                                    |
| -------------------- | ------------------------------- | -------------------------------------------------------- |
| `success`            | `oklch(0.765 0.177 163)`        | Sync healthy, confirmations                              |
| `success-subtle`     | `oklch(0.765 0.177 163 / 0.10)` | Success alert/badge background                           |
| `success-foreground` | `oklch(0.810 0.177 163)`        | Text on `success-subtle`                                 |
| `warning`            | `oklch(0.795 0.160 84)`         | Token expiring, sync delayed                             |
| `warning-subtle`     | `oklch(0.795 0.160 84 / 0.10)`  | Warning alert/badge background                           |
| `warning-foreground` | `oklch(0.840 0.160 84)`         | Text on `warning-subtle`                                 |
| `error`              | `oklch(0.680 0.160 10)`         | Error text, icons, status dots, error borders            |
| `error-fill`         | `oklch(0.570 0.160 10)`         | Fills with white text (destructive button, unread badge) |
| `error-fill-hover`   | `oklch(0.510 0.160 10)`         | Destructive button hover                                 |
| `error-fill-active`  | `oklch(0.450 0.160 10)`         | Destructive button active                                |
| `error-subtle`       | `oklch(0.680 0.160 10 / 0.10)`  | Error alert/badge background                             |
| `error-foreground`   | `oklch(0.730 0.160 10)`         | Text on `error-subtle`                                   |
| `info`               | `oklch(0.720 0.104 220)`        | Informational callouts (= accent)                        |
| `info-subtle`        | `oklch(0.720 0.104 220 / 0.10)` | Info alert/badge background                              |
| `info-foreground`    | `oklch(0.780 0.104 220)`        | Text on `info-subtle`                                    |

The `-subtle` variant is always the base color at 10% opacity; the `-foreground` variant is a lighter tint for legibility on it. `error` is too light for white text (3.11:1), so red fills that carry white text use `error-fill` (4.86:1); never use `error-fill` as text (3.3–4.1:1).

---

## 3. Typography

### Font Stack

| Tailwind       | Stack                                                                                              |
| -------------- | -------------------------------------------------------------------------------------------------- |
| `font-heading` | `"Plus Jakarta Sans"`, `-apple-system`, `BlinkMacSystemFont`, `"Segoe UI"`, `Roboto`, `sans-serif` |
| `font-sans`    | `"Inter"`, `-apple-system`, `BlinkMacSystemFont`, `"Segoe UI"`, `Roboto`, `sans-serif`             |
| `font-mono`    | `"JetBrains Mono"`, `"Fira Code"`, `ui-monospace`, `SFMono-Regular`, `monospace`                   |

**Loading**: The web app loads Google Fonts in `index.html` with `display=swap` (Plus Jakarta Sans 500-800, Inter 400/500, JetBrains Mono 400/500). The website self-hosts the same families via `next/font` and overrides the `--font-*` variables in `globals.css`.

### Type Scale

These names are conventions, not CSS tokens. Components apply them with Tailwind classes; for example `heading-4` is `font-heading text-xl font-semibold leading-[1.25] tracking-[-0.01em]`.

| Name                | Size                     | Font           | Weight | Line Height | Letter Spacing | Usage                                 |
| ------------------- | ------------------------ | -------------- | ------ | ----------- | -------------- | ------------------------------------- |
| `display`           | `clamp(38px, 6vw, 58px)` | Jakarta Sans   | 700    | 1.05        | `-0.035em`     | Website hero only                     |
| `heading-1`         | `2.5rem` (40px)          | Jakarta Sans   | 700    | 1.1         | `-0.03em`      | Page hero titles                      |
| `heading-2`         | `2rem` (32px)            | Jakarta Sans   | 600    | 1.15        | `-0.025em`     | Section headings                      |
| `heading-3`         | `1.5rem` (24px)          | Jakarta Sans   | 600    | 1.2         | `-0.02em`      | Card titles, subsections              |
| `heading-4`         | `1.25rem` (20px)         | Jakarta Sans   | 600    | 1.25        | `-0.01em`      | App page titles, auth card titles     |
| `heading-5`         | `1.125rem` (18px)        | Jakarta Sans   | 600    | 1.3         | `-0.01em`      | Dialog titles, empty-state headings   |
| `body`              | `1rem` (16px)            | Inter          | 400    | 1.6         | `0`            | Default body text                     |
| `body-medium`       | `1rem` (16px)            | Inter          | 500    | 1.6         | `0`            | Emphasized body, mobile nav items     |
| `body-small`        | `0.875rem` (14px)        | Inter          | 400    | 1.5         | `0`            | Secondary text, form help text        |
| `body-small-medium` | `0.875rem` (14px)        | Inter          | 500    | 1.5         | `0`            | Button labels, form labels, nav links |
| `caption`           | `0.75rem` (12px)         | Inter          | 500    | 1.4         | `0.04em`       | Timestamps, badges                    |
| `overline`          | `0.75rem` (12px)         | Jakarta Sans   | 600    | 1.4         | `0.08em`       | Uppercase section labels              |
| `mono`              | `0.875rem` (14px)        | JetBrains Mono | 400    | 1.5         | `0`            | Calendar IDs, technical values        |
| `mono-small`        | `0.6875rem` (11px)       | JetBrains Mono | 400    | 1.4         | `0`            | Compact technical data, time slots    |

**Extra utilities** (`theme.css`): `tracking-overline` (0.08em), `text-2xs` (11px), `text-xs-plus` (13px), `text-sm-plus` (15px).

**Notes**: Headings use negative letter-spacing. The `overline` style is always uppercase and usually carries gradient text. Font smoothing (`antialiased` / `grayscale`) is set globally on `body`.

---

## 4. Spacing & Layout

### Spacing Scale

Tailwind's default 4px scale. Common uses:

| Tailwind    | Value   | Usage                                         |
| ----------- | ------- | --------------------------------------------- |
| `1`         | 4px     | Micro gaps (icon-to-text, badge dot-to-label) |
| `2`         | 8px     | Compact padding, inline spacing               |
| `3`         | 12px    | Inner padding for small components            |
| `4`         | 16px    | Standard gaps and padding                     |
| `5`         | 20px    | Form field spacing                            |
| `6`         | 24px    | Card and dialog padding                       |
| `8`         | 32px    | Gaps between sections                         |
| `12`        | 48px    | Page section spacing, empty-state padding     |
| `16` - `24` | 64-96px | Website section spacing                       |

### Border Radius

| Tailwind       | Value  | Usage                                   |
| -------------- | ------ | --------------------------------------- |
| `rounded-sm`   | 4px    | Checkboxes, small tags                  |
| `rounded-md`   | 6px    | Menu items, tooltips, nav links         |
| `rounded-lg`   | 8px    | Buttons, inputs, selects, menus, toasts |
| `rounded-xl`   | 12px   | Cards, dialogs, popovers                |
| `rounded-2xl`  | 16px   | Large feature panels                    |
| `rounded-full` | 9999px | Avatars, badges, status dots, switches  |

### Shadows

| Token                                          | Value                                                               | Usage                        |
| ---------------------------------------------- | ------------------------------------------------------------------- | ---------------------------- |
| `shadow-xs`                                    | `0 1px 3px 0 rgba(0,0,0,0.2)`                                       | Subtle elevation             |
| `shadow-sm`                                    | `0 2px 4px 0 rgba(0,0,0,0.25)`                                      | Tooltips, switch thumb       |
| `shadow-md`                                    | `0 4px 12px -2px rgba(0,0,0,0.4)`                                   | Menus, toasts                |
| `shadow-lg`                                    | `0 10px 25px -5px rgba(0,0,0,0.5)`                                  | Dialogs, popovers, auth card |
| `shadow-glow-accent`                           | `0 4px 20px rgba(91,176,204,0.2), 0 2px 8px rgba(167,139,250,0.12)` | Gradient CTA hover           |
| `--shadow-focus-accent`                        | `0 0 0 3px rgba(91,176,204,0.15)`                                   | Input focus                  |
| `--shadow-focus-error`                         | `0 0 0 3px oklch(0.680 0.160 10 / 0.35)`                            | Input focus with error       |
| `--shadow-dot-healthy` / `-warning` / `-error` | Ring + glow in the semantic color                                   | Sync status dots             |

Surfaces mostly separate through brightness, not shadow. The last four are plain `:root` variables used via `shadow-[var(--…)]`.

### Breakpoints

Tailwind defaults, mobile-first: `sm` 640px, `md` 768px (desktop nav appears), `lg` 1024px, `xl` 1280px.

### Layout Widths

| Tailwind         | Value  | Usage                                                |
| ---------------- | ------ | ---------------------------------------------------- |
| `max-w-2xl`      | 672px  | App content (`AuthenticatedLayout`, `WizardLayout`)  |
| `max-w-sm`       | 384px  | Auth forms (`PublicLayout`)                          |
| `max-w-[1200px]` | 1200px | Website header/footer/sections, app footer inner row |

**Layout rules:**

1. **App headers are full width.** `bg-overlay` + `backdrop-blur`, `px-6 sm:px-8`, no inner max-width wrapper.
2. **Content width is set on `<main>`** with `mx-auto` and `px-4 sm:px-6`.
3. **The app footer** spans the full width with a `border-t`; its content row is capped at `max-w-[1200px]`.

---

## 5. Component Catalog

App components are shadcn/ui-style wrappers over Radix primitives in `packages/web/src/components/ui/`. `Button`, `CalcloakLogo`, and `GradientSeparator` live in `packages/ui` and are shared with the website.

All interactive elements share one focus style: `focus-visible:ring-2 ring-focus-ring ring-offset-2 ring-offset-canvas`.

### 5.1 Button

**Base**: `Button` from `@calcloak/ui/button` (cva). Shared classes: `inline-flex items-center justify-center gap-2 font-medium`, `transition-all duration-[150ms] ease-in-out`, `disabled:opacity-50 disabled:cursor-not-allowed`.

#### Variants

| Variant        | Fill / Border                    | Text                                                   | Hover / Active                                                               |
| -------------- | -------------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| `default`      | `bg-surface`, `border-subtle`    | `text-primary`                                         | `bg-surface-hover` + `border-emphasis` / `bg-surface-active`, `scale-[0.98]` |
| `primary`      | `bg-accent`, no border           | `text-accent-foreground`                               | `bg-accent-hover` / `bg-accent-active`, `scale-[0.98]`                       |
| `gradient-cta` | `var(--gradient-btn)`, no border | `text-accent-foreground`, `font-heading font-semibold` | `var(--gradient-btn-hover)` + `shadow-glow-accent` / `scale-[0.98]`          |
| `destructive`  | `bg-error-fill`, no border       | `text-white`                                           | `bg-error-fill-hover` / `bg-error-fill-active`, `scale-[0.98]`               |
| `ghost`        | transparent                      | `text-secondary`                                       | `bg-surface-hover` + `text-primary` / `bg-surface-active`                    |
| `link`         | transparent, `p-0`               | `text-accent`                                          | `text-accent-hover`, underline (`underline-offset-4`)                        |

All variants except `link` use `rounded-lg`. See Section 7 for when `gradient-cta` is allowed.

#### Sizes

| Size                           | Classes                        | Height         |
| ------------------------------ | ------------------------------ | -------------- |
| `sm`                           | `h-8 px-3 text-xs`             | 32px           |
| `default`                      | `h-10 px-4 text-sm`            | 40px           |
| `lg`                           | `h-12 px-6 text-base`          | 48px           |
| `icon-sm` / `icon` / `icon-lg` | square `h-8` / `h-10` / `h-12` | 32 / 40 / 48px |

**Loading state**: spinner (Section 5.17) plus a present-participle label; the button stays disabled and keeps its width.

---

### 5.2 Input

| Property    | Value                                                                                     |
| ----------- | ----------------------------------------------------------------------------------------- |
| Base        | `h-10 w-full rounded-lg border border-subtle bg-surface px-3 py-2.5 text-sm text-primary` |
| Placeholder | `text-muted`                                                                              |
| Transition  | `border-color, box-shadow`, 150ms                                                         |

**States:**

- **Hover**: `border-emphasis`
- **Focus**: `border-focus-ring` + `shadow-[var(--shadow-focus-accent)]`
- **Error** (`error` prop): `border-error`, focus keeps `border-error` + `--shadow-focus-error`
- **Disabled**: `bg-canvas`, `opacity-50`, `cursor-not-allowed`

**Icons**: optional `leftIcon` / `rightIcon`, positioned `left-3` / `right-3`, `text-muted`.

---

### 5.3 Select and Dropdown Menu

**Base**: Radix `Select` and `DropdownMenu`.

| Part              | Classes                                                                                                                                |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Select trigger    | Same as Input (`h-10 rounded-lg border-subtle bg-surface px-3 text-sm`); `ChevronDown` (`h-4 w-4 text-muted`) rotates 180deg when open |
| Menu content      | `rounded-lg border border-emphasis bg-surface shadow-md`, `min-w-32`, `p-1`; select list scrolls at `max-h-60` (240px)                 |
| Item              | `rounded-md text-sm text-primary`, `py-2 pl-8 pr-3` (select) / `px-3 py-2` (menu); hover/focus `bg-surface-hover`                      |
| Selected item     | `bg-accent-subtle text-accent`, check indicator on the left (`left-2`)                                                                 |
| Label / separator | `text-xs font-semibold text-muted` / `h-px bg-subtle`                                                                                  |

Animation: fade + 1-2 unit slide from the trigger side. Destructive menu items (Log out) use `text-error`.

---

### 5.4 Card

There is no shared card component in use; cards are composed inline with one pattern:

`rounded-xl border border-subtle bg-surface p-6`

- **Auth card** (`AuthCard`): adds `p-8 shadow-lg`, inside `max-w-sm`.
- **Hero card** (`SyncPulse` on the dashboard, website docs and how-it-works cards): adds `gradient-border-hover` (Section 7).
- **Stat value**: overline label (`text-xs font-semibold uppercase tracking-overline text-secondary`) above a gradient-text number.

---

### 5.5 Dialog

**Base**: Radix `Dialog`.

| Part         | Classes                                                                                                                 |
| ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Overlay      | `fixed inset-0 z-50 bg-overlay backdrop-blur-sm`, fade in/out                                                           |
| Container    | `w-[min(90vw,480px)] max-h-[85vh] overflow-y-auto rounded-xl border border-subtle bg-surface shadow-lg`, centered, z-50 |
| Header       | `px-6 pt-6 pb-0`. Title: `heading-5` (`text-lg font-semibold font-heading`). Description: `text-sm text-secondary mt-1` |
| Body         | `px-6 py-4`                                                                                                             |
| Footer       | `px-6 pb-6`, `flex flex-col-reverse gap-3 sm:flex-row`; stacked on mobile with the primary action on top                |
| Close button | `absolute right-3 top-3 h-8 w-8 rounded-md text-secondary`                                                              |

- **Destructive dialog**: `AlertTriangle` (`h-5 w-5 text-error`) beside the title; footer has a secondary "Cancel" and a `destructive` button.
- **Cleanup in progress**: after a disconnect/delete that removes busy blocks, the dialog body swaps to a centered spinning `RefreshCw` (`h-8 w-8 text-muted`) plus a `text-sm text-secondary` status line ("Removing busy blocks…").
- **Mobile (below `sm`)**: becomes a bottom sheet: full width, `max-h-[90vh]`, top corners rounded only, slides up from the bottom.

---

### 5.6 Badge

**Base**: `inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium leading-none`.

| Variant    | Classes                                                |
| ---------- | ------------------------------------------------------ |
| `success`  | `bg-success-subtle text-success-foreground`            |
| `warning`  | `bg-warning-subtle text-warning-foreground`            |
| `error`    | `bg-error-subtle text-error-foreground`                |
| `info`     | `bg-info-subtle text-info-foreground`                  |
| `neutral`  | `bg-surface-hover text-secondary` (default)            |
| `gradient` | `bg-accent/[0.06] border border-accent/15 text-accent` |

Optional `dot`: a `h-1.5 w-1.5` circle in the variant's base color; the `gradient` dot pulses (`animate-pulse`).

---

### 5.7 List Rows

Accounts, mappings, sync history, and the activity feed use divider-separated rows, not tables.

- Container: `divide-y divide-subtle`; no border after the last row.
- Row: `flex items-start gap-3 px-4 py-3`; interactive rows add `hover:bg-surface-hover transition-colors`.
- Row icons: `h-4 w-4 text-muted`; secondary text `text-secondary`, timestamps `text-muted`.

---

### 5.8 Toast and Alert

#### Toast

Uses `sonner` (`<Toaster>` in `main.tsx`), unstyled and themed by classes:

| Property | Value                                                                                                                     |
| -------- | ------------------------------------------------------------------------------------------------------------------------- |
| Position | `top-right`                                                                                                               |
| Duration | 5000ms default                                                                                                            |
| Classes  | `flex items-center gap-3 rounded-lg border border-emphasis bg-surface px-4 py-3 shadow-md text-sm text-primary w-[356px]` |
| Variants | `border-l-[3px]` in `error` / `success` / `warning` / `info`                                                              |

Error toasts are also announced through an assertive live region (`ToastAnnouncer`).

#### Inline Alert

`Alert` with `AlertTitle` / `AlertDescription`: `flex items-center gap-3 rounded-lg border p-3 px-4`.

| Variant   | Classes                                                        | Icon (`h-4 w-4`, base color) |
| --------- | -------------------------------------------------------------- | ---------------------------- |
| `success` | `bg-success-subtle border-success/20 text-success-foreground`  | `CheckCircle`                |
| `warning` | `bg-warning-subtle border-warning/20 text-warning-foreground`  | `AlertTriangle`              |
| `error`   | `bg-error-subtle border-error/20 text-error-foreground`        | `AlertCircle`                |
| `info`    | `bg-info-subtle border-info/20 text-info-foreground` (default) | `Info`                       |

Title: `text-sm font-medium`.

---

### 5.9 Tabs

**Base**: Radix `Tabs` (used on the settings page).

| Part    | Classes                                                                                                       |
| ------- | ------------------------------------------------------------------------------------------------------------- |
| List    | `flex overflow-x-auto border-b border-subtle` (scrolls horizontally on mobile)                                |
| Trigger | `py-2.5 px-4 text-sm font-medium text-secondary border-b-2 border-transparent`, color/border transition 150ms |
| Content | `pt-6`, fades in over 150ms                                                                                   |

States: hover `text-primary`; active `text-accent border-b-accent`; disabled `text-muted`.

---

### 5.10 Avatar

`rounded-full border-2 border-subtle bg-accent-subtle`, image `object-cover`. Fallback: first initial (`font-medium text-accent`) or a Lucide `User` icon.

| Size      | Dimensions | Initials    | Icon |
| --------- | ---------- | ----------- | ---- |
| `sm`      | 32px       | `text-xs`   | 16px |
| `default` | 40px       | `text-sm`   | 20px |
| `lg`      | 48px       | `text-base` | 24px |

---

### 5.11 Tooltip

**Base**: Radix `Tooltip`.

`z-50 max-w-60 rounded-md border border-emphasis bg-surface-hover px-2.5 py-1.5 text-xs font-medium text-primary shadow-sm`, fade + zoom in, slides from the trigger side. Keep tooltip text to one sentence.

---

### 5.12 Popover

**Base**: Radix `Popover`.

`z-50 max-w-[380px] max-h-[480px] overflow-auto rounded-xl border border-emphasis bg-surface shadow-lg`, fade + slide from the trigger side. Content manages its own padding. Used for the notification panel (5.19) and the calendar pickers in the mapping dialog.

---

### 5.13 Checkbox

**Base**: Radix `Checkbox`.

| Property   | Value                                                                    |
| ---------- | ------------------------------------------------------------------------ |
| Box        | `h-[18px] w-[18px] rounded-sm border-[1.5px] border-emphasis bg-surface` |
| Transition | background/border, 100ms                                                 |
| Hover      | `border-accent`                                                          |
| Checked    | `bg-accent border-accent`, white `Check` icon                            |
| Disabled   | `opacity-50 cursor-not-allowed`                                          |

**With label**: `flex items-start gap-2`; label `text-sm text-primary` and clickable; optional description `text-sm text-secondary` below.

---

### 5.14 Header / Navigation

#### App Header (`AppHeader`)

| Property        | Value                    |
| --------------- | ------------------------ |
| Background      | `bg-overlay`             |
| Backdrop filter | `backdrop-blur-[12px]`   |
| Border bottom   | `border-b border-subtle` |
| Height          | `h-14` (56px)            |
| Padding         | `px-6 sm:px-8`           |
| Position        | `sticky top-0`, `z-40`   |
| Layout          | `flex items-center`      |

Full width, no inner max-width wrapper.

| Section   | Content                                                              |
| --------- | -------------------------------------------------------------------- |
| **Left**  | Logo (5.23), then nav links (`hidden md:flex gap-1`) after a `gap-8` |
| **Right** | Notification bell (5.19) and user avatar menu, `gap-3`               |

The public header (`PublicHeader`, auth pages) uses the same treatment with `z-50`, `backdrop-blur-[14px]`, and the locale selector (5.26) on the right. The website header (`site-header.tsx`) is `h-14` with `backdrop-blur-md` and a `max-w-[1200px]` inner row.

#### Nav Link

`rounded-md py-2 px-3 text-sm font-medium text-secondary`, color transition.

- **Hover**: `text-primary bg-surface-hover`
- **Active (current route)**: `text-accent bg-accent-subtle`

#### User Menu

Trigger: default-size Avatar (40px). Opens a `DropdownMenu` (`min-w-[180px] rounded-lg border-emphasis bg-surface p-1 shadow-md`) with Settings and Log out (`text-error`).

---

### 5.15 Mobile Navigation

Below `md`, nav links collapse behind a `Menu` icon button that opens a Radix Dialog slide-out panel.

| Part         | Classes                                                                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overlay      | `fixed inset-0 z-50 bg-overlay backdrop-blur-sm`; tap to close                                                                                                      |
| Panel        | `fixed top-0 left-0 z-50 h-screen w-[280px] flex-col bg-surface border-r border-subtle shadow-lg`, slides in from the left                                          |
| Panel header | Logo + close (`X`) button, `px-6 py-4 border-b border-subtle`                                                                                                       |
| Links        | `px-6 py-3 text-base font-medium border-l-2`; active `text-accent bg-accent-subtle border-accent`, else `text-secondary` with hover `text-primary bg-surface-hover` |
| Footer       | User info (avatar + email in `text-sm text-secondary`) and Log out, `px-6 py-4 border-t border-subtle`                                                              |

The website has its own `mobile-nav.tsx` with the same tokens.

---

### 5.16 Form Layout

| Element       | Style                                                                        |
| ------------- | ---------------------------------------------------------------------------- |
| Field gap     | `space-y-5` (20px); `space-8` (32px) between sections                        |
| Section title | `heading-5`, `text-primary`; description `text-sm text-secondary mt-1`       |
| Label         | `Label` component, `block text-sm font-medium text-primary mb-1.5`           |
| Help text     | `text-sm text-secondary mt-1.5`                                              |
| Error message | `text-sm text-error mt-1.5`, replaces help text; link via `aria-describedby` |
| Actions       | `flex justify-end gap-3`, `mt-8`; primary action right, Ghost/Link "Cancel"  |

Labels always sit above inputs, which leaves room for longer translations. Single-field forms (e.g. email) may use one row: `flex gap-2`, input `flex-1`.

---

### 5.17 Skeleton and Loading

#### Skeleton

`Skeleton`: `animate-pulse rounded-md bg-surface-hover`. Match the shape being replaced:

| Element   | Shape                    |
| --------- | ------------------------ |
| Text line | `h-4 w-3/4 rounded-md`   |
| Heading   | `h-6 w-1/2 rounded-md`   |
| Avatar    | `h-10 w-10 rounded-full` |
| Button    | `h-10 w-24 rounded-lg`   |
| Input     | `h-10 w-full rounded-lg` |
| Card      | Full size, `rounded-xl`  |

Skeletons are `aria-hidden`; the container sets `aria-busy="true"`.

#### Spinner

`Spinner`: Lucide `Loader2` with `animate-spin text-accent`. Sizes `sm` 16px (in buttons), `default` 20px, `lg` 24px (standalone). Pass `label` to announce it (`role="status"` + `sr-only` text); otherwise it is decorative.

---

### 5.18 Empty State

`EmptyState`: `flex flex-col items-center text-center py-12 px-6 max-w-xs mx-auto`.

| Element         | Style                                                                        |
| --------------- | ---------------------------------------------------------------------------- |
| **Icon**        | In a `h-16 w-16 rounded-full bg-surface-hover text-muted` circle, `mb-4`     |
| **Heading**     | `heading-5` (`text-lg font-semibold font-heading text-primary`), `mb-2`      |
| **Description** | `text-sm text-secondary`, `mb-6`; say what the area shows and how to fill it |
| **Action**      | Optional `primary` or `link` button                                          |

---

### 5.19 Notification Bell

`NotificationBell`, in the app header before the avatar.

| Part         | Classes                                                                                                                                                         |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Button       | `h-10 w-10 rounded-lg text-secondary`, hover `bg-surface-hover text-primary`, Lucide `Bell`                                                                     |
| Unread badge | `absolute -right-1 -top-1 min-h-[18px] min-w-[18px] rounded-full border-2 border-canvas bg-error-fill px-1 text-2xs font-medium text-white`; zooms in on change |
| Panel        | Popover (5.12) at `w-96 p-0`                                                                                                                                    |
| Panel header | `px-4 py-3 border-b border-subtle`; title `text-sm font-medium`; "Mark all read" `text-xs font-medium text-accent`                                              |
| List         | `max-h-[28rem] overflow-y-auto`                                                                                                                                 |
| Empty        | Centered icon (`h-6 w-6 text-muted`) + `text-sm text-secondary`, `py-8`                                                                                         |

The button's `aria-label` includes the unread count.

---

### 5.20 Notification Item

`NotificationItem`: `group flex items-center gap-3 px-4 py-3 transition-colors`.

| State / Element | Style                                                                           |
| --------------- | ------------------------------------------------------------------------------- |
| Unread          | `border-l-2 border-l-accent bg-surface-hover`                                   |
| Read            | `bg-surface`, hover `bg-surface-hover`                                          |
| Icon            | `h-5 w-5`: `text-error` (error), `text-warning` (warning), `text-accent` (info) |
| Timestamp       | `text-xs text-muted`, relative ("3m ago")                                       |
| Description     | `text-xs text-secondary`                                                        |
| Action          | Inline link, `text-xs font-medium text-accent` (e.g. "Reconnect account")       |
| Dismiss         | `h-6 w-6` `X` button, hidden until row hover or focus                           |

---

### 5.21 Wizard Stepper

`Stepper` in `WizardLayout`, for the `/setup/*` flow.

- **Below `sm`**: text only: "Step N of M: _current step_" (`text-sm font-medium text-secondary`, step name `text-primary`).
- **`sm` and up**: a row of rings joined by a line, `pb-8`.

| Element      | Style                                                                                                                 |
| ------------ | --------------------------------------------------------------------------------------------------------------------- |
| Ring         | `h-5 w-5 rounded-full border-2 bg-canvas`; `border-accent` when done or current, else `border-subtle`                 |
| Ring content | Completed: `Check` (`h-3 w-3 text-accent`). Current: `h-2 w-2 bg-accent` dot. Upcoming: `bg-subtle` dot               |
| Label        | `mt-2 text-xs font-medium`; completed `text-primary`, current `text-accent font-semibold`, upcoming `text-muted`      |
| Line         | `h-0.5`, center of first ring to center of last; `accent` to `violet` gradient up to the current step, `subtle` after |

The current ring has `aria-current="step"`.

---

### 5.22 Footer

#### App Footer (`AppFooter`)

`border-t border-subtle p-6`; inner row `max-w-[1200px] mx-auto flex flex-col md:flex-row justify-between items-center gap-3`. Text and links are `text-xs text-secondary`, links hover `text-primary`. Not sticky.

#### Website Footer (`site-footer.tsx`)

Same tokens with a `max-w-[1200px]` row, `px-6 py-10`, logo plus project links (GitHub, docs).

---

### 5.23 Logo Component

`CalcloakLogo` / `CalcloakMark` from `@calcloak/ui/calcloak-logo`; the web app wraps it in a router `Link` to `/`.

| Property | Value                                                                              |
| -------- | ---------------------------------------------------------------------------------- |
| Mark     | Inline SVG, 24px default                                                           |
| Wordmark | "Calcloak", `font-medium text-base text-primary tracking-[-0.02em]`                |
| Lockup   | `horizontal`: `flex-row gap-2` (headers). `vertical`: `flex-col gap-1` (auth card) |

#### Color Behavior (`theme.css`)

| Context                              | Back shape (`.logo-back-shape`) | Front shape |
| ------------------------------------ | ------------------------------- | ----------- |
| Default                              | `muted`                         | `primary`   |
| Hover (only `@media (hover: hover)`) | `accent`                        | `primary`   |

The fill transition (180ms ease-out) only runs when `prefers-reduced-motion: no-preference`. Touch devices stay in the default state.

---

### 5.24 Switch

**Base**: Radix `Switch` (bidirectional sync toggle in the mapping dialog).

| Property | Value                                                                                           |
| -------- | ----------------------------------------------------------------------------------------------- |
| Track    | `h-6 w-10 rounded-full border-2 border-transparent`; off `bg-surface-active`, on `bg-accent`    |
| Thumb    | `h-5 w-5 rounded-full shadow-sm`; off `bg-secondary translate-x-0`, on `bg-white translate-x-4` |
| Motion   | 150ms ease-in-out                                                                               |
| Disabled | `opacity-50 cursor-not-allowed`                                                                 |

---

### 5.25 Radio Button

**Base**: Radix `RadioGroup` (destination calendar selection in setup).

Same box as Checkbox (`h-[18px] w-[18px] border-[1.5px] border-emphasis bg-surface`, hover `border-accent`) but `rounded-full`. Selected: inner `h-2 w-2 rounded-full bg-accent` dot. Label layout matches Checkbox.

---

### 5.26 Locale Selector

`LocaleSelector`, in the public header on auth pages.

| Property | Value                                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Trigger  | Borderless Select trigger: `px-2 py-1 text-xs text-secondary`, hover `bg-surface-hover text-primary`; leading icon `text-muted` |
| Options  | Language endonyms ("English (US)", "Português (BR)"), Select menu styling (5.3)                                                 |

Signed-in users change language on the settings page instead (Section 9).

---

## 6. Iconography

- **Library**: Lucide React (`lucide-react`), outline style.
- **Color**: `currentColor` by default; accent icons use `text-accent`.

### Sizes

| Tailwind  | Size | Usage                                            |
| --------- | ---- | ------------------------------------------------ |
| `h-4 w-4` | 16px | Inline with small text, alerts, list rows, menus |
| `h-5 w-5` | 20px | Default: buttons, inputs, nav, notifications     |
| `h-6 w-6` | 24px | Standalone icons, empty-state accents            |
| `h-8 w-8` | 32px | Empty-state and progress icons                   |

### Color Convention

| Context               | Token                         |
| --------------------- | ----------------------------- |
| Next to text          | `currentColor`                |
| Interactive / active  | `accent`                      |
| Disabled / decorative | `muted`                       |
| Semantic              | `error`, `warning`, `success` |

### Common Icons

| Context        | Icon                                                        |
| -------------- | ----------------------------------------------------------- |
| Add / connect  | `Plus`                                                      |
| Settings       | `Settings`                                                  |
| Calendar       | `Calendar`                                                  |
| Sync / refresh | `RefreshCw`                                                 |
| Success        | `Check`, `CheckCircle`                                      |
| Error          | `AlertCircle`                                               |
| Warning        | `AlertTriangle`                                             |
| Info           | `Info`                                                      |
| Close          | `X`                                                         |
| Expand / menu  | `ChevronDown`, `ChevronRight`, `Menu`                       |
| User           | `User`                                                      |
| Privacy        | `EyeOff`                                                    |
| Mapping        | `Link2`                                                     |
| Delete         | `Trash2`                                                    |
| Log out        | `LogOut`                                                    |
| Notifications  | `Bell`                                                      |
| Direction      | `ArrowRight`, `ArrowLeft`, `ArrowLeftRight` (bidirectional) |
| Sync health    | `Activity`                                                  |
| Language       | `Globe`                                                     |
| Loading        | `Loader2`                                                   |

The Calcloak mark uses the same 24x24 grid but is a brand asset, not a Lucide icon.

---

## 7. Gradient System

The teal-to-violet gradient is Calcloak's signature. Treat it as punctuation: it should draw the eye to one thing per viewport.

### Definitions (`theme.css`, `:root`)

```css
--gradient-text: linear-gradient(90deg, #5bb0cc 0%, #7c9ef5 60%, #a78bfa 100%);
--gradient-line: linear-gradient(90deg, transparent, rgba(91, 176, 204, 0.35), rgba(167, 139, 250, 0.35), transparent);
--gradient-btn: linear-gradient(135deg, #5bb0cc 0%, #8b7de8 100%);
--gradient-btn-hover: linear-gradient(135deg, #70c4de 0%, #a78bfa 100%);
--gradient-border: linear-gradient(135deg, rgba(91, 176, 204, 0.3) 0%, transparent 50%, rgba(167, 139, 250, 0.25) 100%);

/* Website ambient glows (very low alpha radial gradients) */
--glow-hero, --glow-diagram, --glow-cta
```

### Applying It

| Effect        | How                                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Gradient text | App: `bg-[image:var(--gradient-text)] bg-clip-text text-transparent`. Website: `.gradient-text` class (`website/src/app/globals.css`) |
| Divider       | `GradientSeparator` (`@calcloak/ui`): `h-px` `<hr>` filled with `--gradient-line`, usually `max-w-[560px] mx-auto`                    |
| Hover border  | `gradient-border-hover` class (`theme.css`): a masked `::before` with `--gradient-border` fades in on hover                           |
| CTA button    | `Button variant="gradient-cta"` (5.1)                                                                                                 |
| Ambient glow  | `background: var(--glow-*)` behind website hero, diagram, and CTA sections                                                            |

### Gradient Usage

- **Text**: overlines, one hero word, stat values, the 404 numeral. Never body copy or a whole heading.
- **Buttons**: `gradient-cta` only for the single headline action of a brand or first-value moment. Today: the website hero and open-source CTAs, and "Confirm sign-in" on the magic-link page. Always `size="lg"`. Never on destructive, small, icon-only, or repeated buttons. Every other primary action in the app is solid `primary`.
- **Contrast and focus**: the label is `accent-foreground` (dark), which clears 4.5:1 at both stops. The focus ring color matches the teal stop, so it must keep `ring-offset-2 ring-offset-canvas`.
- **Dividers, hover borders, glows**: fine wherever they don't compete with a gradient CTA or headline.
- **Limit**: at most one gradient text mark plus one gradient button in the same viewport (the website hero is the ceiling). Never on form input borders, status badges, semantic indicators, or loading states.

---

## 8. Motion & Animation

### Principles

- **Purposeful**: animation communicates state change, not decoration.
- **Fast**: most transitions take 150ms; nothing exceeds 300ms except ambient loops.
- **Respectful**: `prefers-reduced-motion: reduce` disables motion globally.

### Duration Tokens (`theme.css`)

| Token                       | Value | Usage                                     |
| --------------------------- | ----- | ----------------------------------------- |
| `--animate-duration-fast`   | 100ms | Button press, checkbox/radio              |
| `--animate-duration-normal` | 150ms | Hover, focus, dropdowns, tabs             |
| `--animate-duration-slow`   | 300ms | Dialog open/close, first-sync celebration |

Easing uses Tailwind's built-in `ease-out` (entering), `ease-in` (exiting), and `ease-in-out` (hover/color).

### Specific Animations

| Element            | Animation                                    | Where                |
| ------------------ | -------------------------------------------- | -------------------- |
| Button press       | `scale-[0.98]`                               | `Button`             |
| Menus, popovers    | Fade + short slide from trigger side         | Radix `data-[state]` |
| Dialog             | Fade + zoom; bottom-sheet slide on mobile    | `dialog.tsx`         |
| Skeleton           | `animate-pulse`                              | `Skeleton`           |
| Gradient border    | `::before` opacity 0 to 1, 300ms             | `theme.css`          |
| Gradient CTA hover | Swap to `--gradient-btn-hover` + glow        | `Button`             |
| Status dot         | `status-pulse` scale 1 to 1.5, fade, 2s      | `index.css`          |
| SyncPulse          | `pulse-slow` (3s), `dot-acknowledge` (400ms) | `index.css`          |
| Activity feed row  | `feed-row-enter`: fade + 8px slide, 150ms    | `index.css`          |
| First sync         | `first-sync-pop` / `first-sync-check`        | `index.css`          |
| Logo hover         | Back-shape fill, 180ms ease-out              | `theme.css`          |

### Reduced Motion

`theme.css` applies globally:

```css
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation-duration: 0.01ms !important;
    animation-delay: 0s !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
```

`index.css` also turns off `animate-pulse-slow` and `feed-row-enter` outright, and the logo hover transition only runs under `no-preference`.

---

## 9. Internationalization (i18n)

Calcloak ships English (US) and Portuguese (BR). All UI text lives in `packages/web/src/locales/*.json` and renders via `react-i18next`.

### Text Expansion

Portuguese runs 20-35% longer than English. Layouts must absorb it without overflow:

- **Buttons**: horizontal padding, never fixed widths.
- **Labels and headings**: no `truncate` or `max-width` unless an overflow strategy exists (e.g. a tooltip).
- **Form labels**: always stacked above inputs.
- **Toasts and alerts**: flexible height; longer messages wrap.

### Never Translated

- **Calcloak**
- **Provider names**: Google, Google Calendar, Microsoft, Microsoft Outlook, Microsoft 365
- **Technical identifiers**: email addresses, calendar IDs, timestamps

### Language Selection

- Signed out: the locale selector (5.26) in the public header; the browser locale is the default.
- Signed in: a Select on the settings page, saved with the profile. On save the app calls `i18n.changeLanguage()` and updates `<html lang>` without a reload.
- Language names are endonyms, so each renders in its own language.

Never hardcode UI strings; always use `t('key')`.

---

## 10. Accessibility

### Contrast

**WCAG AA minimum**: 4.5:1 for normal text, 3:1 for large text (18px+, or 14px+ bold) and for non-text elements (borders, icons, focus indicators).

Approximate ratios, computed from the OKLCH tokens:

| Foreground                      | On `canvas` | On `surface` | Pass          |
| ------------------------------- | ----------- | ------------ | ------------- |
| `primary`                       | ~16.9:1     | ~16.2:1      | AA, AAA       |
| `secondary`                     | ~7.4:1      | ~7.1:1       | AA, AAA       |
| `muted`                         | ~5.5:1      | ~5.3:1       | AA            |
| `accent`                        | ~8.3:1      | ~7.9:1       | AA, AAA       |
| `error`                         | ~6.4:1      | ~6.1:1       | AA            |
| `error-foreground`              | ~7.7:1      | ~7.4:1       | AA, AAA       |
| `success`                       | ~10.2:1     | ~9.8:1       | AA, AAA       |
| `warning`                       | ~10.3:1     | ~9.9:1       | AA, AAA       |
| `focus-ring`                    | ~5.6:1      | ~5.4:1       | AA (non-text) |
| `accent-foreground` on `accent` | ~8.3:1      | -            | AA, AAA       |
| `white` on `error-fill`         | ~4.9:1      | -            | AA            |
| `white` on `error-fill-hover`   | ~6.3:1      | -            | AA            |
| `white` on `error-fill-active`  | ~8.1:1      | -            | AA, AAA       |

Lowest `error` text pair in the app: ~5.1:1 (`text-error` on `error-subtle` over `surface-hover`).

`muted` passes AA but is reserved for placeholders, timestamps, and disabled or tertiary content, never primary actions.

### Focus Indicators

- `theme.css` sets a global `:focus-visible` outline (`2px solid var(--color-focus-ring)`, `2px` offset) and hides focus styling for mouse clicks.
- Components use the ring form: `focus-visible:ring-2 ring-focus-ring ring-offset-2 ring-offset-canvas`. The offset color must match the surrounding background.
- Radix primitives handle focus management; custom interactive elements must show a visible indicator.

### Keyboard

- Tab order follows the DOM; no positive `tabindex`.
- Escape closes dialogs, menus, and popovers. Arrow keys move within selects, menus, radio groups, and tabs.
- A "Skip to main content" link (`AuthenticatedLayout`) becomes visible on first Tab.

### Screen Readers

- **Live regions**: sync status changes and toasts use `aria-live="polite"`; error toasts are also announced assertively.
- **Forms**: errors link to inputs via `aria-describedby`; invalid fields set `aria-invalid="true"`.
- **Loading**: skeletons are `aria-hidden`; containers set `aria-busy="true"`.
- **Icons**: decorative icons are `aria-hidden`; icon-only buttons have an `aria-label` that gives context ("Delete mapping: Personal to Work", "Notifications, 3 unread").
- **Wizard**: `aria-current="step"` on the current step.
- `<html lang>` follows the active locale.

### Touch Targets

- Minimum 44x44px on mobile. `sm` buttons (32px) are for desktop contexts only, or need padding to reach the minimum.
- Checkbox and radio click targets include their label.

### Color Independence

Never use color alone to convey state. Pair it with an icon (error icon + red), text (status label + colored dot), or a pattern (left border on unread items). The teal-violet gradient stays distinguishable under common color vision deficiencies because its endpoints differ in luminance as well as hue.

---

## 11. Tailwind CSS v4 Integration

- **Source of truth**: `packages/ui/src/styles/theme.css`. Consumers add `@import 'tailwindcss';` then `@import '@calcloak/ui/theme.css';` (`packages/web/src/index.css`, `website/src/app/globals.css`).
- **`@theme`** holds colors, font families, radii, shadows, and duration tokens, so Tailwind generates utilities for them (`bg-surface`, `rounded-xl`, `shadow-md`, `font-heading`).
- **`:root`** holds values Tailwind can't model as theme tokens: gradients, glows, focus/dot shadows. Use them with arbitrary values: `bg-[image:var(--gradient-text)]`, `shadow-[var(--shadow-focus-accent)]`, `[background:var(--gradient-btn)]`.
- **Shared classes** in `theme.css`: `.gradient-border-hover`, `.logo` / `.logo-back-shape`, and the text utilities in Section 3. App-only keyframes live in `packages/web/src/index.css`.
- Prefer utility classes over custom CSS; keep component styles in the component file; merge conditional classes with `cn()`; define variants with `cva`.
