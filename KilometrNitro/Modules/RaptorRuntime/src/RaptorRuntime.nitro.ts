import { Android, iOS, type HybridObject } from 'nitro-core'

export * from '#nitro/RaptorRuntime'

@iOS({
  language: 'c++',
  implementation: { className: 'HybridRaptorRuntime', include: '"HybridRaptorRuntime.hpp"' },
})
@Android({
  language: 'c++',
  implementation: { className: 'HybridRaptorRuntime', include: '"HybridRaptorRuntime.hpp"' },
})
export declare class RaptorRuntime extends HybridObject {
  static dispatchSync(op: number, a: number, b: number, input?: ArrayBuffer): ArrayBuffer
  static dispatch(op: number, a: number, b: number, input?: ArrayBuffer): Promise<ArrayBuffer>
}
