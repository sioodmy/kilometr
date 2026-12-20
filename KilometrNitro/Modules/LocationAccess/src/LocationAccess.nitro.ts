import { Android, iOS, type HybridObject } from 'nitro-core'

export * from '#nitro/LocationAccess'

export interface LocationFix {
  latitude: number
  longitude: number
  accuracy: number
  speed?: number
  heading?: number
  timestamp: number
}

@iOS({ language: 'swift', implementation: { className: 'HybridLocationAccess' } })
@Android({ language: 'kotlin', implementation: { className: 'HybridLocationAccess' } })
export declare class LocationAccess extends HybridObject {
  static getPermission(): string
  static hasPrecisePermission(): boolean
  static requestPermission(): Promise<string>
  static isEnabled(): Promise<boolean>
  static lastKnown(): LocationFix | undefined
  static watch(highAccuracy: boolean, intervalMs: number, distanceM: number, listener: (fix: LocationFix) => void): () => void
}
