import { Android, iOS, type HybridObject } from 'nitro-core'

export * from '#nitro/SystemPreferences'

@iOS({ language: 'swift', implementation: { className: 'HybridSystemPreferences' } })
@Android({ language: 'kotlin', implementation: { className: 'HybridSystemPreferences' } })
export declare class SystemPreferences extends HybridObject {
  static getLanguages(): string[]
}
