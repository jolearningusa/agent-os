# Agent Cloud browser icons

These files replace DSH's whale icons in the built web app
(`/opt/dsh/apps/web/dist/` in the image; see `docker/dsh/Dockerfile`). They keep
DSH's file names, so DSH's `index.html` and `manifest.webmanifest` pick them up
unchanged and `vendor/dsh` stays an unmodified upstream pin.

The artwork is the emblem of the Josephine Learning Studio logo (supplied by
the project owner on 2026-12-15), cropped above the wordmark. The source PNG
had its checkerboard baked in, so light neutral pixels were made transparent.

| File | Used for | How it was made |
| --- | --- | --- |
| `favicon.svg`, `favicon-dark.svg` | Browser tab, light and dark mode | Transparent emblem, 96 px PNG inside an SVG (DSH's `index.html` links SVG favicons) |
| `apple-touch-icon.png` (180) | iPhone/iPad home screen | Emblem at 84% on white |
| `icon-192.png`, `icon-512.png` | Installed web app | Emblem at 86% on white |
| `icon-maskable-512.png` | Android home screen (cropped to a circle or squircle) | Emblem at 70% on white, inside the mask's safe zone |

Only the browser-level icons change. The whale inside the app (sidebar and
empty-chat hero) is drawn by DSH's React code; DSH has a `sidebar.brand.mark`
plugin slot for replacing it without a fork.
