import { OfflineFiles } from 'app-offlinefiles';

export const FileMode = { ReadOnly: 'read' } as const;

export class File {
  constructor(private readonly uri: string) {}

  open(_mode: 'read') {
    let offset = 0;
    let closed = false;
    return {
      readBytes: (length: number) => {
        if (closed) throw new Error('File is closed');
        const bytes = new Uint8Array(OfflineFiles.readSync(this.uri, offset, length));
        offset += bytes.length;
        return bytes;
      },
      close: () => { closed = true; },
    };
  }
}
