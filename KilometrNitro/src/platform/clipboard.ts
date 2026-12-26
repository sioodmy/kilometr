import { JourneyLinks } from 'app-journeylinks';

export async function setStringAsync(value: string): Promise<boolean> {
  try {
    JourneyLinks.copy(value);
    return true;
  } catch {
    return false;
  }
}
