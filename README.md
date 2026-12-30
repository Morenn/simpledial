# Simple SpeedDial

A clean, privacy-focused, and customizable Speed Dial new-tab browser extension with instant search, custom widgets, groups, sections, stacks, tags, seasonal themes, WebDAV/HTTP sync, an encrypted Secrets Vault, and automatic backups.

## Installation

### From store
- **Chrome Web Store:** [Simple SpeedDial for Chrome](https://chromewebstore.google.com/detail/simple-speeddial/kpikbmlhnegbgobbnfbbpffkedjjiajn)
- **Firefox Add-ons:** [Simple Dial for Firefox](https://addons.mozilla.org/en-US/firefox/addon/simple-dial/)
- **Microsoft Edge Add-ons:** [Simple SpeedDial for Edge](https://microsoftedge.microsoft.com/addons/detail/simple-speeddial/apbaccnojalophdpgohmbappaehdkljo)

### Manually
- **Chrome / Edge (Chromium):** Open `chrome://extensions` or `edge://extensions`, enable **Developer mode**, and click **Load unpacked** to select the repository root (or package it from the repository root).
- **Firefox:** Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on...**, and select `manifest.json` from the repository root (or package the repository root as a `.zip`/`.xpi`).

## Features

- **Groups, Sections, Stacks & Tags** — Organize bookmarks into tabbed groups with customizable per-group sections (fractional widths `Auto`/`1/3`/`1/2`/`2/3`/`Full`, integer-only `Max rows` with vertical scroll, background color tint with strength slider & live preview, and optional **Allow collapsing** / **Auto-collapse on load**), folder-like bookmark stacks, and global searchable tags. Supports emojis or custom icon URLs, drag-and-drop ordering, tile/widget lock toggle, hover notes, custom tile colors, tall tile layout, and automatic tile colors extracted from favicons.
- **Privacy Controls** — Mark bookmarks, stacks, and groups as private (`Mark as private` / `Remove private flag`) in a separate `myspeeddial-private-bookmarks` store (with optional `private.json` WebDAV Folder sync), keeping borders sharp while blurring text/icons with per-target hover/focus reveal toggles. Note: private flags control client-side visual hiding and are **not** Vault-encrypted. Double-clicking non-interactive blank space toggles **Privacy Veil (boss mode)** (blur/hide bookmarks, groups, widgets, and/or background), persisted across reloads and synced across tabs. Right-clicking blank space opens a quick context menu with live Manage actions, privacy mode toggle, create bookmark/section, and add widget.
- **Instant Search & Custom Widgets** — Search bookmarks across groups (including tags and notes) with selectable search bar styles, or build declarative custom widgets in **Settings → Custom Widgets** with JSON export/import, duplication, and manual **Load from URL** with **Update** and **Revert**:
  - **Custom Search** — Simple URL templates and multi-variable JSON templates (text, comma list, dropdown, multi-select), custom icons, grouped engine switchers, and prefix auto-routing. See [Search Widgets Guide & Examples](https://github.com/Morenn/simpledial-widget-examples/tree/main/search/README.md).
  - **TimeZone** — Multi-zone live clocks (12h/24h, optional seconds) with an interactive click-to-edit TimeZone Calculator and day-shift badges. See [TimeZone Widgets Guide & Examples](https://github.com/Morenn/simpledial-widget-examples/tree/main/timezone/README.md).
  - **REST / JSON Status** — Poll `GET`/`HEAD` JSON endpoints with dot/bracket `jsonPath` extraction, value mapping, scaling, `ok`/`warn`/`err` rule matching, up to 6 collapsible extra metrics, widget grouping, and optional Secrets Vault-encrypted auth headers. See [REST Status Widgets Guide & Examples](https://github.com/Morenn/simpledial-widget-examples/tree/main/rest-status/README.md).
  - **Simple Notes / Scratchpad** — Multi-entry notes, checkable to-do lists, timed, multi-day, relative (`days`/`hours`/`mins`), and date-time reminders with live countdowns, plus compact modal mode. See [Notes Widgets Guide & Examples](https://github.com/Morenn/simpledial-widget-examples/tree/main/notes/README.md).
  - **Weather** — Current conditions and forecasts via Open-Meteo (default) or OpenWeatherMap (optional Secrets Vault-encrypted API key), with `pill`, `small`, `medium`, and detailed modal views.
  - **RSS / Atom Feed** — Subscribe to RSS/Atom feeds with unread counters, item read/unread toggles, and widget grouping.
- **Workspace Layout & Widget Placement** — Place built-in and custom widgets across **Header**, **Left**, **Center**, **Right**, and **Footer** spaces by dragging directly on the new-tab page (respecting tile/widget lock) or via **Settings → Appearance → Widgets** (always available even when locked) with `↑`/`↓` ordering, alignment, and row-break controls, plus a footer status bar and movable Date & Time display with a click-to-open **Mini Calendar** (ISO week numbers, Notepad reminder highlights, and **WebCAL** / **CalDAV** integration).
- **Extension Toolbar Popup** — Pin Search, TimeZone, Weather, RSS/Atom, and Notes (Tasks & Reminders) widgets or groups to the browser toolbar popup with optional per-category tabs, unread/reminder badge indicators, and one-click deep-linking to New Tab modals.
- **Experimental Features (Opt-In)** — Disabled by default under **Settings → Advanced → Experimental Features** and gated behind optional browser permissions (`tabs` / `alarms`): **Save Current Tab** to bookmarks from the popup, **Tab Collections** (`http:`/`https:` tab capture & restore), and a **Background Worker** for toolbar badge and reminder/RSS polling.
- **Keyboard Navigation & Shortcuts** — Navigate groups, tiles, and search with the keyboard and view the built-in shortcut palette.
- **Themes & Appearance** — Switch between Dark and Light modes, built-in seasonal themes (**Spring**, **Summer**, **Autumn**, **Winter**), or load custom CSS from a file or URL. Customize background images (file or URL, with automatic native WebP/JPEG downscaling up to `1920×1080` / `2 MB`), background dim overlay, header/footer and tile transparency, and independent tile/group sizes.
- **Synchronization** — Sync bookmarks via built-in browser sync, Direct HTTP/HTTPS endpoints, or WebDAV (including **WebDAV Folder Sync** for config, custom widgets, backups, background, and optional `private.json`) with optional Secrets Vault credential encryption, blurred Server URL & Username fields (`:hover`/`:focus` reveal), `ETag` `If-Match` concurrency, permanent-delete tombstones, `dbuid`/stale-device conflict detection, per-part conflict resolution (guarded on missing URL/credentials or locked Vault), and an interactive **Merge Wizard**.
- **Secrets Vault** — Encrypt sync credentials, REST widget auth tokens, weather API keys, CalDAV credentials, private WebCAL/CalDAV URLs, and optional per-calendar event caches at rest using `AES-GCM` with `PBKDF2` (`PBKDF2-SHA512` / `PBKDF2-SHA256`), `<secret saved>` input masking, cross-tab lock synchronization, optional idle auto-lock, an **Encrypted Items in Vault** overview in **Settings → Security**, and 90-day password expiry reminders.
- **Backups & Import/Export** — Automatic scheduled local backups with retention limits, WebDAV folder remote backup indexing (`L`/`R` location badges, separate local/remote retention, and device tracking), manual bookmark & config snapshots, **Upload & Restore** from backup files, JSON and NETSCAPE HTML bookmark import/export, a **Browser Bookmarks Import Wizard** with folder depth mapping, custom widget library export/import, and optional browser bookmarks folder sync.
- **HouseKeeper** — Soft-delete recovery and automatic cleanup, dead-link checking/highlighting, and automatic favicon refreshing.
- **Localization** — Supports English, Czech, German, Finnish, French, Dutch, Slovak, and Ukrainian.

## Default Widget Placement

Widgets can be placed in **Header**, **Left**, **Center**, **Right**, or **Footer** spaces (and optional widgets can be set to **Disabled**) in **Settings → Appearance → Widgets**.

### Built-in Widgets

| Widget | Default Space | Notes |
|--------|---------------|-------|
| Group selector | `header` | Cannot be disabled |
| Manage buttons | `header` | Can be disabled (actions remain in blank-area context menu) |
| Search bar | `center` | Cannot be disabled |
| Bookmarks | `center` | Fixed placement |
| Sync status | `footer` | Can be disabled |
| Date & Time | `footer` | Can be disabled |
| Shortcut palette | `footer` | Can be disabled |
| Bookmarks count | `footer` | Can be disabled |
| Storage usage | `disabled` | Optional local/sync storage meter |
| Tab Collections | `disabled` | Experimental; auto-activated when a collection is created |

### Custom Widget Types

| Widget Type | Default Space | Groupable | Notes |
|-------------|---------------|-----------|-------|
| RSS / Atom Feed (`rss-feed`) | `left` | Yes | Inherits group space when added/joined to an existing group |
| REST / JSON Status (`rest-status`) | `left` | Yes | Inherits group space when added/joined to an existing group |
| Weather (`weather`) | `left` | No | `pill`, `small`, `medium` inline + `big` modal on click; Open-Meteo default or API-key provider |
| Time Zone (`timezone`) | `right` | No | — |
| Notes / Scratchpad (`notes`) | `right` | No | — |
| Custom Search (`custom-search`) | `right` | Yes | Inherits group space when added/joined to an existing group |

## Mini Calendar, WebCAL & CalDAV Configuration

Click the **Date & Time** widget on the new-tab page to open the mini calendar (ISO week numbers, **green** future / **red** past Notepad reminder highlights, colored dots for external calendar events, and a `↻` refresh button with a 30-second cooldown).

### Where to Configure
Open **Settings → Appearance → Widgets**, find **Date & Time**, and click the **`✏️` Edit** button to configure:
- **Week starts on:** `Monday` or `Sunday`.
- **Calendars (`0 / 10`):** Add up to **10** combined **WebCAL** and **CalDAV** calendars, toggle individual feeds on/off, or set refresh intervals.
- **Notepad reminders sync:** Select which **CalDAV** calendar receives reminders created/updated/deleted in Simple Notes (via the `📝` button on a CalDAV row or the **Notepad reminders sync** dropdown).

### WebCAL Examples (Read-Only Subscriptions)
Use **+ Add WebCAL** for public holiday calendars or read-only `.ics` / `webcal://` links (`webcal://` is automatically converted to `https://`):

```text
https://calendar.google.com/calendar/ical/en.slovak%23holiday%40group.v.calendar.google.com/public/basic.ics
webcal://example.com/team-schedule.ics
```

### CalDAV Examples (Nextcloud & Standard CalDAV)
Use **+ Add CalDAV** for private calendars or two-way Notepad reminder sync. The URL must point to a **specific calendar collection** (not just `/remote.php/dav/`):

```text
https://nextcloud.example/remote.php/dav/calendars/<user>/<calendar>
https://nextcloud.example/remote.php/dav/calendars/admin/personal
```

- **Finding the URL in Nextcloud:** Open **Nextcloud Calendar** → click the **3 dots (`⋯`)** next to a calendar → **Copy private link**.
- **Username & Password:** Enter your Nextcloud **username** and an **App Password** (*Nextcloud → Personal settings → Security → Devices & sessions → Create new app password*). When **Secrets Vault** is enabled, passwords are encrypted locally at rest.

## Known Issues

- **WebDAV `HTTP 405 (Method Not Allowed)` in browser console/network logs:** When using **WebDAV Folder Sync** against a server that does not support `PROPFIND` (returning `405` or `501`), backup directory initialization falls back to `MKCOL`. If a backup folder (`backups/`, `backups/bookmarks/`, `backups/config/`) already exists on the server, `MKCOL` returns `HTTP 405 (Method Not Allowed)` per WebDAV RFC 4918. This is harmless and sync continues to work normally; servers that support `PROPFIND` (such as Nextcloud/SabreDAV) avoid these `405` responses.

---

*Co-developed with Antigravity (Gemini).*
