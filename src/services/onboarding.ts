import { kvGet, kvSet } from './storage';

export const ONBOARDING_SEEN_KEY = 'kilometr.onboardingSeen.v1';

export async function hasSeenOnboarding(): Promise<boolean> {
  try {
    return (await kvGet(ONBOARDING_SEEN_KEY)) === '1';
  } catch {
    return false;
  }
}

export async function setOnboardingSeen(): Promise<void> {
  try {
    await kvSet(ONBOARDING_SEEN_KEY, '1');
  } catch {
    // flaga opcjonalna - najgorszy wypadek to powtórka onboardingu
  }
}
