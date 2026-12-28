"""Builds the release form of the extension.

The folder `post-haste/` is the development form: it also carries a recorder
for studying how Gmail syncs, and the self-test and reload-on-change loop
described in the README, which need a background script and the `downloads`
and `alarms` permissions. A release has none of that:

  - no `src/background.js`, `src/tracer.js`, or `dev.json`;
  - `storage` as its only permission besides access to mail.google.com;
  - nothing between `@dev-only` and `@end-dev-only` comment lines.

    python tools/build.py

writes the release as a folder, `dist/release/`, and as
`dist/post-haste-<version>.zip`, the file to upload or to load in Firefox.
"""

import json
import pathlib
import shutil
import sys
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCE = ROOT / "post-haste"
DIST = ROOT / "dist"

DEV_ONLY_FILES = ("dev.json", "src/background.js", "src/tracer.js")
DEV_ONLY_PERMISSIONS = ("downloads", "alarms")
OPEN, CLOSE = ("// @dev-only", "<!-- @dev-only"), ("// @end-dev-only", "<!-- @end-dev-only")
TEXT_FILES = (".js", ".css", ".html", ".json", ".svg")


def strip_dev_blocks(text, name):
    """Removes every marked block, markers included."""
    kept = []
    inside = False
    for line in text.split("\n"):
        mark = line.strip()
        if mark.startswith(OPEN):
            if inside:
                raise ValueError(f"{name}: @dev-only inside another block")
            inside = True
        elif mark.startswith(CLOSE):
            if not inside:
                raise ValueError(f"{name}: @end-dev-only without @dev-only")
            inside = False
        elif not inside:
            kept.append(line)
    if inside:
        raise ValueError(f"{name}: @dev-only is never closed")
    return "\n".join(kept)


def make_release(target):
    """Writes the release form of the extension to `target` and returns it."""
    target = pathlib.Path(target)
    if target.exists():
        shutil.rmtree(target)
    shutil.copytree(SOURCE, target)
    for name in DEV_ONLY_FILES:
        (target / name).unlink()

    # Written with Unix line ends whatever the checkout has, so that the same
    # source gives the same files on every system.
    for file in target.rglob("*"):
        if file.suffix in TEXT_FILES:
            text = strip_dev_blocks(file.read_text(encoding="utf-8"), file.name)
            file.write_text(text, encoding="utf-8", newline="\n")

    manifest_file = target / "manifest.json"
    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
    del manifest["background"]
    for entry in manifest["content_scripts"]:
        entry["js"] = [name for name in entry["js"] if name not in DEV_ONLY_FILES]
    manifest["permissions"] = [p for p in manifest["permissions"] if p not in DEV_ONLY_PERMISSIONS]
    manifest_file.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8", newline="\n")
    licence = (ROOT / "LICENSE").read_text(encoding="utf-8")
    (target / "LICENSE").write_text(licence, encoding="utf-8", newline="\n")
    return target


def make_zip(folder, zip_file):
    """Zips `folder` with the forward-slash paths the add-on format wants."""
    with zipfile.ZipFile(zip_file, "w", zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(folder.rglob("*")):
            if path.is_file():
                archive.write(path, path.relative_to(folder).as_posix())
    return zip_file


def main():
    release = make_release(DIST / "release")
    version = json.loads((release / "manifest.json").read_text(encoding="utf-8"))["version"]
    zip_file = make_zip(release, DIST / f"post-haste-{version}.zip")
    print(f"release folder: {release.relative_to(ROOT)}")
    print(f"release zip:    {zip_file.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
