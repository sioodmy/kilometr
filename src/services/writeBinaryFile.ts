import { File } from 'expo-file-system';

export async function writeBinaryFile(uri: string, bytes: Uint8Array): Promise<void> {
  new File(uri).write(bytes);
}
