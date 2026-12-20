get_filename_component(RAPTOR_CRATE "${CMAKE_CURRENT_LIST_DIR}/../../../../modules/kilometr-raptor/rust" ABSOLUTE)
set(RAPTOR_BUILD "${CMAKE_CURRENT_BINARY_DIR}/kilometr-raptor")
if(ANDROID_ABI STREQUAL "arm64-v8a")
  set(RAPTOR_TARGET "aarch64-linux-android")
  set(RAPTOR_CARGO_ENV "AARCH64_LINUX_ANDROID")
elseif(ANDROID_ABI STREQUAL "x86_64")
  set(RAPTOR_TARGET "x86_64-linux-android")
  set(RAPTOR_CARGO_ENV "X86_64_LINUX_ANDROID")
else()
  message(FATAL_ERROR "Unsupported Kilometr ABI: ${ANDROID_ABI}")
endif()

find_program(RAPTOR_CARGO cargo HINTS "$ENV{HOME}/.cargo/bin" REQUIRED)
get_filename_component(RAPTOR_NDK_BIN "${CMAKE_C_COMPILER}" DIRECTORY)
set(RAPTOR_API "${ANDROID_PLATFORM_LEVEL}")
if(NOT RAPTOR_API)
  string(REGEX REPLACE "^android-" "" RAPTOR_API "${ANDROID_PLATFORM}")
endif()
if(NOT RAPTOR_API)
  set(RAPTOR_API "${CMAKE_SYSTEM_VERSION}")
endif()
set(RAPTOR_LINKER "${RAPTOR_NDK_BIN}/${RAPTOR_TARGET}${RAPTOR_API}-clang")
set(RAPTOR_LIBRARY "${RAPTOR_BUILD}/${RAPTOR_TARGET}/release/libkilometr_raptor.so")
file(GLOB RAPTOR_SOURCES CONFIGURE_DEPENDS "${RAPTOR_CRATE}/src/*.rs")

add_custom_command(
  OUTPUT "${RAPTOR_LIBRARY}"
  COMMAND "${CMAKE_COMMAND}" -E env
    "CARGO_TARGET_${RAPTOR_CARGO_ENV}_LINKER=${RAPTOR_LINKER}"
    "CARGO_TARGET_${RAPTOR_CARGO_ENV}_RUSTFLAGS=-C link-arg=-Wl,-soname,libkilometr_raptor.so"
    "${RAPTOR_CARGO}" build --lib --locked --release --target "${RAPTOR_TARGET}"
    --target-dir "${RAPTOR_BUILD}" --manifest-path "${RAPTOR_CRATE}/Cargo.toml"
  DEPENDS ${RAPTOR_SOURCES} "${RAPTOR_CRATE}/Cargo.lock" "${RAPTOR_CRATE}/Cargo.toml"
  VERBATIM
)
add_custom_target(KilometrRustBuild DEPENDS "${RAPTOR_LIBRARY}")
add_library(KilometrRust SHARED IMPORTED)
set_target_properties(KilometrRust PROPERTIES IMPORTED_LOCATION "${RAPTOR_LIBRARY}" IMPORTED_SONAME "libkilometr_raptor.so")
add_dependencies(RaptorRuntime KilometrRustBuild)
target_link_libraries(RaptorRuntime KilometrRust log dl m)
