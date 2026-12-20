import type { getDocumentAsync } from 'expo-document-picker';

export const pickTicketDocument: typeof getDocumentAsync = (options) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const DocumentPicker = require('expo-document-picker') as typeof import('expo-document-picker');
  return DocumentPicker.getDocumentAsync(options);
};
