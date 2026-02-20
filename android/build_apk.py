#!/usr/bin/env python3
"""Build the offline GPS-A320PFD WebView APK.

This is a small, Gradle-free release build using the installed JDK,
Android command-line tools, aapt2, javac, d8, zipalign and apksigner.
It prefers android/web-legacy (the lower-target legacy web bundle) and
falls back to ../dist if no legacy bundle exists.  The staged index.html
also gets the small android/web-compat.css override used by old WebViews.
The compile-time introduction (android/intro.txt) is embedded as assets/intro.txt;
the same text is also the Android application description (strings.xml).

Required environment (or the defaults below):
  JAVA_HOME              JDK 17
  ANDROID_SDK_ROOT       Android SDK with platforms/android-35 and
                         build-tools/35.0.0

The signing key lives in android/keystore/.  If no keystore exists, a new
self-signed release key and random password are generated and saved there.
Keep android/keystore/ private: the same key is required for future updates.
"""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path


ROOT = Path(__file__).resolve().parent
PROJECT = ROOT.parent
DIST = PROJECT / "dist"
WEB_DIR = ROOT / "web-legacy"
BUILD = ROOT / "build"
MANIFEST = ROOT / "src" / "main" / "AndroidManifest.xml"
JAVA_SRC = ROOT / "src" / "main" / "java"
RES = ROOT / "src" / "main" / "res"
KEYSTORE_DIR = ROOT / "keystore"
KEYSTORE_PROPERTIES = KEYSTORE_DIR / "keystore.properties"
INTRO_FILE = ROOT / "intro.txt"

SDK = Path(
    os.environ.get("ANDROID_SDK_ROOT")
    or os.environ.get("ANDROID_HOME")
    or str(PROJECT.parent / "_tools" / "android-build" / "sdk")
)
JDK = Path(
    os.environ.get("JAVA_HOME")
    or str(PROJECT.parent / "_tools" / "android-build" / "jdk17" / "jdk-17.0.14+7")
)
PLATFORM = os.environ.get("ANDROID_PLATFORM", "android-35")
BUILD_TOOLS = os.environ.get("ANDROID_BUILD_TOOLS", "35.0.0")
ANDROID_JAR = SDK / "platforms" / PLATFORM / "android.jar"
BT = SDK / "build-tools" / BUILD_TOOLS
AAPT2 = BT / "aapt2.exe"
D8 = BT / "d8.bat"
ZIPALIGN = BT / "zipalign.exe"
APKSIGNER = BT / "apksigner.bat"
JAVAC = JDK / "bin" / "javac.exe"
KEYTOOL = JDK / "bin" / "keytool.exe"
JAVA = JDK / "bin" / "java.exe"

VERSION_NAME = "V1.0.0"
VERSION_CODE = "10000"
MIN_SDK = "19"
TARGET_SDK = "34"
PACKAGE = "DTKMmetro.A320GPS.PFD"
RELEASE_DIR = PROJECT / "release"
APK_NAME = f"DTKMmetro.A320GPS.PFD-{VERSION_NAME}.apk"


