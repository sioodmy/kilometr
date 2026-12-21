import { Android, iOS, type HybridObject } from 'nitro-core'
import type { View } from 'nitro-ui-renderer/hybrids'

export * from '#nitro/SystemPreferences'

@iOS({ language: 'swift', implementation: { className: 'HybridSystemPreferences' } })
@Android({ language: 'kotlin', implementation: { className: 'HybridSystemPreferences' } })
export declare class SystemPreferences extends HybridObject {
  static getLanguages(): string[]
  static getPalette(): Record<string, string>
  static motionEnabled(): boolean
  static getAppState(): string
  static observeAppState(listener: (state: string) => void): () => void
  static openSettings(): Promise<boolean>
  static capturePng(view: View): Promise<ArrayBuffer>
  static haptic(style: string): void
}
