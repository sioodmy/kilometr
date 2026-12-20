import { Android, iOS } from 'nitro-core'
import type { View } from 'nitro-ui-renderer/hybrids'

export * from '#nitro/TransitMap'

@iOS({ language: 'swift', implementation: { className: 'HybridTransitMap' } })
@Android({ language: 'kotlin', implementation: { className: 'HybridTransitMap' } })
export declare class TransitMap extends View {
  public constructor()
  onMessage?: (message: string) => void
  load(html: string, localOrigin?: string): void
  preload(html: string, width: number, height: number, localOrigin?: string): void
  discardPreload(): void
  evaluate(source: string): void
  static startTileServer(): Promise<string | undefined>
  static stopTileServer(): Promise<void>
}