def run(args, env=None, capture=True):
    print("+", " ".join(str(a) for a in args), flush=True)
    completed = subprocess.run(
        [str(a) for a in args],
        env=env,
        cwd=str(ROOT),
        stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.STDOUT if capture else None,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if capture and completed.stdout:
        sys.stdout.write(completed.stdout)
        sys.stdout.flush()
    if completed.returncode != 0:
        raise SystemExit(f"command failed ({completed.returncode}): {args[0]}")
    return completed.stdout or ""


def build_env():
    env = os.environ.copy()
    env["JAVA_HOME"] = str(JDK)
    env["ANDROID_HOME"] = str(SDK)
    env["ANDROID_SDK_ROOT"] = str(SDK)
    env["PATH"] = str(JDK / "bin") + os.pathsep + str(BT) + os.pathsep + env.get("PATH", "")
    return env


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def ensure_keystore(env):
    KEYSTORE_DIR.mkdir(parents=True, exist_ok=True)
    if KEYSTORE_PROPERTIES.exists():
        props = {}
        for line in KEYSTORE_PROPERTIES.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            props[key.strip()] = value.strip()
        store = Path(props["storeFile"])
        if not store.is_absolute():
            store = KEYSTORE_DIR / store
        return {
            "store": store,
            "password": props["storePassword"],
            "alias": props.get("keyAlias", "a320gpspfd"),
            "keyPassword": props.get("keyPassword", props["storePassword"]),
        }

    password = os.environ.get("APK_KEYSTORE_PASSWORD") or secrets.token_urlsafe(24)
    store = KEYSTORE_DIR / "a320-gps-pfd-release.jks"
    run(
        [
            KEYTOOL,
            "-genkeypair",
            "-keystore",
            store,
            "-storetype",
            "PKCS12",
            "-alias",
            "a320gpspfd",
            "-keyalg",
            "RSA",
            "-keysize",
            "2048",
            "-validity",
            "10000",
            "-storepass",
            password,
            "-keypass",
            password,
            "-dname",
            "CN=GPS-A320PFD, OU=Local Build, O=DTKMmetro, L=Local, ST=Local, C=CN",
        ],
        env=env,
    )
    KEYSTORE_PROPERTIES.write_text(
        "\n".join(
            [
                "# Local release signing key for GPS-A320PFD. Keep private.",
                "storeFile=a320-gps-pfd-release.jks",
                f"storePassword={password}",
                "keyAlias=a320gpspfd",
                f"keyPassword={password}",
                "",
            ]
        ),
        encoding="utf-8",
    )
    return {"store": store, "password": password, "alias": "a320gpspfd", "keyPassword": password}


def main():
    env = build_env()
    for tool in (ANDROID_JAR, AAPT2, D8, ZIPALIGN, APKSIGNER, JAVAC, JAVA, KEYTOOL):
        if not Path(tool).exists():
            raise SystemExit(f"missing build tool: {tool}")
    web_source = WEB_DIR if (WEB_DIR / "index.html").is_file() else DIST
    if not (web_source / "index.html").is_file():
        raise SystemExit(
            f"missing {web_source}/index.html; build the web bundle first"
        )

    if BUILD.exists():
        shutil.rmtree(BUILD)
    BUILD.mkdir(parents=True)
    assets = BUILD / "assets"
    www = assets / "www"
    print(f"staging {web_source} -> {www}")
    shutil.copytree(web_source, www)
    compat_css = ROOT / "web-compat.css"
    if compat_css.is_file():
        shutil.copy2(compat_css, www / "web-compat.css")
        index_path = www / "index.html"
        index_html = index_path.read_text(encoding="utf-8")
        if "web-compat.css" not in index_html:
            index_html = index_html.replace(
                "</head>",
                '    <link rel="stylesheet" href="./web-compat.css" />\n  </head>',
                1,
            )
            index_path.write_text(index_html, encoding="utf-8")
    if INTRO_FILE.is_file():
        shutil.copy2(INTRO_FILE, assets / "intro.txt")
    file_count = sum(1 for p in www.rglob("*") if p.is_file())
    print(f"staged {file_count} web assets")

    gen = BUILD / "gen"
    classes = BUILD / "classes"
    dex_dir = BUILD / "dex"
    for d in (gen, classes, dex_dir):
        d.mkdir(parents=True, exist_ok=True)

    res_zip = BUILD / "compiled-res.zip"
    run([AAPT2, "compile", "--dir", RES, "-o", res_zip], env=env)

    base_apk = BUILD / "base-unsigned.apk"
    run(
        [
            AAPT2,
            "link",
            "-o",
            base_apk,
            "-I",
            ANDROID_JAR,
            "--manifest",
            MANIFEST,
            "-R",
            res_zip,
            "--java",
            gen,
            "--min-sdk-version",
            MIN_SDK,
            "--target-sdk-version",
            TARGET_SDK,
            "--version-code",
            VERSION_CODE,
            "--version-name",
            VERSION_NAME,
            "--auto-add-overlay",
            "-A",
            assets,
        ],
        env=env,
    )

    java_files = sorted(JAVA_SRC.rglob("*.java")) + sorted(gen.rglob("*.java"))
    run(
        [
            JAVAC,
            "--release",
            "8",
            "-encoding",
            "UTF-8",
            "-classpath",
            ANDROID_JAR,
            "-d",
            classes,
            *java_files,
        ],
        env=env,
    )

    class_files = sorted(classes.rglob("*.class"))
    run(
        [
            "cmd",
            "/c",
            str(D8),
            "--release",
            "--lib",
            ANDROID_JAR,
            "--min-api",
            MIN_SDK,
            "--output",
            dex_dir,
            *class_files,
        ],
        env=env,
    )
    dex_file = dex_dir / "classes.dex"
    if not dex_file.is_file():
        raise SystemExit("d8 did not produce classes.dex")

    with_dex = BUILD / "with-dex.apk"
    shutil.copy2(base_apk, with_dex)
    with zipfile.ZipFile(with_dex, "a", compression=zipfile.ZIP_DEFLATED) as apk:
        apk.write(dex_file, "classes.dex")

    aligned = BUILD / "aligned-unsigned.apk"
    run([ZIPALIGN, "-f", "-p", "4", with_dex, aligned], env=env)

    keys = ensure_keystore(env)
    RELEASE_DIR.mkdir(parents=True, exist_ok=True)
    final_apk = RELEASE_DIR / APK_NAME
    run(
        [
            "cmd",
            "/c",
            str(APKSIGNER),
            "sign",
            "--ks",
            keys["store"],
            "--ks-key-alias",
            keys["alias"],
            "--ks-pass",
            "pass:" + keys["password"],
            "--key-pass",
            "pass:" + keys["keyPassword"],
            "--out",
            final_apk,
            "--v1-signing-enabled",
            "true",
            "--v2-signing-enabled",
            "true",
            "--v3-signing-enabled",
            "true",
            aligned,
        ],
        env=env,
    )

    verify_out = run(
        ["cmd", "/c", str(APKSIGNER), "verify", "--verbose", "--print-certs", final_apk],
        env=env,
    )
    badging_out = run([AAPT2, "dump", "badging", final_apk], env=env)
    digest = sha256(final_apk)
    (RELEASE_DIR / f"{APK_NAME}.sha256").write_text(f"{digest}  {APK_NAME}\n", encoding="utf-8")

    with zipfile.ZipFile(final_apk) as apk:
        names = apk.namelist()
        asset_entries = [n for n in names if n.startswith("assets/www/")]
        has_dex = "classes.dex" in names
        has_index = "assets/www/index.html" in names
        has_sw = "assets/www/sw.js" in names
        has_icon = "assets/www/icons/app-icon.png" in names
        has_intro = "assets/intro.txt" in names

    summary = {
        "apk": str(final_apk),
        "sizeBytes": final_apk.stat().st_size,
        "sha256": digest,
        "webAssetFilesStaged": file_count,
        "assetEntriesInApk": len(asset_entries),
        "hasClassesDex": has_dex,
        "hasIndexHtml": has_index,
        "hasServiceWorker": has_sw,
        "hasHeaderIcon": has_icon,
        "hasIntroText": has_intro,
        "versionName": VERSION_NAME,
        "versionCode": VERSION_CODE,
        "minSdk": MIN_SDK,
        "targetSdk": TARGET_SDK,
        "package": PACKAGE,
        "signed": "Verifies" in verify_out,
        "apksigner": verify_out.strip(),
        "badging": badging_out.strip(),
    }
    (BUILD / "build-info.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({k: v for k, v in summary.items() if k not in ("apksigner", "badging")}, ensure_ascii=False, indent=2))
    print("APK_OK")


if __name__ == "__main__":
    main()
