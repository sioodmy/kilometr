import { Android, iOS, type HybridObject } from 'nitro-core'

export * from '#nitro/OfflineFiles'

export interface FileInfo {
  exists: boolean
  isDirectory: boolean
  size: number
  modificationTime: number
}

@iOS({ language: 'swift', implementation: { className: 'HybridOfflineFiles' } })
@Android({ language: 'kotlin', implementation: { className: 'HybridOfflineFiles' } })
export declare class OfflineFiles extends HybridObject {
  static readonly documentDirectory: string
  static readonly cacheDirectory: string
  static info(path: string): Promise<FileInfo>
  static list(path: string): Promise<string[]>
  static mkdir(path: string, intermediates: boolean): Promise<void>
  static read(path: string, offset?: number, length?: number): Promise<ArrayBuffer>
  static readSync(path: string, offset: number, length: number): ArrayBuffer
  static write(path: string, bytes: ArrayBuffer, append: boolean): Promise<void>
  static remove(path: string, idempotent: boolean): Promise<void>
  static move(from: string, to: string): Promise<void>
  static copy(from: string, to: string): Promise<void>
  static gunzip(from: string, to: string): Promise<boolean>
}
