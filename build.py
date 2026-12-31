"""Packs extension/ into dist/skimguard-<version>.zip, the file you upload to Mozilla for signing."""
import json, pathlib, zipfile
root = pathlib.Path(__file__).parent
src = root / "extension"
version = json.loads((src / "manifest.json").read_text(encoding="utf-8"))["version"]
out = root / "dist" / f"skimguard-{version}.zip"
out.parent.mkdir(exist_ok=True)
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for f in sorted(src.rglob("*")):
        if f.is_file(): z.write(f, f.relative_to(src).as_posix())
print(out)
