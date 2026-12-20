import { Android, iOS, type HybridObject } from 'nitro-core'

export * from '#nitro/JourneyLinks'

export interface PickedDocument {
  uri: string
  name: string
  size: number
}

@iOS({ language: 'swift', implementation: { className: 'HybridJourneyLinks' } })
@Android({ language: 'kotlin', implementation: { className: 'HybridJourneyLinks' } })
export declare class JourneyLinks extends HybridObject {
  static observe(listener: (url: string) => void): () => void
  static share(text: string): Promise<void>
  static copy(text: string): void
  static pickDocument(types: string[]): Promise<PickedDocument | undefined>
  static shareDocument(uri: string, mimeType: string, message?: string): Promise<void>
}
