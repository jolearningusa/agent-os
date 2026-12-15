# Agent Cloud browser icons

These files replace DSH's whale icons in the built web app
(`/opt/dsh/apps/web/dist/` in the image; see `docker/dsh/Dockerfile`). They keep
DSH's file names, so DSH's `index.html` and `manifest.webmanifest` pick them up
unchanged and `vendor/dsh` stays an unmodified upstream pin.

The artwork is the Studio icon from `jolearningusa/zhao5`
(`frontend/public/brand/backtag-studio*.{svg,png}`).

| File | Used for | Source |
| --- | --- | --- |
| `favicon.svg`, `favicon-dark.svg` | Browser tab, light and dark mode | `backtag-studio.svg` |
| `apple-touch-icon.png` (180) | iPhone/iPad home screen | `backtag-studio-180.png` |
| `icon-192.png`, `icon-512.png` | Installed web app | `backtag-studio.svg` rendered at 192; `backtag-studio-512.png` |
| `icon-maskable-512.png` | Android home screen (cropped to a circle or squircle) | `backtag-studio.svg` on a full-bleed `#0d1934` square, artwork scaled to 0.8 so it stays inside the mask's safe zone |

Only the browser-level icons change. The whale inside the app (sidebar and
empty-chat hero) is drawn by DSH's React code; DSH has a `sidebar.brand.mark`
plugin slot for replacing it without a fork.
