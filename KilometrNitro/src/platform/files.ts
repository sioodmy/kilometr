import { OfflineFiles } from 'app-offlinefiles';
import { strFromU8, strToU8 } from 'fflate';

export const documentDirectory = OfflineFiles.documentDirectory;
export const cacheDirectory = OfflineFiles.cacheDirectory;

export const EncodingType = { UTF8: 'utf8', Base64: 'base64' } as const;
type Encoding = (typeof EncodingType)[keyof typeof EncodingType];
type FilePair = { from: string; to: string };

export const getInfoAsync = (path: string) => OfflineFiles.info(path);
export const readDirectoryAsync = (path: string) => OfflineFiles.list(path);
export const makeDirectoryAsync = (path: string, options?: { intermediates?: boolean }) =>
  OfflineFiles.mkdir(path, options?.intermediates ?? false);
export const deleteAsync = (path: string, options?: { idempotent?: boolean }) =>
  OfflineFiles.remove(path, options?.idempotent ?? false);
export const moveAsync = ({ from, to }: FilePair) => OfflineFiles.move(from, to);
export const copyAsync = ({ from, to }: FilePair) => OfflineFiles.copy(from, to);

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeBase64(bytes: Uint8Array): string {
  const blocks: string[] = [];
  let block = '';
  for (let offset = 0; offset < bytes.length; offset += 3) {
    const value = (bytes[offset] << 16) | ((bytes[offset + 1] ?? 0) << 8) | (bytes[offset + 2] ?? 0);
    block += BASE64_ALPHABET[(value >> 18) & 63];
    block += BASE64_ALPHABET[(value >> 12) & 63];
    block += offset + 1 < bytes.length ? BASE64_ALPHABET[(value >> 6) & 63] : '=';
    block += offset + 2 < bytes.length ? BASE64_ALPHABET[value & 63] : '=';
    if (block.length >= 16_384) {
      blocks.push(block);
      block = '';
    }
  }
  blocks.push(block);
  return blocks.join('');
}

function decodeBase64(value: string): ArrayBuffer {
  const cleaned = value.replace(/\s+/g, '');
  const remainder = cleaned.length % 4;
  const text = !cleaned.endsWith('=') && remainder > 1 ? cleaned + '='.repeat(4 - remainder) : cleaned;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(text)) {
    throw new TypeError('Invalid Base64');
  }
  const bytes = new Uint8Array(text.length * 3 / 4 - (text.endsWith('==') ? 2 : Number(text.endsWith('='))));
  for (let offset = 0, index = 0; offset < text.length; offset += 4, index += 3) {
    const first = BASE64_ALPHABET.indexOf(text[offset]);
    const second = BASE64_ALPHABET.indexOf(text[offset + 1]);
    const third = Math.max(0, BASE64_ALPHABET.indexOf(text[offset + 2]));
    const fourth = Math.max(0, BASE64_ALPHABET.indexOf(text[offset + 3]));
    bytes[index] = (first << 2) | (second >> 4);
    if (index + 1 < bytes.length) bytes[index + 1] = (second << 4) | (third >> 2);
    if (index + 2 < bytes.length) bytes[index + 2] = (third << 6) | fourth;
  }
  return bytes.buffer;
}

export function asArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) return bytes.buffer;
  return Uint8Array.from(bytes).buffer;
}

export async function writeBinaryFile(uri: string, bytes: Uint8Array): Promise<void> {
  await OfflineFiles.write(uri, asArrayBuffer(bytes), false);
}

export function installBinaryGlobals(): void {
  globalThis.atob ??= (value) => strFromU8(new Uint8Array(decodeBase64(value)), true);
  globalThis.btoa ??= (value) => {
    if (/[\u0100-\uffff]/.test(value)) throw new TypeError('Invalid Base64 input');
    return encodeBase64(strToU8(value, true));
  };
}
export async function readAsStringAsync(
  path: string, options?: { encoding?: Encoding; position?: number; length?: number },
): Promise<string> {
  const bytes = new Uint8Array(await OfflineFiles.read(path, options?.position, options?.length));
  return options?.encoding === EncodingType.Base64 ? encodeBase64(bytes) : strFromU8(bytes);
}

export async function writeAsStringAsync(
  path: string, value: string, options?: { encoding?: Encoding },
): Promise<void> {
  const bytes = options?.encoding === EncodingType.Base64 ? decodeBase64(value) : asArrayBuffer(strToU8(value));
  await OfflineFiles.write(path, bytes, false);
}

export type FileSystemDownloadResult = { uri: string; status: number; headers: Record<string, string> };
type DownloadOptions = { headers?: Record<string, string> };
type DownloadProgress = { totalBytesWritten: number; totalBytesExpectedToWrite: number };
const DOWNLOAD_WRITE_BYTES = 512 * 1024;
let downloadId = 0;

export function createDownloadResumable(
  url: string,
  uri: string,
  options?: DownloadOptions,
  progress?: (progress: DownloadProgress) => void,
) {
  const controller = new AbortController();
  const temporary = `${uri}.download-${Date.now()}-${++downloadId}`;
  let download: Promise<FileSystemDownloadResult> | undefined;
  async function run(): Promise<FileSystemDownloadResult> {
    const response = await fetch(url, { headers: options?.headers, signal: controller.signal });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => { headers[name] = value; });
    const result = { uri, status: response.status, headers };
    if (!response.ok) {
      await response.body?.cancel();
      return result;
    }
    const reader = response.body?.getReader();
    const length = response.headers.get('content-length');
    const total = length === null ? -1 : Number(length);
    let written = 0;
    const buffer = new Uint8Array(DOWNLOAD_WRITE_BYTES);
    let buffered = 0;
    async function flush(bytes: Uint8Array) {
      await OfflineFiles.write(temporary, asArrayBuffer(bytes), written > 0);
      written += bytes.byteLength;
      progress?.({ totalBytesWritten: written, totalBytesExpectedToWrite: total });
    }
    try {
      if (reader) {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          let offset = 0;
          while (offset < chunk.value.byteLength) {
            const size = Math.min(buffer.length - buffered, chunk.value.byteLength - offset);
            buffer.set(chunk.value.subarray(offset, offset + size), buffered);
            buffered += size;
            offset += size;
            if (buffered === buffer.length) {
              await flush(buffer);
              buffered = 0;
            }
          }
        }
      }
      if (controller.signal.aborted) throw new Error('Download cancelled');
      if (buffered || !written) await flush(buffer.subarray(0, buffered));
      if (controller.signal.aborted) throw new Error('Download cancelled');
      await OfflineFiles.move(temporary, uri);
      return result;
    } catch (error) {
      await reader?.cancel().catch(() => undefined);
      await OfflineFiles.remove(temporary, true).catch(() => undefined);
      throw error;
    } finally {
      reader?.releaseLock();
    }
  }
  return {
    downloadAsync: () => (download ??= run()),
    async cancelAsync() {
      controller.abort();
      await download?.catch(() => undefined);
    },
  };
}

export function downloadAsync(url: string, uri: string, options?: DownloadOptions) {
  return createDownloadResumable(url, uri, options).downloadAsync();
}
