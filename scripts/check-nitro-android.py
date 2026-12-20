import re
import sys
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path


artifact, package, version, code, abis, manifest = sys.argv[1:]
is_bundle = artifact.endswith(".aab")
if is_bundle:
    root = ET.parse(manifest).getroot()
    android = "{http://schemas.android.com/apk/res/android}"
    assert root.get("package") == package
    assert root.get(android + "versionName") == version
    assert root.get(android + "versionCode") == code
else:
    badging = Path(manifest).read_text()
    assert re.search(fr"^package: name='{re.escape(package)}' versionCode='{code}' versionName='{re.escape(version)}'", badging, re.M)

prefix = "base/" if is_bundle else ""
with zipfile.ZipFile(artifact) as archive:
    names = archive.namelist()
    expected = set(abis.split(","))
    libraries = {path.split("/")[-2] for path in names
                 if path.startswith(prefix + "lib/") and path.endswith("/libkilometr_raptor.so")}
    assert libraries == expected, f"RAPTOR ABI: {libraries}, oczekiwano {expected}"
    assert prefix + "assets/main.js" in names, "Brak bundla Nitro UI"
    assert any(path.startswith(prefix + "res/") and path.endswith(".ttf") for path in names), "Brak fontów"
    assert prefix + "assets/index.android.bundle" not in names, "Artefakt zawiera bundle React Native"
print(f"Nitro UI: {package} {version} ({code}), ABI: {abis}")
