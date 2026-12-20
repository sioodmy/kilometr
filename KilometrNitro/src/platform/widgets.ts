import { TripRuntime } from 'app-tripruntime';

export function reloadWidgets(snapshot: string): Promise<boolean> {
  return TripRuntime.reloadWidgets(snapshot).catch(() => false);
}
