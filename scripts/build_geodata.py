#!/usr/bin/env python3
"""构建 gps-pfd 离线高程数据（EGM96 15' 大地水准面 + 5' 全球基础 DEM）。

用法（在 gps-pfd/ 目录或任意位置执行均可）：

    python scripts/build_geodata.py
    python scripts/build_geodata.py --zoom 4 --refresh

产物（默认写入 public/data/）：
    egm96-15.bin.gz         gzip 压缩的小端 int16 格网，行优先、自北向南
    dem-5min.bin.gz         gzip 压缩的小端 int16 格网，行优先、自北向南
    geodata-manifest.json   格式、版本、来源、许可、SHA-256 校验和

依赖：Python 3.9+、numpy、Pillow（仅使用标准库 urllib 下载）。
脚本可重复运行：下载的文件缓存在系统临时目录，校验失败会自动重下；
`--refresh` 强制重新下载。运行时应用不访问网络。
"""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import gzip
import hashlib
import io
import json
import math
import os
import shutil
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image


ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT_DIR = ROOT / "public" / "data"
DEFAULT_CACHE_DIR = Path(tempfile.gettempdir()) / "gps-pfd-geodata-cache"

GEOID_URL = (
    "https://gpsmet.umd.edu/gps_pod/"
    "L1A_L1B_ExcessPhase_v1.3_20251216_addconfig2/TEC_EDP/geoids/WW15MGH.GRD"
)
TILE_URL_TEMPLATE = (
    "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
)
USER_AGENT = "gps-pfd-geodata-builder/1.0 (offline PFD project; Python urllib)"

SCHEMA = "gps-pfd-geodata/1"
VERSION = 1

ATTRIBUTION_LINES = [
    "Mapzen Terrain Tiles (Terrarium) — Mapzen, a Linux Foundation project, "
    "distributed via the Registry of Open Data on AWS (elevation-tiles-prod).",
    "ArcticDEM terrain data DEM(s) were created from DigitalGlobe, Inc., imagery and "
    "funded under National Science Foundation awards 1043681, 1559691, and 1542736;",
    "Australia terrain data © Commonwealth of Australia (Geoscience Australia) 2017;",
    "Austria terrain data © offene Daten Österreichs – Digitales Geländemodell (DGM) Österreich;",
    "Canada terrain data contains information licensed under the Open Government Licence – Canada;",
    "Europe terrain data produced using Copernicus data and information funded by the "
    "European Union - EU-DEM layers;",
    "Global ETOPO1 terrain data U.S. National Oceanic and Atmospheric Administration;",
    "Mexico terrain data source: INEGI, Continental relief, 2016;",
    "New Zealand terrain data Copyright 2011 Crown copyright (c) Land Information New "
    "Zealand and the New Zealand Government (All rights reserved);",
    "Norway terrain data © Kartverket;",
    "United Kingdom terrain data © Environment Agency copyright and/or database right 2015. "
    "All rights reserved;",
    "United States 3DEP (formerly NED) and global GMTED2010 and SRTM terrain data "
    "courtesy of the U.S. Geological Survey.",
]


class BuildError(RuntimeError):
    pass


def log(message: str) -> None:
    """打印进度（纯 ASCII，避免 Windows 控制台代码页问题）。"""
    print(message, flush=True)


def utc_iso(timestamp: float | None = None) -> str:
    moment = (
        dt.datetime.fromtimestamp(timestamp, tz=dt.timezone.utc)
        if timestamp is not None
        else dt.datetime.now(tz=dt.timezone.utc)
    )
    return moment.replace(microsecond=0).isoformat().replace("+00:00", "Z")


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def download_file(
    url: str,
    dest: Path,
    *,
    label: str,
    retries: int = 4,
    timeout: float = 60.0,
    refresh: bool = False,
) -> Path:
    """带重试与原子落盘的下载；失败抛出 BuildError。"""
    if dest.exists() and not refresh:
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_name(dest.name + f".part.{os.getpid()}")
    last_error: Exception | None = None
    for attempt in range(1, retries + 1):
        try:
            request = urllib.request.Request(
                url,
                headers={
                    "User-Agent": USER_AGENT,
                    "Accept": "*/*",
                    "Accept-Encoding": "identity",
                },
            )
            with urllib.request.urlopen(request, timeout=timeout) as response:
                if response.status != 200:
                    raise BuildError(f"HTTP {response.status} for {url}")
                with open(tmp, "wb") as handle:
                    shutil.copyfileobj(response, handle, length=1 << 16)
            if tmp.stat().st_size == 0:
                raise BuildError(f"empty response for {url}")
            os.replace(tmp, dest)
            return dest
        except Exception as exc:  # noqa: BLE001 - 网络错误种类很多，统一重试
            last_error = exc
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            if attempt < retries:
                delay = min(8.0, 0.75 * (2 ** (attempt - 1)))
                log(
                    f"  [retry {attempt}/{retries - 1}] {label}: {exc}; "
                    f"waiting {delay:.1f}s"
                )
                time.sleep(delay)
    raise BuildError(f"download failed after {retries} attempts: {label}: {last_error}")


