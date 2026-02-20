#!/usr/bin/env python3
"""下载离线卫星底图瓦片包（EOxCloudless 2025 / Sentinel-2 cloudless）。

覆盖范围（Web Mercator / XYZ；本地路径 {z}/{x}/{y}.jpg，下载 URL 为 EOX 的 {z}/{y}/{x}.jpg）：
  A. global    : z0-4 全部瓦片（341 张）
  B. china     : 经度 73..135、纬度 18..54，z5-8（2078 张）
  C. guangzhou : 经度 112.8..114.3、纬度 22.1..23.8，z9-12（561 张）
合计 2980 张（实际以程序按 Web Mercator 取整的结果为准）。

产物：
  public/map-tiles/eox2025/{z}/{x}/{y}.jpg   原始 JPEG 字节，不重新编码
  public/map-tiles/eox2025/manifest.json     地图组件读取的清单

要求：Python 3.9+，仅使用标准库（可选 Pillow 仅用于末尾的图像内容抽样检查）。

用法：
  python scripts/fetch_satellite_tiles.py
  python scripts/fetch_satellite_tiles.py --dry-run
  python scripts/fetch_satellite_tiles.py --verify
  python scripts/fetch_satellite_tiles.py --force --delay-ms 120

行为：
  * 单连接串行下载（无并发）；每次请求都带 User-Agent，并在前后请求之间至少等待
    --delay-ms（默认 120 ms，且请求本身耗时另计）。
  * 已有合法 JPEG（FFD8 开头、FFD9 结尾、长度 > 0）默认跳过，因此可以随时中断后重跑续传；
    --force 强制全部重下。
  * 429 / 503 等遵守 Retry-After；429、403、408、5xx、超时、连接中断、无效响应体做指数退避重试；
    重试耗尽或服务要求过长等待时停止本轮（不绕过限流），写清单后以非零状态退出，稍后重跑续传。
  * 每张瓦片先写临时文件再原子替换；失败不会留下半截 JPEG。
  * 少数无影像瓦片（例如南大洋的 3/1/7）EOX 会返回 HTTP 200 + 一张很小的 256x256 纯色 PNG
    占位图而不是 JPEG。脚本按原始字节把它存到同一 .jpg 路径，并在 manifest 的
    placeholderTiles / placeholderCount 字段列出；它们计入“存在/完整”数量但不含卫星影像，
    地图渲染端应跳过 placeholderTiles 并回退到矢量底图。
  * 结束时（含失败/中断）重写 manifest.json，并用多个探针点核对完整性。
  * 瓦片只下载到本地 public/map-tiles/（该目录已加入 .gitignore，不随 Git 分发）。
"""

from __future__ import annotations

import argparse
import datetime as dt
import email.utils
import http.client
import json
import math
import os
import ssl
import sys
import time
import urllib.parse
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable


ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT_DIR = ROOT / "public" / "map-tiles" / "eox2025"
DEFAULT_BASE_URL = "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2025_3857/default/g"
USER_AGENT = "a320-gps-pfd/0.1 (offline satellite basemap tile fetcher; EOxCloudless 2025 CC BY-NC-SA 4.0)"

MANIFEST_SCHEMA = "a320-gps-pfd-satellite-tiles/1"
MANIFEST_ID = "eox2025"
SOURCE_NAME = "EOxCloudless 2025 (Sentinel-2 cloudless)"
SOURCE_URL = "https://cloudless.eox.at/"
ATTRIBUTION = (
    "EOxCloudless https://cloudless.eox.at by EOX IT Services GmbH "
    "(Contains modified Copernicus Sentinel data 2025)"
)
LICENSE = "CC BY-NC-SA 4.0"
LICENSE_URL = "https://creativecommons.org/licenses/by-nc-sa/4.0/"

MERCATOR_MAX_LAT = 85.05112878

# 清单 layers 字段的固定约定；任务范围与之一一对应。
LAYERS: list[dict[str, Any]] = [
    {
        "id": "global",
        "minZoom": 0,
        "maxZoom": 4,
        "bbox": [-180, -85.05112878, 180, 85.05112878],
    },
    {"id": "china", "minZoom": 5, "maxZoom": 8, "bbox": [73, 18, 135, 54]},
    {"id": "guangzhou", "minZoom": 9, "maxZoom": 12, "bbox": [112.8, 22.1, 114.3, 23.8]},
]
REFERENCE_LAYER_COUNTS = {"global": 341, "china": 2078, "guangzhou": 561}

RETRYABLE_STATUS = {408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524}
RATE_LIMIT_STATUS = {403, 429}
NOT_FOUND_STATUS = {404, 410}

# 末尾抽样检查：确保不是错误页/纯色图（仅当安装了 Pillow 时执行）。
SAMPLE_POINTS = [
    ("Guangzhou urban area", 113.2644, 23.1291, 12),
    ("Beijing area", 116.4074, 39.9042, 8),
    ("Central Europe", 10.0, 50.0, 4),
]


