{
  pkgs,
  env,
}: let
  buildScript = {defaultRelease ? false}:
    pkgs.lib.getExe (pkgs.writeShellApplication {
      name =
        if defaultRelease
        then "kilometr-build-release-apk"
        else "kilometr-build-apk";
      runtimeInputs = with pkgs; [nodejs_22 bun jdk17 rustup git curl];
      text = ''
        if [ "$(uname -m)" != x86_64 ]; then
          echo "Nitro UI nie udostępnia kompilatora Hermesa dla Linux ARM64. Użyj runnera x86_64 w CI." >&2
          exit 1
        fi

        export CI=true
        export ANDROID_HOME="${env.ANDROID_HOME}"
        export ANDROID_SDK_ROOT="${env.ANDROID_SDK_ROOT}"
        export JAVA_HOME="${env.JAVA_HOME}"
        export QEMU_LD_PREFIX="${env.QEMU_LD_PREFIX}"
        export PATH="$ANDROID_HOME/platform-tools:$PATH"

        build_type="${if defaultRelease then "release" else "debug"}"
        install=false
        for arg in "$@"; do
          case "$arg" in
            --release) build_type=release ;;
            --debug) build_type=debug ;;
            --install) install=true ;;
            *) echo "Nieznany argument: $arg" >&2; exit 1 ;;
          esac
        done

        if [ ! -x node_modules/.bin/tsc ]; then
          npm ci
        fi
        rustup target add aarch64-linux-android
        cd KilometrNitro
        bun install --frozen-lockfile
        args=(android --build-only --abi arm64-v8a)
        if [ "$build_type" = release ]; then args+=(--release); fi
        bun run nitro-ui "''${args[@]}"
        apk="android/app/build/outputs/apk/$build_type/app-$build_type.apk"
        echo "$PWD/$apk"
        if [ "$install" = true ]; then adb install -r "$apk"; fi
      '';
    });
in {
  build-apk = {
    type = "app";
    program = buildScript {defaultRelease = false;};
  };
  build-release-apk = {
    type = "app";
    program = buildScript {defaultRelease = true;};
  };
}