def write_gzip_atomic(raw: bytes, dest: Path) -> bytes:
    """确定性 gzip（mtime=0）并原子写入，返回压缩后的字节。"""
    dest.parent.mkdir(parents=True, exist_ok=True)
    compressed = gzip.compress(raw, compresslevel=9, mtime=0)
    tmp = dest.with_name(dest.name + f".tmp.{os.getpid()}")
    with open(tmp, "wb") as handle:
        handle.write(compressed)
    os.replace(tmp, dest)
    return compressed


# ---------------------------------------------------------------------------
# EGM96 15' 大地水准面
# ---------------------------------------------------------------------------


def probe_geoid(grid: np.ndarray, lat: float, lon: float, *, north_first: bool) -> float:
    """在内存中的 ASCII 格网上做双线性插值（经度 0..360）。"""
    rows, cols = grid.shape
    lat_min, lat_max = -90.0, 90.0
    row_f = (lat - lat_min) / 0.25 if not north_first else (lat_max - lat) / 0.25
    lon_w = lon % 360.0
    col_f = lon_w / 0.25
    r0 = int(math.floor(row_f))
    c0 = int(math.floor(col_f))
    r0 = min(max(r0, 0), rows - 2)
    r1 = r0 + 1
    c1 = c0 + 1
    if c1 >= cols:
        c1 = cols - 1
    c0 = min(c0, cols - 2) if c1 == cols - 1 else c0
    fr = row_f - r0
    fc = col_f - c0
    v00 = grid[r0, c0]
    v01 = grid[r0, c1]
    v10 = grid[r1, c0]
    v11 = grid[r1, c1]
    return float(
        v00 * (1 - fr) * (1 - fc)
        + v01 * (1 - fr) * fc
        + v10 * fr * (1 - fc)
        + v11 * fr * fc
    )


GEOID_PROBES = [
    # (名称, 纬度, 经度, EGM96 参考值 [m], 容差 [m])
    ("London", 51.5, -0.12, 46.5, 4.0),
    ("New York", 40.7, -74.0, -32.5, 4.0),
    ("Sydney", -33.87, 151.21, 22.4, 5.0),
    ("Guangzhou", 23.13, 113.26, -7.0, 5.0),
    ("Everest", 27.9881, 86.925, -28.9, 5.0),
]