# ---------------------------------------------------------------------------
# 瓦片计划
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Tile:
    layer: str
    z: int
    x: int
    y: int

    @property
    def key(self) -> tuple[int, int, int]:
        return (self.z, self.x, self.y)

    def rel_path(self) -> str:
        return f"{self.z}/{self.x}/{self.y}.jpg"


def lonlat_to_tile(lon: float, lat: float, z: int) -> tuple[int, int]:
    """Web Mercator XYZ 瓦片坐标（x 向东、y 向南）。"""
    n = 2**z
    x = int(math.floor((lon + 180.0) / 360.0 * n))
    x = min(max(x, 0), n - 1)
    lat_c = min(max(lat, -MERCATOR_MAX_LAT), MERCATOR_MAX_LAT)
    phi = math.radians(lat_c)
    yf = (1.0 - math.asinh(math.tan(phi)) / math.pi) / 2.0
    y = int(math.floor(yf * n))
    y = min(max(y, 0), n - 1)
    return x, y


def y_from_lat(lat: float, z: int) -> int:
    return lonlat_to_tile(0.0, lat, z)[1]


def tiles_for_layer(layer: dict[str, Any]) -> list[Tile]:
    """列出某层的瓦片：global 为全量；其余层对 bbox 四边取整（含端点）。"""
    layer_id = str(layer["id"])
    min_zoom = int(layer["minZoom"])
    max_zoom = int(layer["maxZoom"])
    west, south, east, north = [float(v) for v in layer["bbox"]]
    tiles: list[Tile] = []
    for z in range(min_zoom, max_zoom + 1):
        n = 2**z
        if layer_id == "global":
            x_min, x_max, y_min, y_max = 0, n - 1, 0, n - 1
        else:
            if not (-180.0 <= west < east <= 180.0):
                raise ValueError(f"invalid longitude bbox for layer {layer_id}: {west}..{east}")
            if not (-90.0 <= south < north <= 90.0):
                raise ValueError(f"invalid latitude bbox for layer {layer_id}: {south}..{north}")
            x_min = min(max(int(math.floor((west + 180.0) / 360.0 * n)), 0), n - 1)
            x_max = min(max(int(math.floor((east + 180.0) / 360.0 * n)), 0), n - 1)
            y_min = y_from_lat(north, z)
            y_max = y_from_lat(south, z)
            if east >= 180.0:
                x_max = n - 1
            if west <= -180.0:
                x_min = 0
        if x_min > x_max or y_min > y_max:
            raise ValueError(f"empty tile range for layer {layer_id} z{z}")
        for y in range(y_min, y_max + 1):
            for x in range(x_min, x_max + 1):
                tiles.append(Tile(layer_id, z, x, y))
    return tiles


def build_plan() -> list[Tile]:
    plan: list[Tile] = []
    seen: set[tuple[int, int, int]] = set()
    for layer in LAYERS:
        for tile in tiles_for_layer(layer):
            if tile.key in seen:
                raise ValueError(f"duplicate tile in plan: {tile}")
            seen.add(tile.key)
            plan.append(tile)
    return plan


def count_by(items: Iterable[Tile], attr: str) -> dict[str, int]:
    counts: dict[str, int] = {}
    for tile in items:
        key = str(getattr(tile, attr))
        counts[key] = counts.get(key, 0) + 1
    return counts


def layer_zoom_counts(plan: list[Tile]) -> dict[str, dict[str, int]]:
    result: dict[str, dict[str, int]] = {}
    for layer in LAYERS:
        layer_id = str(layer["id"])
        subset = [t for t in plan if t.layer == layer_id]
        result[layer_id] = {str(z): count_by(subset, "z")[str(z)] for z in sorted({t.z for t in subset})}
    return result


# ---------------------------------------------------------------------------
# JPEG 校验与原子写
# ---------------------------------------------------------------------------


def is_valid_jpeg_bytes(data: bytes) -> bool:
    """JPEG SOI (FFD8) 开头、EOI (FFD9) 结尾且长度大于 0。"""
    return len(data) >= 4 and data[:2] == b"\xff\xd8" and data[-2:] == b"\xff\xd9"


def is_valid_jpeg_file(path: Path) -> bool:
    try:
        size = path.stat().st_size
        if size < 4:
            return False
        with open(path, "rb") as handle:
            head = handle.read(2)
            handle.seek(-2, os.SEEK_END)
            tail = handle.read(2)
        return head == b"\xff\xd8" and tail == b"\xff\xd9"
    except OSError:
        return False


PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


def is_eox_placeholder_png(data: bytes) -> bool:
    """EOX 对没有影像的瓦片返回 HTTP 200 和一张很小的 256x256 纯色 PNG 占位图。

    这里严格识别这种占位响应：PNG 签名、IHDR 为 256x256、以 IEND 结束且不超过
    4096 字节。真实影像瓦片是 JPEG，因此不会误判为占位图。
    """
    if len(data) < 33 or len(data) > 4096:
        return False
    if not data.startswith(PNG_SIGNATURE):
        return False
    if data[8:16] != b"\x00\x00\x00\x0dIHDR":
        return False
    width = int.from_bytes(data[16:20], "big")
    height = int.from_bytes(data[20:24], "big")
    if width != 256 or height != 256:
        return False
    if data[-12:-4] != b"\x00\x00\x00\x00IEND":
        return False
    return True


