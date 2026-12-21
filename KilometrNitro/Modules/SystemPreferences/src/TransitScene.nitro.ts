import { Android, iOS } from 'nitro-core'
import type { View } from 'nitro-ui-renderer/hybrids'

export * from '#nitro/TransitScene'

@Android({ language: 'kotlin', implementation: { className: 'HybridTransitScene' } })
@iOS({ language: 'swift', implementation: { className: 'HybridTransitScene' } })
export declare class TransitScene extends View {
  public constructor()
  routeColor: string
  branchColor: string
  surfaceColor: string
}