def parse_geoid(path: Path) -> dict[str, Any]:
    """解析 WW15MGH.GRD ASCII 格网并校验方向。

    文件第一行是 6 个浮点数（纬度范围、经度范围、步长），其后为
    721 行 × 1441 列、按空白分隔的浮点数。实测行序自北（+90°）向南，
    列序自 0° 向东到 360°，首尾列重复（周期 1440 列）。脚本用已知点
    同时检验两种可能的行序，只接受与 EGM96 参考值相符的方向。
    """
    text = path.read_text(encoding="ascii")
    first_line, _, body = text.partition("\n")
    header = [float(token) for token in first_line.replace(",", " ").split()]
    if len(header) != 6:
        raise BuildError(f"unexpected geoid header in {path}: {first_line!r}")
    lat_a, lat_b, lon_a, lon_b, dlat, dlon = header
    lat_min, lat_max = min(lat_a, lat_b), max(lat_a, lat_b)
    lon_min, lon_max = min(lon_a, lon_b), max(lon_a, lon_b)
    if abs(dlat - 0.25) > 1e-9 or abs(dlon - 0.25) > 1e-9:
        raise BuildError(f"only 15 arc-minute geoid grids are supported, got {dlat}/{dlon}")
    if abs(lat_min + 90.0) > 1e-6 or abs(lat_max - 90.0) > 1e-6:
        raise BuildError(f"expected global latitude range, got {lat_min}..{lat_max}")
    if abs(lon_min) > 1e-6 or abs(lon_max - 360.0) > 1e-6:
        raise BuildError(f"expected longitude range 0..360, got {lon_min}..{lon_max}")
    rows = int(round((lat_max - lat_min) / dlat)) + 1
    cols = int(round((lon_max - lon_min) / dlon)) + 1
    values = np.fromstring(body, sep=" ", dtype=np.float64)
    if values.size != rows * cols:
        raise BuildError(
            f"geoid value count mismatch: {values.size} != {rows}*{cols} ({rows * cols})"
        )
    if not np.all(np.isfinite(values)):
        raise BuildError("geoid grid contains non-finite values")
    grid_file_order = values.reshape(rows, cols)

    candidates: list[tuple[bool, list[float]]] = []
    for north_first in (True, False):
        errors = []
        for _name, lat, lon, reference, _tol in GEOID_PROBES:
            got = probe_geoid(grid_file_order, lat, lon, north_first=north_first)
            errors.append(got - reference)
        candidates.append((north_first, errors))

    def ok(errors: list[float]) -> bool:
        return all(
            abs(error) <= probe[4] for error, probe in zip(errors, GEOID_PROBES)
        )

    chosen = next(
        ((north_first, errors) for north_first, errors in candidates if ok(errors)),
        None,
    )
    if chosen is None:
        details = "; ".join(
            f"north_first={nf}: {[round(e, 2) for e in errors]}"
            for nf, errors in candidates
        )
        raise BuildError(f"geoid grid does not match EGM96 reference probes ({details})")
    north_first_file, _ = chosen
    canonical = grid_file_order if north_first_file else grid_file_order[::-1, :]
    # 列首尾应相同（lon 0 == lon 360）
    edge_diff = float(np.max(np.abs(canonical[:, 0] - canonical[:, -1])))
    if edge_diff > 0.01:
        raise BuildError(f"geoid longitude seam mismatch: {edge_diff}")
    if canonical.min() < -200.0 or canonical.max() > 200.0:
        raise BuildError("geoid values outside plausible range")

    check = {
        name: round(probe_geoid(canonical, lat, lon, north_first=True), 3)
        for name, lat, lon, _ref, _tol in GEOID_PROBES
    }
    return {
        "grid": canonical,  # row 0 = +90°, col 0 = 0°，col 1440 = 360°（与 col 0 重复）
        "latRow0": 90.0,
        "latStep": -0.25,
        "lonCol0": 0.0,
        "lonStep": 0.25,
        "periodCols": cols - 1,
        "fileRowOrderDetected": "north-to-south" if north_first_file else "south-to-north",
        "probes": check,
    }


