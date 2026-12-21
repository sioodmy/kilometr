import { Android, iOS } from 'nitro-core'
import type { View } from 'nitro-ui-renderer/hybrids'

export * from '#nitro/ActionControl'

@Android({ language: 'kotlin', implementation: { className: 'HybridActionControl' } })
@iOS({ language: 'swift', implementation: { className: 'HybridActionControl' } })
export declare class ActionControl extends View {
  public constructor()
  label: string
  selected: boolean
  enabled: boolean
  haptic?: string
  onPress?: () => void
  onPreview?: (phase: string) => void
}
