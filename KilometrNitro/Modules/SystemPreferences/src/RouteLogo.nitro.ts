import { Android, iOS } from 'nitro-core'
import type { View } from 'nitro-ui-renderer/hybrids'

export * from '#nitro/RouteLogo'

@Android({ language: 'kotlin', implementation: { className: 'HybridRouteLogo' } })
@iOS({ language: 'swift', implementation: { className: 'HybridRouteLogo' } })
export declare class RouteLogo extends View {
  public constructor()
  ink: string
  badge: string
}