def build_geoid(args: argparse.Namespace, out_dir: Path) -> dict[str, Any]:
    cache = Path(args.cache_dir)
    source_path = cache / "WW15MGH.GRD"
    log(f"[geoid] source: {args.geoid_url}")
    download_file(
        args.geoid_url,
        source_path,
        label="WW15MGH.GRD",
        retries=args.retries,
        timeout=args.timeout,
        refresh=args.refresh,
    )
    try:
        parsed = parse_geoid(source_path)
    except Exception as exc:  # noqa: BLE001 - 损坏缓存自动重下一次
        log(f"[geoid] cached/invalid source rejected: {exc}")
        if args.refresh:
            raise
        download_file(
            args.geoid_url,
            source_path,
            label="WW15MGH.GRD (re-download)",
            retries=args.retries,
            timeout=args.timeout,
            refresh=True,
        )
        parsed = parse_geoid(source_path)

    grid = parsed["grid"]
    rows, cols = grid.shape
    scale = 0.01  # 0.01 m 量化精度
    quantized = np.rint(grid / scale).astype(np.int64)
    if quantized.min() < -32768 or quantized.max() > 32767:
        raise BuildError("geoid quantized values overflow int16")
    raw = quantized.astype("<i2").tobytes(order="C")
    compressed = write_gzip_atomic(raw, out_dir / "egm96-15.bin.gz")
    source_bytes = source_path.read_bytes()
    log(
        f"[geoid] wrote egm96-15.bin.gz: raw={len(raw)} gz={len(compressed)} "
        f"({len(compressed) / 1e6:.2f} MB) probes={parsed['probes']}"
    )
    return {
        "id": "egm96-15",
        "description": (
            "EGM96 geoid undulation N on a 15 arc-minute global grid; "
            "N = geoid height above the WGS 84 ellipsoid (MSL = h_ellipsoid - N)."
        ),
        "file": "egm96-15.bin.gz",
        "encoding": "gzip of little-endian int16, row-major, row 0 = +90 deg latitude",
        "dtype": "int16",
        "endianness": "little",
        "rows": rows,
        "cols": cols,
        "scale": scale,
        "units": "m",
        "latRow0": parsed["latRow0"],
        "latStep": parsed["latStep"],
        "lonCol0": parsed["lonCol0"],
        "lonStep": parsed["lonStep"],
        "periodCols": parsed["periodCols"],
        "rawBytes": len(raw),
        "gzipBytes": len(compressed),
        "sha256": sha256_hex(compressed),
        "rawSha256": sha256_hex(raw),
        "valueRangeM": [round(float(quantized.min()) * scale, 3), round(float(quantized.max()) * scale, 3)],
        "probeN": parsed["probes"],
        "source": {
            "name": "WW15MGH.GRD — EGM96 15-minute geoid height grid (ASCII)",
            "provider": "NASA Goddard Space Flight Center / National Geospatial-Intelligence Agency (NGA)",
            "url": args.geoid_url,
            "urlMirrorNotes": "WW15MGH.GRD mirrors exist in NGA/NASA EGM96 packages and GIS toolchains.",
            "retrievedAt": utc_iso(source_path.stat().st_mtime),
            "sourceBytes": len(source_bytes),
            "sourceSha256": sha256_hex(source_bytes),
            "license": (
                "U.S. Government work produced by NASA GSFC and NGA; not subject to U.S. "
                "copyright. Credit NASA GSFC / NGA and the EGM96 citation below."
            ),
            "citation": (
                "Lemoine, F.G. et al. (1998), The Development of the Joint NASA GSFC and "
                "the National Imagery and Mapping Agency (NIMA) Geopotential Model EGM96, "
                "NASA/TP-1998-206861."
            ),
        },
        "notes": [
            "N is interpolated bilinearly in latitude/longitude; longitude wraps every 360 deg.",
            "The ASCII source stores rows north-to-south and columns 0..360 deg with the "
            "last column duplicating the first; the original float values were kept for "
            "interpolation, then quantised to 1 cm for storage.",
            "Quantisation error <= 0.005 m; geoid model errors away from EGM96's supporting "
            "data are much larger and this file is not a survey-grade product.",
        ],
    }


# ---------------------------------------------------------------------------
# 基础 DEM：Mapzen / AWS Terrain Tiles (Terrarium)
# ---------------------------------------------------------------------------


def tile_cache_path(cache: Path, zoom: int, x: int, y: int) -> Path:
    return cache / "terrarium" / str(zoom) / str(x) / f"{y}.png"


def validate_png_readable(path: Path, label: str) -> None:
    try:
        with Image.open(path) as image:
            image.verify()
        with Image.open(path) as image:
            image.load()
            if image.size != (256, 256):
                raise BuildError(f"{label}: expected 256x256 tile, got {image.size}")
    except BuildError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise BuildError(f"{label}: unreadable PNG ({exc})") from exc


