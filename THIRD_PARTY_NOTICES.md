# Third-party data, fonts, libraries and audio

GPS-A320PFD is a non-certified situational-awareness and demonstration project.
The project's original source code and documentation are released under the MIT
License (see `LICENSE`). The third-party data, fonts, libraries and audio listed
below are **not** relicensed under MIT and remain subject to their own terms.
The notices below do not imply that any upstream provider endorses this project.

## Terrain and elevation data

Terrain data: **Mapzen / AWS Terrain Tiles (Terrarium)** — Mapzen, a Linux
Foundation project.

* ArcticDEM terrain data DEM(s) were created from DigitalGlobe, Inc., imagery and
  funded under National Science Foundation awards 1043681, 1559691, and 1542736;
* Australia terrain data © Commonwealth of Australia (Geoscience Australia) 2017;
* Austria terrain data © offene Daten Österreichs – Digitales Geländemodell (DGM) Österreich;
* Canada terrain data contains information licensed under the Open Government Licence – Canada;
* Europe terrain data produced using Copernicus data and information funded by the
  European Union - EU-DEM layers;
* Global ETOPO1 terrain data U.S. National Oceanic and Atmospheric Administration;
* Mexico terrain data source: INEGI, Continental relief, 2016;
* New Zealand terrain data Copyright 2011 Crown copyright (c) Land Information New Zealand
  and the New Zealand Government (All rights reserved);
* Norway terrain data © Kartverket;
* United Kingdom terrain data © Environment Agency copyright and/or database right 2015.
  All rights reserved;
* United States 3DEP (formerly NED) and global GMTED2010 and SRTM terrain data
  courtesy of the U.S. Geological Survey.

Upstream attribution and terms:

- <https://github.com/tilezen/joerd/blob/master/docs/attribution.md>
- <https://github.com/tilezen/joerd/blob/master/docs/data-sources.md>
- <https://registry.opendata.aws/terrain-tiles/>
- NOAA ETOPO1 is not to be used for navigation.

The bundled global DEM was created from Terrarium tiles at zoom 5, then
resampled to a 5 arc-minute grid, quantized, clipped so negative values are
zero, and gzip-compressed. The optional fine-terrain downloader fetches zoom 11
Terrarium tiles on explicit user action and stores decoded tiles locally.
Those are modified/derived datasets, not original project data. See
`docs/geodata.md` and `public/data/geodata-manifest.json` for the processing
record and checksums.

## Geoid

EGM96 geoid (WW15MGH.GRD), courtesy of NASA GSFC / NGA. The bundled 15 arc-minute
grid is a derived, resampled 1 cm quantized gzip version.

Reference: Lemoine, F.G. et al. (1998), *The Development of the Joint NASA GSFC
and the National Imagery and Mapping Agency (NIMA) Geopotential Model EGM96*,
NASA/TP-1998-206861.

## Base map

Natural Earth 1:50m Admin 0 – Countries (public domain) through `world-atlas`
2.0.2 and `topojson-client` 3.1.0.

Copyright 2013–2019 Michael Bostock (`world-atlas`) and Copyright 2012–2019
Michael Bostock (`topojson-client`). Both are distributed under the ISC-style
permission notice:

> Permission to use, copy, modify, and/or distribute this software for any
> purpose with or without fee is hereby granted, provided that the above
> copyright notice and this permission notice appear in all copies.
>
> THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
> REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
> AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
> INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
> LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
> OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
> PERFORMANCE OF THIS SOFTWARE.

Natural Earth: <https://www.naturalearthdata.com/about/terms-of-use/>.

## Optional offline satellite basemap (EOxCloudless 2025)

The optional local satellite tile pack under `public/map-tiles/eox2025/` is
downloaded from **EOxCloudless 2025** (Sentinel-2 cloudless):
<https://cloudless.eox.at/>. The EOX WMTS capabilities for layer
`s2cloudless-2025_3857` (retrieved 2026-12-30) license it under the
**Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International
License (CC BY-NC-SA 4.0)**: <https://creativecommons.org/licenses/by-nc-sa/4.0/>.

