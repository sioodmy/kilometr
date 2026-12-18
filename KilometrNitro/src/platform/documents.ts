import { JourneyLinks } from 'app-journeylinks';

export async function getDocumentAsync(options: { type: string | string[] }) {
  const asset = await JourneyLinks.pickDocument(Array.isArray(options.type) ? options.type : [options.type]);
  return asset ? { canceled: false as const, assets: [asset] } : { canceled: true as const, assets: null };
}

export async function isAvailableAsync(): Promise<boolean> {
  return true;
}

export async function shareAsync(uri: string, options?: { mimeType?: string }): Promise<void> {
  await JourneyLinks.shareDocument(uri, options?.mimeType ?? 'application/octet-stream');
}
