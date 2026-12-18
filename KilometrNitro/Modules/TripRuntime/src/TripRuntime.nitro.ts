import { Android, iOS, type HybridObject } from 'nitro-core'

export * from '#nitro/TripRuntime'

export interface TripFix {
  lat: number
  lon: number
  accuracy?: number
  speed?: number
  heading?: number
  timestamp: number
}

export interface DepartureAlarmAccess {
  notifications: boolean
  exact: boolean
  fullScreen: boolean
  channel: boolean
}

@iOS({ language: 'swift', implementation: { className: 'HybridTripRuntime' } })
@Android({ language: 'kotlin', implementation: { className: 'HybridTripRuntime' } })
export declare class TripRuntime extends HybridObject {
  static hasPermission(): Promise<boolean>
  static requestPermission(): Promise<boolean>
  static canPromote(): Promise<boolean>
  static openSettings(): Promise<boolean>
  static startTrip(plan: string): Promise<boolean>
  static stopTrip(): Promise<boolean>
  static hasStopRequest(): Promise<boolean>
  static consumeStopRequest(): Promise<boolean>
  static configureTransfer(tripId: string, path: string): Promise<boolean>
  static transferState(): Promise<string | undefined>
  static clearTransfer(): Promise<boolean>
  static observeLocation(listener: (fix: TripFix) => void): () => void
  static configureChannel(id: string, name: string, description: string, importance: number): Promise<void>
  static configureCategory(id: string, actions: string): Promise<void>
  static schedule(identifier: string, content: string, fireAt?: number, channel?: string): Promise<void>
  static cancel(identifier: string): Promise<void>
  static dismiss(identifier: string): Promise<void>
  static scheduledIds(): Promise<string[]>
  static departureAlarm(): Promise<string | undefined>
  static departureAlarmAccess(): Promise<DepartureAlarmAccess>
  static openDepartureAlarmAccess(kind: string): Promise<boolean>
  static scheduleDepartureAlarm(plan: string): Promise<boolean>
  static cancelDepartureAlarm(): Promise<boolean>
  static reloadWidgets(snapshot: string): Promise<boolean>
}