def build_dem(args: argparse.Namespace, out_dir: Path) -> dict[str, Any]:
    cache = Path(args.cache_dir)
    zoom = int(args.zoom)
    if zoom < 2 or zoom > 7:
        raise BuildError("base DEM zoom must be between 2 and 7 (low zoom global mosaic)")
    if args.grid_arcmin <= 0:
        raise BuildError("--grid-arcmin must be positive")
    n = 1 << zoom
    tile_url_template = args.tile_url
    if "{z}" not in tile_url_template or "{x}" not in tile_url_template or "{y}" not in tile_url_template:
        raise BuildError("--tile-url must contain {z}, {x} and {y} placeholders")
    log(f"[dem] zoom={zoom} tiles={n * n} grid={args.grid_arcmin}' url={tile_url_template}")

    tile_paths: list[tuple[int, int, int, Path]] = []
    for y in range(n):
        for x in range(n):
            tile_paths.append((zoom, x, y, tile_cache_path(cache, zoom, x, y)))

    def ensure_tile(item: tuple[int, int, int, Path]) -> tuple[str, str]:
        z, x, y, path = item
        label = f"terrarium/{z}/{x}/{y}.png"
        url = tile_url_template.format(z=z, x=x, y=y)
        need_download = args.refresh or not path.exists()
        if not need_download:
            try:
                validate_png_readable(path, label)
            except BuildError:
                need_download = True
        if need_download:
            try:
                download_file(
                    url,
                    path,
                    label=label,
                    retries=args.retries,
                    timeout=args.timeout,
                    refresh=True,
                )
                validate_png_readable(path, label)
            except BuildError as exc:
                return label, f"ERROR {exc}"
        return label, sha256_hex(path.read_bytes())

    digest = hashlib.sha256()
    digest_by_key: dict[tuple[int, int], str] = {}
    total = len(tile_paths)
    done = 0
    failures: list[str] = []
    started = time.time()
    lock = threading.Lock()
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = [pool.submit(ensure_tile, item) for item in tile_paths]
        for future in concurrent.futures.as_completed(futures):
            label, result = future.result()
            done += 1
            if result.startswith("ERROR "):
                failures.append(result)
            else:
                parts = label.split("/")
                x, y = int(parts[-2]), int(parts[-1].split(".")[0])
                digest_by_key[(x, y)] = result
            if done % 128 == 0 or done == total:
                log(f"  [dem] tiles {done}/{total} ({time.time() - started:.0f}s)")
    if failures:
        raise BuildError(
            f"{len(failures)} terrain tile(s) failed; refusing to write a partial DEM. "
            f"First error: {failures[0]}"
        )
    # 固定顺序聚合校验和：先按 y（北到南）再按 x（西到东）
    for y in range(n):
        for x in range(n):
            digest.update(f"{zoom}/{x}/{y}.png\n".encode("ascii"))
            digest.update(bytes.fromhex(digest_by_key[(x, y)]))
    tiles_aggregate_sha256 = digest.hexdigest()
    tile_mtimes = [path.stat().st_mtime for _, _, _, path in tile_paths]
    retrieved_at = utc_iso(max(tile_mtimes))

    log("[dem] stitching mosaic and decoding Terrarium elevations ...")
    side = n * 256
    mosaic = np.empty((side, side, 3), dtype=np.uint8)
    for y in range(n):
        for x in range(n):
            path = tile_cache_path(cache, zoom, x, y)
            with Image.open(path) as image:
                rgb = np.asarray(image.convert("RGB"), dtype=np.uint8)
            if rgb.shape != (256, 256, 3):
                raise BuildError(f"unexpected tile shape at {zoom}/{x}/{y}: {rgb.shape}")
            mosaic[y * 256 : (y + 1) * 256, x * 256 : (x + 1) * 256, :] = rgb
    # Terrarium: elevation = (R * 256 + G + B / 256) - 32768
    elevation = mosaic[:, :, 0].astype(np.float32) * np.float32(256.0)
    elevation += mosaic[:, :, 1].astype(np.float32)
    elevation += mosaic[:, :, 2].astype(np.float32) / np.float32(256.0)
    elevation -= np.float32(32768.0)
    del mosaic
    negative = int(np.count_nonzero(elevation < 0))
    log(
        f"[dem] source mosaic {side}x{side}; source elevation range "
        f"{float(elevation.min()):.2f}..{float(elevation.max()):.2f} m; "
        f"clamping {negative} negative pixels (ocean/bathymetry/below-sea-level land) to 0"
    )
    np.maximum(elevation, 0.0, out=elevation)

    step = float(args.grid_arcmin) / 60.0
    rows = int(round(180.0 / step))
    cols = int(round(360.0 / step))
    scale = 0.5  # 0.5 m 量化
    lon_centers = -180.0 + (np.arange(cols, dtype=np.float64) + 0.5) * step
    lat_centers = 90.0 - (np.arange(rows, dtype=np.float64) + 0.5) * step
    # 目标格点是 5' 像元中心；源瓦片像素中心在 Web Mercator 网格上。
    sx = (lon_centers + 180.0) / 360.0 * side - 0.5
    x0 = np.floor(sx).astype(np.int64)
    fx = (sx - x0).astype(np.float32)
    x0c = np.clip(x0, 0, side - 1)
    x1c = np.clip(x0 + 1, 0, side - 1)
    lat_rad = np.radians(lat_centers)
    y_frac = (1.0 - np.arcsinh(np.tan(lat_rad)) / math.pi) / 2.0
    sy = y_frac * side - 0.5
    y0 = np.floor(sy).astype(np.int64)
    fy_all = (sy - y0).astype(np.float32)
    y0c = np.clip(y0, 0, side - 1)
    y1c = np.clip(y0 + 1, 0, side - 1)

    sampled = np.empty((rows, cols), dtype=np.float32)
    chunk = 64
    for r0 in range(0, rows, chunk):
        r1 = min(rows, r0 + chunk)
        ya, yb = y0c[r0:r1], y1c[r0:r1]
        fy = fy_all[r0:r1, None]
        top = elevation[np.ix_(ya, x0c)] * (1.0 - fx[None, :]) + elevation[
            np.ix_(ya, x1c)
        ] * fx[None, :]
        bottom = elevation[np.ix_(yb, x0c)] * (1.0 - fx[None, :]) + elevation[
            np.ix_(yb, x1c)
        ] * fx[None, :]
        sampled[r0:r1, :] = top * (1.0 - fy) + bottom * fy
    del elevation
    np.maximum(sampled, 0.0, out=sampled)
    quantized = np.rint(sampled / scale).astype(np.int64)
    if quantized.min() < 0 or quantized.max() > 32767:
        raise BuildError("DEM quantized values overflow int16 (or negative)")
    quantized = quantized.astype("<i2")
    raw = quantized.tobytes(order="C")
    compressed = write_gzip_atomic(raw, out_dir / f"dem-{args.label}.bin.gz")
    elevation_m = quantized.astype(np.float32) * np.float32(scale)
    log(
        f"[dem] wrote dem-{args.label}.bin.gz: {rows}x{cols}, raw={len(raw)} "
        f"gz={len(compressed)} ({len(compressed) / 1e6:.2f} MB), "
        f"elevation {float(elevation_m.min()):.1f}..{float(elevation_m.max()):.1f} m"
    )

    # 对最终格网做独立探针（与 TS 端相同的格点中心 + 环绕双线性插值）
    def probe_grid(lat: float, lon: float) -> float:
        pos_x = ((lon - (-180.0 + 0.5 * step)) / step) % cols
        c0 = int(math.floor(pos_x)) % cols
        c1 = (c0 + 1) % cols
        fc = pos_x - math.floor(pos_x)
        row_f = (lat - (90.0 - 0.5 * step)) / (-step)
        row_f = min(max(row_f, 0.0), rows - 1.0)
        r0 = int(math.floor(row_f))
        r1 = min(r0 + 1, rows - 1)
        fr = row_f - r0
        v00 = float(elevation_m[r0, c0])
        v01 = float(elevation_m[r0, c1])
        v10 = float(elevation_m[r1, c0])
        v11 = float(elevation_m[r1, c1])
        return (
            v00 * (1 - fr) * (1 - fc)
            + v01 * (1 - fr) * fc
            + v10 * fr * (1 - fc)
            + v11 * fr * fc
        )

    probes = {
        "Everest": round(probe_grid(27.9881, 86.925), 1),
        "Guangzhou": round(probe_grid(23.1291, 113.2644), 1),
        "PacificOcean": round(probe_grid(0.0, -140.0), 1),
        "London": round(probe_grid(51.5074, -0.1278), 1),
        "DeadSea": round(probe_grid(31.5417, 35.4583), 1),
        "AntarcticInterior": round(probe_grid(-80.0, 0.0), 1),
    }
    log(f"[dem] probes: {probes}")
    checks = [
        # zoom 5 uses GMTED2010, which strongly smooths the highest peaks.
        (float(elevation_m.max()) > 6000.0, "global maximum should exceed 6000 m"),
        (5000.0 <= probes["Everest"] <= 9000.0, "Everest area should be high mountain terrain"),
        (0.0 <= probes["Guangzhou"] <= 300.0, "Guangzhou should be low terrain"),
        (probes["PacificOcean"] == 0.0, "open ocean should be clamped to 0 m"),
        (probes["London"] < 300.0, "London should be low terrain"),
        (probes["DeadSea"] == 0.0, "below-sea-level land is clamped to 0 m by design"),
    ]
    failed = [reason for passed, reason in checks if not passed]
    if failed:
        raise BuildError("DEM sanity probes failed: " + "; ".join(failed))

    return {
        "id": f"terrarium-z{zoom}-{args.label}",
        "description": (
            "Global base DEM resampled from Mapzen / AWS Terrain Tiles (Terrarium) "
            f"zoom {zoom} into a {args.grid_arcmin}-arc-minute equirectangular grid. "
            "Samples are cell-centred (latRow0/lonCol0 point at the centre of the first cell). "
            "Negative elevations (ocean bathymetry and below-sea-level land) are clamped to 0 m."
        ),
        "file": f"dem-{args.label}.bin.gz",
        "encoding": "gzip of little-endian int16, row-major, row 0 = northernmost row",
        "dtype": "int16",
        "endianness": "little",
        "rows": rows,
        "cols": cols,
        "scale": scale,
        "units": "m",
        "latRow0": 90.0 - 0.5 * step,
        "latStep": -step,
        "lonCol0": -180.0 + 0.5 * step,
        "lonStep": step,
        "periodCols": cols,
        "registration": "cell-center",
        "rawBytes": len(raw),
        "gzipBytes": len(compressed),
        "sha256": sha256_hex(compressed),
        "rawSha256": sha256_hex(raw),
        "valueRangeM": [0.0, round(float(elevation_m.max()), 3)],
        "negativeElevationsClampedToZero": True,
        "probeElevationM": probes,
        "source": {
            "name": "Mapzen / AWS Terrain Tiles — Terrarium PNG tiles",
            "provider": "Mapzen (Linux Foundation project) via Registry of Open Data on AWS (elevation-tiles-prod, us-east-1)",
            "urlTemplate": tile_url_template,
            "documentation": "https://github.com/tilezen/joerd/tree/master/docs",
            "awsRegistry": "https://registry.opendata.aws/terrain-tiles/",
            "zoom": zoom,
            "tileCount": n * n,
            "tileSizePx": 256,
            "terrariumFormula": "(R * 256 + G + B / 256) - 32768",
            "nativeSourcesAtZoom": (
                "GMTED2010 (land, 7.5 arc-seconds) and ETOPO1 (ocean, 1 arc-minute) per "
                "https://github.com/tilezen/joerd/blob/master/docs/data-sources.md"
            ),
            "retrievedAt": retrieved_at,
            "tilesAggregateSha256": tiles_aggregate_sha256,
            "license": (
                "Upstream requires attribution; underlying datasets have individual "
                "public-domain / open licences (see attribution text and "
                "https://github.com/tilezen/joerd/blob/master/docs/attribution.md). "
                "Retain the attribution below in any public distribution."
            ),
            "attribution": ATTRIBUTION_LINES,
        },
        "processing": [
            f"Downloaded all {n * n} Terrarium PNG tiles at zoom {zoom} (cacheable; retried on failure).",
            "Stitched tiles into a Web-Mercator mosaic and decoded (R*256 + G + B/256) - 32768.",
            "Clamped negative source elevations to 0 m before resampling (ocean and below-sea-level land).",
            f"Bilinearly resampled to cell-centred {args.grid_arcmin}' equirectangular grid "
            f"({rows}x{cols}); quantised to 0.5 m int16.",
        ],
        "notes": [
            "Base DEM is a coarse ~5 arc-minute (~9.3 km at the equator) overview, not a terrain-clearance dataset.",
            f"At zoom {zoom} the Terrarium land source is GMTED2010; its smoothing plus the 5' averaging means the "
            f"grid maximum is only ~{float(elevation_m.max()) / 1000.0:.1f} km and the Everest area reads "
            f"~{probes['Everest'] / 1000.0:.1f} km instead of 8.85 km. Peaks and ridges "
            "are systematically underestimated by the base DEM; AGL from the base DEM is therefore optimistic in "
            "mountainous terrain. Download the fine terrain pack (e.g. zoom 11) for a much closer local estimate.",
            "Ocean and other water surfaces are 0 m, and land below sea level (e.g. Dead Sea, Death Valley) "
            "is also flattened to 0 m; AGL there is overestimated by the true depression depth.",
            "Vertical resolution of the stored grid is 0.5 m, but real accuracy is limited by the source "
            "elevation model (hundreds of metres horizontally, tens of metres vertically or worse in mountains).",
            "Runtime never fetches these tiles; only the optional fine terrain pack does, after explicit user action.",
        ],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out-dir", default=str(DEFAULT_OUT_DIR))
    parser.add_argument("--cache-dir", default=str(DEFAULT_CACHE_DIR))
    parser.add_argument("--geoid-url", default=GEOID_URL)
    parser.add_argument("--tile-url", default=TILE_URL_TEMPLATE)
    parser.add_argument("--zoom", type=int, default=5, help="Terrarium zoom for the base DEM (default 5; 4 also supported)")
    parser.add_argument("--grid-arcmin", type=float, default=5.0, help="target base DEM resolution in arc-minutes (default 5)")
    parser.add_argument("--label", default="5min", help="suffix used in the DEM file name: dem-<label>.bin.gz")
    parser.add_argument("--workers", type=int, default=16)
    parser.add_argument("--retries", type=int, default=4)
    parser.add_argument("--timeout", type=float, default=60.0)
    parser.add_argument("--refresh", action="store_true", help="ignore cached downloads and re-fetch everything")
    parser.add_argument("--geoid-only", action="store_true", help="build only the geoid grid (debugging)")
    args = parser.parse_args(argv)
    args.label = str(args.label).replace("/", "_").replace("\\", "_")

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    cache = Path(args.cache_dir)
    cache.mkdir(parents=True, exist_ok=True)

    log(f"[build] output: {out_dir}")
    log(f"[build] cache:  {cache}")
    geoid_meta = build_geoid(args, out_dir)
    if args.geoid_only:
        return 0
    dem_meta = build_dem(args, out_dir)

    generated_at = utc_iso()
    source_date_epoch = os.environ.get("SOURCE_DATE_EPOCH")
    if source_date_epoch:
        try:
            generated_at = utc_iso(float(source_date_epoch))
        except ValueError:
            pass
    manifest = {
        "schema": SCHEMA,
        "version": VERSION,
        "generatedAt": generated_at,
        "units": "m",
        "geoid": geoid_meta,
        "dem": dem_meta,
        "attributionSummary": (
            "Geoid: EGM96 (NASA GSFC / NGA, U.S. Government work). "
            "Terrain: Mapzen / AWS Terrain Tiles (Terrarium) — Mapzen, a Linux Foundation "
            "project; underlying sources credited in dem.source.attribution. "
            "Retain this attribution in any public release."
        ),
        "files": [
            {"file": geoid_meta["file"], "gzipBytes": geoid_meta["gzipBytes"], "sha256": geoid_meta["sha256"]},
            {"file": dem_meta["file"], "gzipBytes": dem_meta["gzipBytes"], "sha256": dem_meta["sha256"]},
        ],
        "build": {
            "script": "scripts/build_geodata.py",
            "python": sys.version.split()[0],
            "numpy": np.__version__,
            "pillow": Image.__version__,
            "command": " ".join(sys.argv),
        },
        "disclaimer": (
            "Not for navigation or flight. Offline GPS altimetry and AGL are estimates; "
            "AGL is only the terrain elevation directly below the reported position."
        ),
    }
    manifest_path = out_dir / "geodata-manifest.json"
    tmp = manifest_path.with_name(manifest_path.name + f".tmp.{os.getpid()}")
    with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(manifest, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    os.replace(tmp, manifest_path)
    total_gz = geoid_meta["gzipBytes"] + dem_meta["gzipBytes"]
    manifest_bytes = manifest_path.stat().st_size
    log(
        f"[done] files: {geoid_meta['file']} ({geoid_meta['gzipBytes'] / 1e6:.2f} MB), "
        f"{dem_meta['file']} ({dem_meta['gzipBytes'] / 1e6:.2f} MB), "
        f"geodata-manifest.json ({manifest_bytes / 1e3:.1f} kB); total data {total_gz / 1e6:.2f} MB"
    )
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except BuildError as exc:
        log(f"[error] {exc}")
        sys.exit(2)