Required visible attribution whenever the imagery is displayed:

> EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2025)

The attribution must be visible with the imagery and preserved in screenshots
or exports that show it. This project keeps it in the map information block at
the very bottom of the app page.

Use limits and redistribution:

- CC BY-NC-SA 4.0 is a **non-commercial** license: commercial use of the
  imagery requires separate permission from EOX. Adaptations of the imagery
  must be shared under the same license. The free public endpoint has no SLA
  and a Fair Use Policy applies. Do not resell or redistribute the raw tiles
  as a standalone GIS dataset or competing tile service.
- The project downloads a small regional subset **locally** with
  `scripts/fetch_satellite_tiles.py` (serial, rate-limited) only to provide an
  offline embedded basemap in this app. `public/map-tiles/` is excluded by
  `.gitignore` and the raw tiles are **not** part of this repository or any
  redistributed source archive. Rebuild them locally with the script.
- Tile responses with no imagery (open ocean) can be 256×256 opaque white PNG
  placeholders instead of JPEGs. The script stores the original bytes and
  lists them in the manifest's `placeholderTiles`; the map skips them and
  shows the vector ocean/land fallback instead. They are not imagery.
- The pack under `public/map-tiles/` is generated output, not project code.
  See `public/licenses/EOxCloudless-2025.txt` and `docs/satellite-map.md` for
  coverage, attribution and limits.

## Fonts

PFD Mono is a renamed, subset and modified derivative of **Noto Sans Mono**
(weight instances 380–600, printable ASCII subset, slash contours removed from
the `zero` glyph). Noto Sans Mono is licensed under the SIL Open Font License,
Version 1.1. The full license text is in
`public/licenses/OFL-NotoSansMono.txt` (and in `src/assets/fonts/`).

## Software libraries

The build uses Vite, TypeScript, Vitest, Playwright, vite-plugin-pwa, fflate,
world-atlas and topojson-client. Their license texts are retained in their
respective npm packages; `package-lock.json` records exact versions. They are
not part of the project's own code license.

## Audio

The 25 MP3 files under `public/audio/gpws/` were supplied by the project owner
in `安卓软件需求素材/gpws/` and copied byte-for-byte. The requirement inventory
records that 11 files have an ID3 `Title` field of `101soundboards.com`.
**The project owner has confirmed to the maintainers (2026-12-30) that they hold
the right to redistribute these recordings with this project, its public source
repository, PWA and APK.** These recordings are not licensed under the MIT
License; their original rights remain with their respective owners. Anyone
reusing a recording outside this project should verify its terms directly.
The `cchord` and `100_kt` cues are synthesised locally by the application and
are not recordings. See `docs/audio.md` for the file-by-file inventory.

## Aerofly A320 performance-parameter reference

The owner supplied an Aerofly FS APK for behavioral research. No Aerofly
images, fonts, audio, TMD/TMC files, source code or other assets are included
in `gps-pfd/`. A small number of A320 performance parameters and relationships
(flap/configuration speed limits, default gross mass, wing area, approach speed
and the VLS/VFE formulas) were read and converted to support the project's own
non-certified live speed-reference inference. The derived constants live in
`src/a320/index.ts`; the project-owned heuristic and its assumptions are
documented in `docs/live-a320-inference.md`. These numbers are not certified or
operational A320 data, and the inference is not a reproduction of Aerofly's
native automatic-flight or auto-flap logic. Raw research extracts remain outside
the deliverable under the workspace's `_apk_research/` directory. Confirm the
terms for any public redistribution of derived parameters with the rights
holder; no Aerofly material is relicensed by this project.

## No endorsement / safety

Mapzen, the Linux Foundation, AWS, NASA, NGA, USGS, NOAA, Natural Earth, EOX IT
Services GmbH, the Copernicus Programme / ESA, OpenStreetMap contributors and
any other upstream data provider have not reviewed or endorsed this project.
GPS-A320PFD is **not a certified flight instrument** and must not be used for
aircraft control, navigation, approach or landing decisions.
