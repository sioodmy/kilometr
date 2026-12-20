#include "HybridRaptorRuntime.hpp"

#include <cmath>
#include <cstdint>
#include <limits>
#include <stdexcept>

extern "C" uint8_t* kilometr_ios_call(
    int32_t op, int32_t a, int32_t b, const uint8_t* input, size_t length, size_t* resultLength);
extern "C" void kilometr_ios_free(uint8_t* result, size_t resultLength);

namespace margelo::nitro::app::raptorruntime {
namespace {
int32_t checkedInt(double value) {
  if (value < std::numeric_limits<int32_t>::min() || value > std::numeric_limits<int32_t>::max() ||
      !std::isfinite(value) || std::trunc(value) != value) {
    throw std::invalid_argument("Invalid RAPTOR argument");
  }
  return static_cast<int32_t>(value);
}
}

ArrayBuffer HybridRaptorRuntime::dispatchSync(
    double op, double a, double b, const std::optional<ArrayBuffer>& input) {
  const auto* bytes = input ? input->data() : nullptr;
  const auto size = input ? input->size() : 0;
  size_t resultLength = 0;
  auto* result = kilometr_ios_call(checkedInt(op), checkedInt(a), checkedInt(b), bytes, size, &resultLength);
  if (result == nullptr) return ArrayBuffer::empty();
  const auto release = [resultLength](uint8_t* buffer) {
    kilometr_ios_free(buffer, resultLength);
  };
  std::unique_ptr<uint8_t, decltype(release)> guard(result, release);
  auto output = ArrayBuffer::wrap(result, resultLength, [result, release] {
    release(result);
  });
  guard.release();
  return output;
}

Promise<ArrayBuffer> HybridRaptorRuntime::dispatch(
    double op, double a, double b, const std::optional<ArrayBuffer>& input) {
  std::optional<ArrayBuffer> owned;
  if (input) owned = input->asOwning();
  return Promise<ArrayBuffer>::async([op, a, b, owned = std::move(owned)] {
    return dispatchSync(op, a, b, owned);
  });
}
}
