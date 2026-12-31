"""Copies the shared files into chrome/ and packs both versions into dist/.
extension/ is the original. In chrome/, only edit the files not listed in SHARED."""
import json, pathlib, zipfile
root = pathlib.Path(__file__).parent
SHARED = ["rules.js", "content.js", "popup.js", "popup.css", "popup.html"]

def sync():
    src, dst = root / "extension", root / "chrome"
    for name in ("rules.js", "popup.js", "popup.css"): (dst / name).write_bytes((src / name).read_bytes())
    # Gives content.js its own private "browser" (see compat.js)
    code = (src / "content.js").read_text(encoding="utf-8")
    (dst / "content.js").write_text(f"(function (browser) {{\n{code}}})(skimBrowser);\n", encoding="utf-8", newline="\n")
    html = (src / "popup.html").read_text(encoding="utf-8")
    tag = '<script src="popup.js"></script>'
    assert tag in html
    html = html.replace(tag, '<script src="popup-compat.js"></script>\n' + tag).replace("icons/shield.svg", "icons/icon-128.png")
    footer = "<footer>"
    assert footer in html
    html = html.replace(footer, footer + '<p id="limits" style="margin-bottom:6px">Chrome limits what Skim Guard can block. It stops most card theft, but some may only be detected after it happens. Firefox gives stronger protection.</p>')
    (dst / "popup.html").write_text(html, encoding="utf-8", newline="\n")

def pack(folder, name):
    version = json.loads((root / folder / "manifest.json").read_text(encoding="utf-8"))["version"]
    out = root / "dist" / f"{name}-{version}.zip"
    out.parent.mkdir(exist_ok=True)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for f in sorted((root / folder).rglob("*")):
            if f.is_file(): z.write(f, f.relative_to(root / folder).as_posix())
    print(out)

if __name__ == "__main__":
    import sys
    sync()
    if "--sync" not in sys.argv:
        pack("extension", "skimguard")
        pack("chrome", "skimguard-chrome")
