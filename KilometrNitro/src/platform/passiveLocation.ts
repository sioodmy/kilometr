export * from './location';
// Wspólne serwisy mogą odczytać zgodę. Dialog otwierają akcje użytkownika w Nitro.
export { getForegroundPermissionsAsync as requestForegroundPermissionsAsync } from './location';
