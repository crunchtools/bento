# Vendored third-party assets

- `patternfly.min.css` — PatternFly, version **6.4.0**, MIT licensed.
  Source: `@patternfly/patternfly@6.4.0` on the npm registry
  (sha512 integrity recorded in that release). Pinned per constitution S2.

- `assets/fonts/*.woff2`, `assets/pficon/*.woff2` — the font and icon files that
  `patternfly.min.css` references under `./assets/*`, from the same
  `@patternfly/patternfly@6.4.0` package. Vendored so the UI serves them locally with no
  network fetch and no 404s; only the files the CSS actually references are included.
