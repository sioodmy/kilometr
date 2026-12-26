import { WilgaTts } from 'app-wilgatts';
import { installNativeWilgaTts } from '../../../src/services/bikeNavigation/wilgaVoiceEngine';

export function registerWilgaTts(): void {
  installNativeWilgaTts({
    getStatus: () => WilgaTts.getStatus(),
    sha256: (path) => WilgaTts.sha256(path),
    initialize: (modelPath, frontendWasmPath) => WilgaTts.initialize(modelPath, frontendWasmPath),
    prewarm: (key, text, speed) => WilgaTts.prewarm(key, text, speed),
    speak: (key, text, speed, interrupt) => WilgaTts.speak(key, text, speed, interrupt),
    isCached: (key) => WilgaTts.isCached(key),
    stop: () => WilgaTts.stop(),
    clearCache: () => WilgaTts.clearCache(),
  });
}
