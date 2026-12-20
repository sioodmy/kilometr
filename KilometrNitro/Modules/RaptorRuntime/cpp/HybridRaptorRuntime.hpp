#pragma once

#include <RaptorRuntime/HybridRaptorRuntimeSpec.hpp>

namespace margelo::nitro::app::raptorruntime {
class HybridRaptorRuntime : public HybridRaptorRuntimeSpec {
public:
  static ArrayBuffer dispatchSync(
      double op, double a, double b, const std::optional<ArrayBuffer>& input);
  static Promise<ArrayBuffer> dispatch(
      double op, double a, double b, const std::optional<ArrayBuffer>& input);
};
}