def is_present_tile_file(path: Path) -> bool:
    """本地已有可接受的瓦片：完整 JPEG，或 EOX 无影像 PNG 占位图的原始字节。"""
    if is_valid_jpeg_file(path):
        return True
    try:
        size = path.stat().st_size
        if 33 <= size <= 4096:
            return is_eox_placeholder_png(path.read_bytes())
    except OSError:
        return False
    return False


def write_bytes_atomic(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".part.{os.getpid()}")
    try:
        with open(tmp, "wb") as handle:
            handle.write(data)
            handle.flush()
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def write_json_atomic(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    tmp = path.with_name(path.name + f".tmp.{os.getpid()}")
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(text)
            handle.flush()
        os.replace(tmp, path)
    except BaseException:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def scan_existing(plan: list[Tile], out_dir: Path) -> tuple[dict[tuple[int, int, int], int], list[Tile]]:
    """返回 (已存在可接受瓦片 -> 字节数, 缺失/无效瓦片列表)。不访问网络。"""
    present: dict[tuple[int, int, int], int] = {}
    missing: list[Tile] = []
    for tile in plan:
        path = out_dir / tile.rel_path()
        if is_present_tile_file(path):
            try:
                present[tile.key] = path.stat().st_size
            except OSError:
                missing.append(tile)
        else:
            missing.append(tile)
    return present, missing


def scan_placeholder_paths(
    plan: list[Tile], out_dir: Path, present: dict[tuple[int, int, int], int]
) -> list[str]:
    """列出已存在的 EOX 无影像 PNG 占位图（相对路径，排序）。"""
    result: list[str] = []
    for tile in plan:
        if tile.key not in present:
            continue
        path = out_dir / tile.rel_path()
        try:
            if path.stat().st_size <= 4096 and is_eox_placeholder_png(path.read_bytes()):
                result.append(tile.rel_path())
        except OSError:
            pass
    return sorted(result)


# ---------------------------------------------------------------------------
# HTTP 客户端：单连接 keep-alive、串行
# ---------------------------------------------------------------------------


class FetchError(Exception):
    """网络层错误（超时、连接中断、TLS、HTTP 协议错误）。"""


class TileClient:
    def __init__(self, timeout: float = 30.0, user_agent: str = USER_AGENT) -> None:
        self.timeout = timeout
        self.user_agent = user_agent
        self.ssl_context = ssl.create_default_context()
        self.conn: http.client.HTTPSConnection | None = None
        self.conn_key: tuple[str, str, int] | None = None
        self.last_request_end: float | None = None
        self.requests_made = 0

    def close(self) -> None:
        if self.conn is not None:
            try:
                self.conn.close()
            except Exception:
                pass
        self.conn = None
        self.conn_key = None

    def _ensure_connection(self, scheme: str, host: str, port: int) -> http.client.HTTPSConnection:
        key = (scheme, host, port)
        if scheme != "https":
            raise FetchError(f"only https URLs are supported, got {scheme}://{host}")
        if self.conn is not None and self.conn_key != key:
            self.close()
        if self.conn is None:
            self.conn = http.client.HTTPSConnection(
                host, port or 443, timeout=self.timeout, context=self.ssl_context
            )
            self.conn_key = key
        return self.conn

    def get(self, url: str) -> tuple[int, dict[str, str], bytes]:
        """GET 一个 URL（最多跟随 4 次重定向），返回 (status, headers, body)。

        连接保持 keep-alive，仅串行复用；任何网络/协议错误抛 FetchError。
        调用方负责在重试前关闭/重建连接（这里也会在异常时自动 close）。
        """
        current = url
        for _redirect in range(5):
            parts = urllib.parse.urlsplit(current)
            if not parts.hostname:
                raise FetchError(f"invalid URL: {current}")
            conn = self._ensure_connection(parts.scheme, parts.hostname, parts.port or 443)
            path = parts.path or "/"
            if parts.query:
                path += "?" + parts.query
            headers = {
                "User-Agent": self.user_agent,
                "Accept": "image/jpeg,image/*;q=0.8,*/*;q=0.5",
                "Accept-Encoding": "identity",
                "Connection": "keep-alive",
            }
            try:
                conn.request("GET", path, headers=headers)
                self.requests_made += 1
                response = conn.getresponse()
                status = response.status
                response_headers = {k.lower(): v for k, v in response.getheaders()}
                body = response.read()
                will_close = bool(response.will_close)
            except (http.client.HTTPException, OSError, TimeoutError, ssl.SSLError) as exc:
                self.close()
                raise FetchError(f"{type(exc).__name__}: {exc}") from exc
            if will_close or response_headers.get("connection", "").lower() == "close":
                self.close()
            location = response_headers.get("location")
            if status in (301, 302, 303, 307, 308) and location:
                current = urllib.parse.urljoin(current, location)
                continue
            return status, response_headers, body
        raise FetchError(f"too many redirects: {url}")


def parse_retry_after(value: str | None) -> float | None:
    """解析 Retry-After（秒数或 HTTP-date）为秒；无法解析返回 None。"""
    if not value:
        return None
    value = value.strip()
    try:
        return max(0.0, float(value))
    except ValueError:
        pass
    try:
        parsed = email.utils.parsedate_to_datetime(value)
        if parsed is None:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return max(0.0, (parsed - dt.datetime.now(dt.timezone.utc)).total_seconds())
    except (TypeError, ValueError, OverflowError):
        return None


def utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def format_bytes(num: float) -> str:
    if num >= 1024 * 1024:
        return f"{num / (1024 * 1024):.2f} MiB"
    if num >= 1024:
        return f"{num / 1024:.1f} KiB"
    return f"{num:.0f} B"


def format_duration(seconds: float) -> str:
    seconds = max(0, int(round(seconds)))
    hours, rem = divmod(seconds, 3600)
    minutes, secs = divmod(rem, 60)
    if hours:
        return f"{hours}h{minutes:02d}m{secs:02d}s"
    if minutes:
        return f"{minutes}m{secs:02d}s"
    return f"{secs}s"


class TileFailure(Exception):
    """单张瓦片的非重试失败（如 404）；继续下载其它瓦片。"""

    def __init__(self, kind: str, message: str) -> None:
        super().__init__(message)
        self.kind = kind
        self.message = message


class StopRun(Exception):
    """需要礼貌停止本轮（限流/持续 5xx/网络中断）；重跑可续传。"""


@dataclass
class RunStats:
    planned: int = 0
    skipped: int = 0
    downloaded: int = 0
    failed: int = 0
    bytes_downloaded: int = 0
    retries: int = 0
    failures: list[tuple[str, str]] = field(default_factory=list)
    placeholders: dict[str, int] = field(default_factory=dict)
    stop_reason: str | None = None
    interrupted: bool = False


def download_one(
    client: TileClient,
    tile: Tile,
    base_url: str,
    args: argparse.Namespace,
    stats: RunStats,
    sleep=time.sleep,
) -> tuple[bytes, str]:
    """下载单张瓦片，含限速、Retry-After、指数退避与响应体校验。

    返回 (原始字节, "jpeg" | "placeholder")。placeholder 是 EOX 对无影像区域的
    256x256 PNG 占位图（HTTP 200，不是错误页），按原始字节保存。
    """
    url = f"{base_url.rstrip('/')}/{tile.z}/{tile.y}/{tile.x}.jpg"
    label = f"{tile.z}/{tile.x}/{tile.y}"
    delay_s = args.delay_ms / 1000.0
    attempt = 0
    while True:
        attempt += 1
        # 与上一次 HTTP 请求结束至少间隔 --delay-ms（串行、温和限速）。
        if client.last_request_end is not None and delay_s > 0:
            remaining = delay_s - (time.monotonic() - client.last_request_end)
            if remaining > 0:
                sleep(remaining)
        try:
            status, headers, body = client.get(url)
        except FetchError as exc:
            client.last_request_end = time.monotonic()
            if attempt > args.max_retries:
                raise StopRun(
                    f"network error persisted for tile {label} after {attempt} attempts ({exc}); "
                    "stopping this run to avoid hammering the server. Re-run later to resume."
                ) from exc
            wait = min(args.backoff_max_ms, args.backoff_base_ms * (2 ** (attempt - 1))) / 1000.0
            stats.retries += 1
            print(
                f"  [retry {attempt}/{args.max_retries}] {label}: {exc}; waiting {wait:.1f}s",
                flush=True,
            )
            sleep(wait)
            continue
        client.last_request_end = time.monotonic()

        if status == 200:
            if is_valid_jpeg_bytes(body):
                return body, "jpeg"
            if is_eox_placeholder_png(body):
                return body, "placeholder"
            error = (
                "HTTP 200 but body is neither a complete JPEG (SOI/EOI markers) "
                "nor the 256x256 EOX no-imagery PNG placeholder"
            )
            if attempt > args.max_retries:
                raise StopRun(
                    f"{error} for tile {label} after {attempt} attempts; stopping this run. "
                    "Re-run later to resume."
                )
            wait = min(args.backoff_max_ms, args.backoff_base_ms * (2 ** (attempt - 1))) / 1000.0
            stats.retries += 1
            print(f"  [retry {attempt}/{args.max_retries}] {label}: {error}; waiting {wait:.1f}s", flush=True)
            sleep(wait)
            continue

        retry_after = parse_retry_after(headers.get("retry-after"))
        retry_after_note = (
            f" Retry-After={retry_after:.0f}s" if retry_after is not None else ""
        )

        if status in RETRYABLE_STATUS:
            if status in RATE_LIMIT_STATUS:
                if retry_after is not None and retry_after > args.max_retry_after_s:
                    raise StopRun(
                        f"HTTP {status} for tile {label}: server asked to wait {retry_after:.0f}s "
                        f"(more than --max-retry-after-s {args.max_retry_after_s:.0f}); stopping politely. "
                        "Re-run later to resume."
                    )
                if attempt > args.max_retries:
                    raise StopRun(
                        f"HTTP {status} for tile {label} persisted after {attempt} attempts"
                        f"{retry_after_note}; pausing run to respect EOX rate limiting. "
                        "Re-run later to resume."
                    )
            elif attempt > args.max_retries:
                raise StopRun(
                    f"HTTP {status} for tile {label} persisted after {attempt} attempts; "
                    "stopping this run. Re-run later to resume."
                )
            wait = min(args.backoff_max_ms, args.backoff_base_ms * (2 ** (attempt - 1))) / 1000.0
            if retry_after is not None and status in RATE_LIMIT_STATUS:
                wait = max(wait, retry_after)
            stats.retries += 1
            print(
                f"  [retry {attempt}/{args.max_retries}] {label}: HTTP {status}{retry_after_note}; "
                f"waiting {wait:.1f}s",
                flush=True,
            )
            sleep(wait)
            continue

        if status in NOT_FOUND_STATUS:
            raise TileFailure("not-found", f"HTTP {status} (tile not available at source)")
        if status == 401:
            raise StopRun(
                f"HTTP 401 for tile {label}: access refused; stopping (not bypassing restrictions)."
            )
        raise TileFailure("http", f"HTTP {status}")


# ---------------------------------------------------------------------------
# 抽样与清单
# ---------------------------------------------------------------------------


def sample_check(
    plan_keys: set[tuple[int, int, int]],
    out_dir: Path,
    min_stddev: float,
    limit: int,
    placeholder_paths: set[str] | None = None,
) -> bool:
    """用 Pillow 打开抽样瓦片，确认 256x256 且不是纯色/错误页。不可用则跳过（返回 True）。

    EOX 无影像的 PNG 占位图是纯色的，不能当作真实影像样本来要求其方差；它们按
    placeholder_paths 跳过（仍由 --verify 的完整性/类型检查覆盖）。
    """
    if limit <= 0:
        return True
    try:
        from PIL import Image, ImageStat  # type: ignore
    except Exception as exc:  # noqa: BLE001
        print(f"[sample] Pillow not available ({exc}); skipping optional image-content sampling.", flush=True)
        return True
    checked = 0
    ok = True
    for name, lon, lat, z in SAMPLE_POINTS:
        if checked >= limit:
            break
        x, y = lonlat_to_tile(lon, lat, z)
        if (z, x, y) not in plan_keys:
            print(f"[sample] {name} z{z}/{x}/{y} is not inside the planned coverage; skipping.", flush=True)
            continue
        rel = f"{z}/{x}/{y}.jpg"
        if placeholder_paths and rel in placeholder_paths:
            print(f"[sample] {name} {rel} is an EOX no-imagery PNG placeholder (not real imagery); skipping sample.", flush=True)
            continue
        path = out_dir / rel
        if not path.exists():
            print(f"[sample] {name} {z}/{x}/{y}.jpg missing; not sampled.", flush=True)
            ok = False
            continue
        checked += 1
        try:
            with Image.open(path) as image:
                image.load()
                fmt = image.format
                size = image.size
                mode = image.mode
                rgb = image.convert("RGB")
                stat = ImageStat.Stat(rgb)
                stddev = sum(stat.stddev) / 3.0
                mean = [round(v, 1) for v in stat.mean]
            passed = fmt == "JPEG" and size == (256, 256) and stddev >= min_stddev
            print(
                f"[sample] {name} {z}/{x}/{y}.jpg: format={fmt} size={size[0]}x{size[1]} mode={mode} "
                f"meanRGB={mean} avgStdDev={stddev:.1f} -> {'OK' if passed else 'FAIL'} "
                f"(file {path.stat().st_size} bytes)",
                flush=True,
            )
            if not passed:
                ok = False
        except Exception as exc:  # noqa: BLE001
            print(f"[sample] {name} {z}/{x}/{y}.jpg: PIL failed to decode: {exc} -> FAIL", flush=True)
            ok = False
    if checked == 0:
        print("[sample] no sample tiles available yet (coverage incomplete); sampling deferred.", flush=True)
    return ok


def build_manifest(
    plan: list[Tile],
    present: dict[tuple[int, int, int], int],
    placeholder_paths: list[str] | None = None,
) -> dict[str, Any]:
    placeholder_paths = sorted(placeholder_paths or [])
    placeholder_set = set(placeholder_paths)
    valid_tiles = [t for t in plan if t.key in present]
    total_bytes = sum(present[t.key] for t in valid_tiles)
    jpeg_tiles = sum(1 for t in valid_tiles if t.rel_path() not in placeholder_set)
    layers_copy = [
        {
            "id": layer["id"],
            "minZoom": layer["minZoom"],
            "maxZoom": layer["maxZoom"],
            "bbox": list(layer["bbox"]),
        }
        for layer in LAYERS
    ]
    return {
        "schema": MANIFEST_SCHEMA,
        "id": MANIFEST_ID,
        "createdAt": utc_now_iso(),
        "source": SOURCE_NAME,
        "sourceUrl": SOURCE_URL,
        "attribution": ATTRIBUTION,
        "license": LICENSE,
        "licenseUrl": LICENSE_URL,
        "tileUrlTemplate": "{z}/{x}/{y}.jpg",
        "tileScheme": "xyz",
        "tileSize": 256,
        "format": "jpg",
        "layers": layers_copy,
        "totalTiles": len(plan),
        "totalBytes": total_bytes,
        "completedTiles": len(valid_tiles),
        "missingTiles": len(plan) - len(valid_tiles),
        "complete": len(valid_tiles) == len(plan),
        "jpegTiles": jpeg_tiles,
        "placeholderTiles": placeholder_paths,
        "placeholderCount": len(placeholder_paths),
        "tileCountsByLayer": {
            layer["id"]: sum(1 for t in valid_tiles if t.layer == layer["id"]) for layer in LAYERS
        },
        "tileCountsByZoom": {
            str(z): count_by(valid_tiles, "z").get(str(z), 0) for z in sorted({t.z for t in plan})
        },
        "notes": [
            "Generated locally by scripts/fetch_satellite_tiles.py; not committed to Git (public/map-tiles/ is ignored).",
            "Coverage: global z0-4 all tiles; china z5-8 for bbox [73,18,135,54]; guangzhou z9-12 for bbox [112.8,22.1,114.3,23.8]. "
            "bbox is [west,south,east,north]; tile ranges are inclusive integer Web-Mercator XYZ ranges.",
            "tileUrlTemplate is relative to this manifest. totalTiles is the planned tile count for the coverage above; "
            "totalBytes is the sum of tile files actually present when this manifest was written. "
            "complete=false means tiles are missing (re-run the fetch script to resume).",
            "A few tiles with no imagery in EOxCloudless 2025 are served by EOX as a small solid-colour 256x256 PNG "
            "placeholder with HTTP 200 instead of a JPEG. Those responses are stored byte-for-byte at their .jpg path "
            "and listed in placeholderTiles (placeholderCount). They count as present/completed tiles but contain no "
            "satellite imagery: renderers should skip them and show the vector/fallback basemap there.",
            "EOxCloudless 2025 is CC BY-NC-SA 4.0; attribution must be visible whenever the imagery is shown. "
            "The public tile endpoint has no SLA: tiles were fetched serially with a delay. "
            "Do not redistribute the raw tiles as a standalone dataset. See public/licenses/EOxCloudless-2025.txt.",
        ],
    }


def print_plan(plan: list[Tile]) -> None:
    by_layer = layer_zoom_counts(plan)
    print(f"[plan] total tiles: {len(plan)}", flush=True)
    for layer in LAYERS:
        layer_id = str(layer["id"])
        total = sum(by_layer[layer_id].values())
        per_zoom = " ".join(f"z{z}:{c}" for z, c in by_layer[layer_id].items())
        ref = REFERENCE_LAYER_COUNTS.get(layer_id)
        ref_note = ""
        if ref is not None and ref != total:
            ref_note = f"  [NOTE: task reference count was {ref}; using computed range]"
        print(
            f"  {layer_id}: z{layer['minZoom']}-{layer['maxZoom']} bbox={layer['bbox']} -> {total} tiles ({per_zoom}){ref_note}",
            flush=True,
        )


def describe_presence(plan: list[Tile], present: dict[tuple[int, int, int], int], out_dir: Path) -> None:
    missing = len(plan) - len(present)
    total_bytes = sum(present.values())
    placeholders = len(scan_placeholder_paths(plan, out_dir, present))
    print(
        f"[local] valid tiles: {len(present)}/{len(plan)} (JPEG {len(present) - placeholders}, EOX no-imagery PNG placeholders {placeholders}); "
        f"missing/invalid: {missing}; bytes on disk: {total_bytes} ({format_bytes(total_bytes)})",
        flush=True,
    )
    by_layer = layer_zoom_counts([t for t in plan if t.key in present])
    for layer in LAYERS:
        layer_id = str(layer["id"])
        have = sum(by_layer[layer_id].values())
        total = sum(1 for t in plan if t.layer == layer_id)
        print(f"  {layer_id}: {have}/{total} valid", flush=True)


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Download and verify the EOxCloudless 2025 offline satellite tile pack (serial, resumable).",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "Examples:\n"
            "  python scripts/fetch_satellite_tiles.py\n"
            "  python scripts/fetch_satellite_tiles.py --dry-run\n"
            "  python scripts/fetch_satellite_tiles.py --verify\n"
            "  python scripts/fetch_satellite_tiles.py --force --delay-ms 120\n"
        ),
    )
    parser.add_argument("--out-dir", default=str(DEFAULT_OUT_DIR), help="output tile directory (default: public/map-tiles/eox2025)")
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL, help="EOX tile base URL using {z}/{y}/{x} order (default: s2cloudless 2025 WMTS)")
    parser.add_argument("--delay-ms", type=int, default=120, help="minimum pause between HTTP requests in ms (default: 120; serial)")
    parser.add_argument("--force", action="store_true", help="re-download tiles even if a valid local JPEG exists")
    parser.add_argument("--dry-run", action="store_true", help="compute coverage and local state only; no network, no manifest changes")
    parser.add_argument("--verify", action="store_true", help="verify local completeness, tile markers (JPEG / EOX no-imagery PNG placeholder) + sample check; no network")
    parser.add_argument("--timeout", type=float, default=30.0, help="per-request socket timeout in seconds (default: 30)")
    parser.add_argument("--max-retries", type=int, default=5, help="retries per tile for rate-limit/5xx/network errors (default: 5)")
    parser.add_argument("--backoff-base-ms", type=int, default=1000, help="first exponential backoff delay in ms (default: 1000)")
    parser.add_argument("--backoff-max-ms", type=int, default=30000, help="max exponential backoff delay in ms (default: 30000)")
    parser.add_argument("--max-retry-after-s", type=float, default=120.0, help="if server asks to wait longer than this, stop politely (default: 120)")
    parser.add_argument("--max-failures", type=int, default=50, help="stop after this many non-retryable tile failures (default: 50)")
    parser.add_argument("--progress-every", type=int, default=25, help="print progress every N processed tiles (default: 25)")
    parser.add_argument("--limit", type=int, default=0, help="debug only: process at most N planned tiles (manifest stays complete=false)")
    parser.add_argument("--sample-check", type=int, default=3, help="number of PIL content samples at the end (0 disables; default: 3)")
    parser.add_argument("--min-sample-stddev", type=float, default=3.0, help="minimum average RGB stddev for a sample tile to pass (default: 3.0)")
    return parser.parse_args(argv)


