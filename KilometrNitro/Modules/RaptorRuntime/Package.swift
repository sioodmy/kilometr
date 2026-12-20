// swift-tools-version: 6.4

import PackageDescription

let name = "RaptorRuntime"
let generated = "nitrogen/generated"

let package = Package(
  name: name,
  platforms: [.iOS(.v16)],
  products: [.library(name: name, targets: [name])],
  dependencies: [.package(path: "../nitro-core")],
  targets: [
    .binaryTarget(name: "KilometrRust", path: "Artifacts/KilometrRust.xcframework"),
    .target(
      name: name,
      dependencies: [.product(name: "NitroModules", package: "nitro-core"), "KilometrRust"],
      path: ".",
      exclude: ["Artifacts", "android", "src", "nitro.json", "package.json"],
      sources: [
        "cpp", "\(generated)/shared/c++", "\(generated)/apple/c++",
        "\(generated)/apple/\(name)Autolinking.cpp",
      ],
      publicHeadersPath: "\(generated)/apple/c++/include",
      cxxSettings: [
        .headerSearchPath("cpp"),
        .headerSearchPath("\(generated)/shared/c++/include"),
      ]
    )
  ],
  cxxLanguageStandard: .cxx20
)
