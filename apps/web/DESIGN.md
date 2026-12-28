# CatalogOS Design System — Technical Workbench

## 1. Color Tokens
- `--bg-app`: `#FFFFFF` (primary full-bleed workspace canvas)
- `--bg-sidebar`: `#F7F8F9` (unified light navigation rail)
- `--bg-subtle`: `#F9FAFB` (table headers, secondary panels)
- `--bg-hover`: `#F3F4F6` (row and nav hover)
- `--bg-active`: `#EBEEF2` (active sidebar item)
- `--border-default`: `#E5E7EB` (1px structural hairlines)
- `--border-subtle`: `#F0F2F5` (inner table row dividers)
- `--text-primary`: `#111827`
- `--text-secondary`: `#4B5563`
- `--text-muted`: `#6B7280`
- `--accent`: `#1D4ED8` (hover `#1E40AF`, tint `#EFF6FF`) — primary CTAs, active tab indicators, focus rings, links
- Semantic indicators (6px status dots & inline text only):
  - Success: `#15803D`
  - Warning: `#B45309`
  - Danger: `#B91C1C`

## 2. Typography
- UI Sans: `Inter` (`400`, `500`, `600`) with `font-feature-settings: "cv02", "cv03", "cv04", "cv11"`
- Monospace: `JetBrains Mono` / `ui-monospace` strictly for SKUs, ETIM codes, file sizes, and code/JSON previews
- Numeric alignment: `font-variant-numeric: tabular-nums` on all counts, metrics, and table numbers

## 3. Geometry & Elevation
- Radius: `6px` (`rounded-md`) for buttons, inputs, panels; `4px` (`rounded`) for tags; `0px` for full-bleed tables and structural dividers
- Flat 1px hairline architecture (`border-default`); elevation shadows reserved for modals, drawers, and popovers
