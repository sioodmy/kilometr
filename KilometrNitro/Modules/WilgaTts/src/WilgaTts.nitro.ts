import { Android, iOS, type HybridObject } from 'nitro-core'

export * from '#nitro/WilgaTts'

export interface WilgaInitResult {
  ready: boolean
  provider: string
  warmupMs: number
  error?: string
}

export interface WilgaSynthResult {
  cached: boolean
  synthMs: number
  audioMs: number
  provider: string
}

export interface WilgaStatus {
  ready: boolean
  provider: string
  cachedItems: number
  avgSynthMs: number
}

@iOS({ language: 'swift', implementation: { className: 'HybridWilgaTts' } })
@Android({ language: 'kotlin', implementation: { className: 'HybridWilgaTts' } })
export declare class WilgaTts extends HybridObject {
  static getStatus(): WilgaStatus
  static sha256(path: string): Promise<string>
  static initialize(modelPath: string, frontendWasmPath: string): Promise<WilgaInitResult>
  static prewarm(key: string, text: string, speed: number): Promise<WilgaSynthResult>
  static speak(key: string, text: string, speed: number, interrupt: boolean): Promise<WilgaSynthResult>
  static isCached(key: string): boolean
  static stop(): void
  static clearCache(): void
}
