---
name: regenerate-icons
description: Regenerate the Meowdo extension icons (16/32/48/128 px cat-eared checkbox + amber reminder bell on a blue gradient tile) from the vector source icons/icon.svg via the LogoLoom MCP tools. Use when the icon design changed, the icons are missing, or after editing icons/icon.svg or icons/icon16.svg.
---

# Regenerate the Meowdo icons

The icon is a **hand-written SVG**: the source of truth is `icons/icon.svg` (512 viewBox). The PNGs
the manifest references are rendered from it.

## The design (keep to this recipe)

- **One bold white hero:** a chunky rounded checkbox that grew two **cat ears**, so it reads as a
  cat head, with a fat blue **check mark** inside (round caps and joins).
- **Rich two-stop diagonal gradient** tile: `#4f8ff7` → `#1d3fbf`, as a rounded square
  (`rx=104` on 512, with a 24px inset).
- **One warm accent:** an amber **reminder bell** (`#fbbf24`, stroke `#d97706`) worn like a
  collar bell at the bottom right, with two faint white "ringing" arcs.
- No fine detail. Everything must still read at 16px.
- `icons/icon16.svg` is a **simplified 16px variant** (16 viewBox) with a full-bleed tile, the
  eared checkbox and the check only. The bell would be mush at the toolbar size.

## Pipeline: SVG → LogoLoom → PNGs

1. **Edit** `icons/icon.svg` (and `icons/icon16.svg` if the hero changed). Preview it in Chrome.
2. **Optimize:** pass the SVG to `mcp__logoloom__optimize_svg`. Load the tools first with
   ToolSearch `select:mcp__logoloom__optimize_svg,mcp__logoloom__export_brand_kit`.
   Keep the readable, commented `icon.svg` in the repo. The optimized output feeds the next step.
3. **Brand kit:** call `mcp__logoloom__export_brand_kit` with the optimized SVG, `name: "Meowdo"`,
   brand colors (`primary #2563eb`, `secondary #fbbf24`), and an `outputDir` **outside the repo**
   (a scratch dir). It writes `icon-{16…1024}.png`, a favicon, OG and social images, mono
   variants and `BRAND.md`.
4. **Extension PNGs:**
   ```bash
   icons/render_icons.sh <outputDir>/icon-1024.png
   ```
   This downscales the 1024px master to `icon128/48/32.png` with `sips -z`, and renders
   `icon16.svg` with headless Chrome (16× then downscaled) to `icon16.png`. The output sizes are
   exact, with transparent corners.
5. Reload the unpacked extension, check the toolbar icon at 16px, and re-run `promo/shoot.sh`.
   The promo pages use `icons/icon32.png` and `icons/icon128.png`.

**Fallback without LogoLoom:** `icons/render_icons.sh` with no argument renders `icon.svg` to
1024px with headless Chrome itself and then does the same downscale. The procedural
`gen_icons.py` generator was retired when the icon moved to SVG.

## Notes

- `manifest.json` references exactly `icons/icon{16,32,48,128}.png`, and `build.sh` ships only
  those four. The SVGs and the script are dev-only.
- Requires macOS `sips` and Google Chrome at the default path.
