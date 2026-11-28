# Landing-page fonts

Used only by the public landing page at `/{locale}` (ADR-0033), loaded by `landing.ts` through
`next/font/local`. The app keeps Inter (latin) and Vazirmatn (Persian) from `@fontsource-variable`
(P1-09); Persian text on the landing page uses that same Vazirmatn.

The files are copied **unmodified** from the Fontsource npm packages (fetched once with
`npm pack`, not added as dependencies):

| File                                      | Package                                       | SHA-256                                                            |
| ----------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------ |
| `geist-latin-400-normal.woff2`            | `@fontsource/geist@5.3.0` `files/`            | `ead637fd0b6b887d829b3ce3f25fdc242b1de0cfb69c0d97987933675d1315ba` |
| `geist-latin-500-normal.woff2`            | `@fontsource/geist@5.3.0` `files/`            | `6145bf6706dbc1b6686f04f871489cf724951f00b752745896ccdcac07639a53` |
| `geist-latin-600-normal.woff2`            | `@fontsource/geist@5.3.0` `files/`            | `edde7cc4e2719898f981a6d970a756030fff75a8ed36dd6a457a60181b889ebf` |
| `instrument-serif-latin-400-normal.woff2` | `@fontsource/instrument-serif@5.3.0` `files/` | `5eb09b5ac0e28b67c2f041c8ba6d244604ca0c0980d65912ab2d47fed84ddc31` |
| `instrument-serif-latin-400-italic.woff2` | `@fontsource/instrument-serif@5.3.0` `files/` | `5a51946dfffa82972bc98745359c46761515641fda557c25116459a9f83da4a7` |

Verify with `sha256sum apps/web/app/fonts/*.woff2`.

## Licences

Both families are under the SIL Open Font License 1.1; the full texts ship next to the files:

- Geist — Copyright 2024 The Geist Project Authors — [`Geist-OFL.txt`](./Geist-OFL.txt)
- Instrument Serif — Copyright 2022 The Instrument Serif Project Authors —
  [`InstrumentSerif-OFL.txt`](./InstrumentSerif-OFL.txt)

The OFL allows bundling and redistribution with software; the fonts are not sold on their own and
keep their reserved names (no modified versions are shipped).

## Updating

1. `npm pack @fontsource/geist@<version> @fontsource/instrument-serif@<version>` in a temporary
   directory and extract the tarballs.
2. Copy the same `files/*-latin-*.woff2` files over these, and the `LICENSE` files over the
   licence texts.
3. Update the table above (`sha256sum`) and the versions.
