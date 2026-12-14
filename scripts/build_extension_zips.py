import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo


ROOT = Path(__file__).resolve().parents[1]
EXTENSION = ROOT / "extension"
DIST = ROOT / "dist"
FILES = (
    "manifest.json", "background.js", "sidepanel.html", "sidepanel.js", "sidepanel.css",
    "icons/icon16.png", "icons/icon48.png", "icons/icon128.png",
    "lib/parser.js", "lib/exporter.js", "vendor/pdf.mjs", "vendor/pdf.worker.mjs",
)


def build_chrome():
    manifest = json.loads((EXTENSION / "manifest.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    if version != json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]:
        raise ValueError("Extension and package versions differ")
    DIST.mkdir(exist_ok=True)
    target = DIST / f"siliconlens-v{version}-chrome-store.zip"
    temporary = target.with_suffix(".zip.tmp")
    with ZipFile(temporary, "w") as archive:
        for name in FILES:
            archive.writestr(ZipInfo(name), (EXTENSION / name).read_bytes(), compress_type=ZIP_DEFLATED)
    with ZipFile(temporary) as archive:
        if tuple(archive.namelist()) != FILES or archive.testzip() is not None:
            raise ValueError("Chrome ZIP verification failed")
    temporary.replace(target)
    for old_version in ("0.5.0", "0.6.0"):
        for store in ("chrome-store", "firefox-amo"):
            (DIST / f"siliconlens-v{old_version}-{store}.zip").unlink(missing_ok=True)
    print(f"{target} ({len(FILES)} entries, {target.stat().st_size} bytes)")


if __name__ == "__main__":
    build_chrome()
