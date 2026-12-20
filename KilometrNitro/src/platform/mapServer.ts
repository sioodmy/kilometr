import { TransitMap } from 'app-transitmap';

export async function startMapServer() {
  return (await TransitMap.startTileServer()) ?? null;
}

export const stopMapServer = () => TransitMap.stopTileServer();