def run(args: argparse.Namespace) -> int:
    out_dir = Path(args.out_dir).resolve()
    plan = build_plan()
    args.delay_ms = max(0, int(args.delay_ms))
    args.max_retries = max(0, int(args.max_retries))
    if args.limit > 0:
        plan = plan[: args.limit]
    plan_keys = {t.key for t in plan}
    print(f"[init] output: {out_dir}", flush=True)
    print_plan(plan)
    if args.delay_ms < 120:
        print(
            f"[warn] --delay-ms {args.delay_ms} is below the recommended 120 ms; be considerate to the public EOx tile service.",
            flush=True,
        )

    present, missing = scan_existing(plan, out_dir)
    describe_presence(plan, present, out_dir)

    if args.dry_run:
        print(
            "[dry-run] no network requests made; no manifest written. "
            f"Existing bytes: {sum(present.values())}; planned tiles: {len(plan)}; remaining: {len(missing)}.",
            flush=True,
        )
        print("[dry-run] per-layer zoom tile counts:", json.dumps(layer_zoom_counts(plan), ensure_ascii=False), flush=True)
        return 0

    if args.verify:
        complete = len(present) == len(plan)
        placeholder_paths = scan_placeholder_paths(plan, out_dir, present)
        samples_ok = sample_check(
            plan_keys, out_dir, args.min_sample_stddev, args.sample_check, set(placeholder_paths)
        )
        print(
            f"[verify] {'COMPLETE' if complete else 'INCOMPLETE'}: {len(present)}/{len(plan)} valid tiles, "
            f"{sum(present.values())} bytes; JPEG {len(present) - len(placeholder_paths)}, "
            f"EOX no-imagery PNG placeholders {len(placeholder_paths)}; sample check {'OK' if samples_ok else 'FAILED'}.",
            flush=True,
        )
        if placeholder_paths:
            print(f"[verify] placeholderTiles ({len(placeholder_paths)}): {', '.join(placeholder_paths)}", flush=True)
        if not complete:
            for tile in missing[:20]:
                print(f"  missing: {tile.rel_path()}", flush=True)
            if len(missing) > 20:
                print(f"  ... and {len(missing) - 20} more", flush=True)
        return 0 if complete and samples_ok else 2

    stats = RunStats(planned=len(plan))
    client = TileClient(timeout=args.timeout)
    started = time.monotonic()
    last_progress = started
    processed = 0
    exit_code = 0
    try:
        for tile in plan:
            tile_path = out_dir / tile.rel_path()
            if not args.force and tile.key in present:
                stats.skipped += 1
                processed += 1
                continue
            processed += 1
            try:
                data, kind = download_one(client, tile, args.base_url, args, stats)
                write_bytes_atomic(tile_path, data)
                stats.downloaded += 1
                stats.bytes_downloaded += len(data)
                present[tile.key] = len(data)
                if kind == "placeholder":
                    rel = tile.rel_path()
                    stats.placeholders[rel] = len(data)
                    print(
                        f"  [placeholder] {rel}: EOX returned a 256x256 PNG no-imagery placeholder "
                        f"({len(data)} bytes, HTTP 200); stored raw at the .jpg path.",
                        flush=True,
                    )
            except TileFailure as exc:
                stats.failed += 1
                stats.failures.append((tile.rel_path(), f"{exc.kind}: {exc.message}"))
                print(f"  [fail] {tile.rel_path()}: {exc.message}", flush=True)
                if len(stats.failures) >= args.max_failures:
                    raise StopRun(
                        f"too many non-retryable tile failures ({len(stats.failures)} >= --max-failures {args.max_failures}); stopping."
                    ) from exc
            now = time.monotonic()
            if processed % max(1, args.progress_every) == 0 or now - last_progress >= 15.0:
                last_progress = now
                done = stats.skipped + stats.downloaded + stats.failed
                elapsed = now - started
                rate = done / elapsed if elapsed > 0 else 0.0
                remaining = len(plan) - processed
                eta = remaining / rate if rate > 0 else 0.0
                pct = (processed / len(plan) * 100.0) if plan else 100.0
                print(
                    f"[{processed:4d}/{len(plan)}] {pct:5.1f}% | new {stats.downloaded} skip {stats.skipped} fail {stats.failed} "
                    f"| +{format_bytes(stats.bytes_downloaded)} | {rate:.2f} tiles/s | elapsed {format_duration(elapsed)} "
                    f"| eta {format_duration(eta)} | last {tile.rel_path()}",
                    flush=True,
                )
        if processed < len(plan):
            # Only possible when --limit is used.
            print(f"[note] processed {processed}/{len(plan)} planned tiles (--limit).", flush=True)
    except StopRun as exc:
        stats.stop_reason = str(exc)
        print(f"[stop] {exc}", flush=True)
        exit_code = 2
    except KeyboardInterrupt:
        stats.interrupted = True
        print("\n[interrupt] interrupted by user; writing manifest and exiting. Re-run to resume.", flush=True)
        exit_code = 130
    finally:
        client.close()
        elapsed = time.monotonic() - started
        present_final, missing_final = scan_existing(plan, out_dir)
        placeholder_paths_final = scan_placeholder_paths(plan, out_dir, present_final)
        manifest = build_manifest(plan, present_final, placeholder_paths_final)
        manifest_path = out_dir / "manifest.json"
        try:
            write_json_atomic(manifest_path, manifest)
        except Exception as exc:  # noqa: BLE001
            print(f"[error] could not write manifest {manifest_path}: {exc}", flush=True)
            exit_code = exit_code or 2
        complete_all = manifest["complete"] and len(plan) == len(build_plan()) if args.limit <= 0 else manifest["complete"]
        print(
            f"[summary] planned={len(plan)} new={stats.downloaded} skipped={stats.skipped} failed={stats.failed} "
            f"retries={stats.retries} downloaded_bytes={stats.bytes_downloaded} ({format_bytes(stats.bytes_downloaded)}) "
            f"elapsed={format_duration(elapsed)}",
            flush=True,
        )
        print(
            f"[manifest] {manifest_path}: complete={manifest['complete']} valid={manifest['completedTiles']}/{manifest['totalTiles']} "
            f"missing={manifest['missingTiles']} jpeg={manifest['jpegTiles']} placeholders={manifest['placeholderCount']} "
            f"totalBytes={manifest['totalBytes']} ({format_bytes(manifest['totalBytes'])})",
            flush=True,
        )
        if stats.failures:
            print(f"[failures] {len(stats.failures)} tile(s):", flush=True)
            for rel, reason in stats.failures[:20]:
                print(f"  {rel}: {reason}", flush=True)
            if len(stats.failures) > 20:
                print(f"  ... and {len(stats.failures) - 20} more", flush=True)
        if missing_final:
            print(f"[missing] {len(missing_final)} tile(s) not present; first 10:", flush=True)
            for tile in missing_final[:10]:
                print(f"  {tile.rel_path()}", flush=True)
            if len(missing_final) > 10:
                print(f"  ... and {len(missing_final) - 10} more", flush=True)
        if exit_code == 0 and not complete_all:
            exit_code = 2
        if exit_code == 0:
            samples_ok = sample_check(
                plan_keys, out_dir, args.min_sample_stddev, args.sample_check, set(placeholder_paths_final)
            )
            if not samples_ok:
                print("[sample] image-content sampling FAILED; inspect the listed tiles.", flush=True)
                exit_code = 2
            else:
                print("[done] tile pack complete and verified.", flush=True)
    return exit_code


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        return run(args)
    except KeyboardInterrupt:
        print("\n[interrupt] aborted.", flush=True)
        return 130


if __name__ == "__main__":
    sys.exit(main())
