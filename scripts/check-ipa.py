import plistlib
import re
import struct
import sys
import zipfile


def verify(path, version, build, mode):
    with zipfile.ZipFile(path) as archive:
        names = set(archive.namelist())
        (app,) = {"/".join(name.split("/")[:2]) + "/" for name in names
                  if re.match(r"^Payload/[^/]+\.app/", name)}
        extension = app + "PlugIns/KilometrWidgets.appex/"
        info = plistlib.loads(archive.read(app + "Info.plist"))
        widget = plistlib.loads(archive.read(extension + "Info.plist"))
        assert info["CFBundleIdentifier"] == "app.kilometr", "Unexpected bundle ID"
        assert widget["CFBundleIdentifier"] == "app.kilometr.liveactivity"
        assert info["DTPlatformName"] == "iphoneos", "IPA must target a physical device"
        assert widget["DTPlatformName"] == "iphoneos"
        assert info.get("NSSupportsLiveActivities") is True
        assert widget.get("NSSupportsLiveActivities") is True
        assert info.get("ITSAppUsesNonExemptEncryption") is False, "Export compliance flag missing"
        assert not info.get("NSBonjourServices"), "Dev Bonjour services must not ship to App Store"
        assert not info.get("NSLocalNetworkUsageDescription"), "Dev local network description must not ship"
        assert info["KilometrWidgetAppGroup"] == widget["KilometrWidgetAppGroup"] == "group.app.kilometr.widgets"
        assert info.get("NSLocationWhenInUseUsageDescription")
        assert not info.get("UIBackgroundModes"), "No background tracking is requested"
        assert widget["NSExtension"]["NSExtensionPointIdentifier"] == "com.apple.widgetkit-extension"
        for key, expected in [("CFBundleShortVersionString", version), ("CFBundleVersion", build)]:
            assert info[key] == widget[key] == expected, f"Unexpected app or extension {key}"
        for directory, metadata in [(app, info), (extension, widget)]:
            binary = archive.read(directory + metadata["CFBundleExecutable"])
            magic, cpu = struct.unpack("<II", binary[:8])
            assert magic == 0xFEEDFACF and cpu == 0x0100000C, "Expected a 64-bit arm64 Mach-O"
        assert app + "main.hbc" in names, "Missing Nitro UI bundle"
        assert app + "main.jsbundle" not in names, "Unexpected React Native bundle"
        assert app + "PrivacyInfo.xcprivacy" in names, "Missing privacy manifest"
        if mode == "signed":
            for directory in [app, extension]:
                assert directory + "embedded.mobileprovision" in names
                assert directory + "_CodeSignature/CodeResources" in names
        else:
            assert not any(name.endswith("embedded.mobileprovision") for name in names)
        for locale in ["pl", "en", "de", "uk"]:
            assert app + locale + ".lproj/InfoPlist.strings" in names, locale
            assert extension + locale + ".lproj/Localizable.strings" in names, locale
    print("IPA structure, versions, translations, widgets and Live Activity: OK")


if __name__ == "__main__":
    verify(*sys.argv[1:])
