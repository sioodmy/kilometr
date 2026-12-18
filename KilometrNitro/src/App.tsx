import { useCallback, useEffect, useState } from 'react';
import { Linking } from 'nitro-links';
import {
  createStackNavigator,
  NavigationContainer,
  useNavigation,
  useRoute,
  type StackNavigationProp,
} from 'nitro-ui-navigation';
import { Text, View } from 'nitro-ui-renderer';
import { DEFAULT_CITY_ID } from '../../src/cities';
import { LANGUAGE_OPTIONS } from '../../src/i18n/locale';
import { PRIVACY_CONTACT_URL, PRIVACY_SECTIONS } from '../../src/privacy';
import { defaultScheme as scheme, type } from '../../src/theme/material';
import { DataSources } from './DataSources';
import { Action, Page } from './layout';
import { initializeLocale, selectLocale, useSelectedLocale, useStrings } from './locale';

type LinkError = { title: string; message: string };
type Routes = {
  Settings: undefined;
  AppSettings: undefined;
  DataSources: undefined;
  Privacy: undefined;
  LinkError: LinkError;
};

const Stack = createStackNavigator<Routes>();

function useSettingsNavigation() {
  return useNavigation<StackNavigationProp<Routes>>();
}

function useOpenLink() {
  const navigation = useSettingsNavigation();
  return useCallback((url: string, error: LinkError) => {
    void Linking.openURL(url).catch(() => navigation.navigate('LinkError', error));
  }, [navigation]);
}

function Settings() {
  const s = useStrings();
  const navigation = useSettingsNavigation();
  const setting = useSelectedLocale();
  const language = LANGUAGE_OPTIONS.find((option) => option.value === setting)?.label ?? 'langSystem';

  return (
    <Page>
      <Action title={s.settings.sectionApp} detail={s.settings[language]}
        onPress={() => navigation.push('AppSettings')} />
      <Action title={s.dataSources.title}
        detail={`${s.dataSources.menuDetail} · ${s.city.portal(DEFAULT_CITY_ID)}`}
        onPress={() => navigation.push('DataSources')} />
      <Action title={s.landing.privacy.linkLabel} detail={s.landing.privacy.locationTitle}
        onPress={() => navigation.push('Privacy')} />
    </Page>
  );
}

function AppSettings() {
  const s = useStrings();
  const setting = useSelectedLocale();
  return (
    <Page>
      <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>{s.settings.langTitle}</Text>
      <View layout={{ gap: 8 }}>
        {LANGUAGE_OPTIONS.map((option) => (
          <Action
            key={option.value}
            title={s.settings[option.label]}
            selected={option.value === setting}
            onPress={() => {
              if (option.value !== setting) void selectLocale(option.value);
            }}
          />
        ))}
      </View>
    </Page>
  );
}

function Privacy() {
  const privacy = useStrings().landing.privacy;
  const openLink = useOpenLink();
  return (
    <Page>
      <Text fontSize={32} lineHeight={40} fontWeight="semibold" color={scheme.onSurface}>
        {privacy.title}
      </Text>
      <Text fontSize={16} lineHeight={26} color={scheme.onSurfaceVariant}>{privacy.intro}</Text>
      {PRIVACY_SECTIONS.map((section) => (
        <View key={section} layout={{ gap: 12, marginTop: 12 }}>
          <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>
            {privacy[`${section}Title`]}
          </Text>
          <Text fontSize={16} lineHeight={26} color={scheme.onSurfaceVariant}>
            {privacy[`${section}Body`]}
          </Text>
        </View>
      ))}
      <Action title={privacy.contact} onPress={() => openLink(PRIVACY_CONTACT_URL, {
        title: privacy.linkLabel,
        message: privacy.linkError,
      })} />
    </Page>
  );
}

function Sources() {
  const d = useStrings().dataSources;
  const openLink = useOpenLink();
  const open = useCallback((url: string) => {
    openLink(url, { title: d.openErrorTitle, message: d.openErrorBody });
  }, [d, openLink]);
  return <DataSources cityId={DEFAULT_CITY_ID} onOpen={open} />;
}

function LinkErrorScreen() {
  const { params } = useRoute();
  const { title, message } = params as LinkError;
  const navigation = useSettingsNavigation();
  const s = useStrings();
  return (
    <Page>
      <Text fontSize={type.titleLarge.fontSize} color={scheme.onSurface}>{title}</Text>
      <Text fontSize={type.bodyLarge.fontSize} color={scheme.onSurfaceVariant}>{message}</Text>
      <Action title={s.common.close} onPress={navigation.goBack} />
    </Page>
  );
}

export function App() {
  const [ready, setReady] = useState(false);
  const s = useStrings();

  useEffect(() => {
    let active = true;
    void initializeLocale()
      .catch((error: unknown) => console.error(error))
      .finally(() => {
        if (active) setReady(true);
      });
    return () => { active = false; };
  }, []);

  if (!ready) return <View layout={{ flex: 1 }} style={{ background: scheme.surface }} />;
  return (
    <NavigationContainer>
      <Stack.Navigator initialRouteName="Settings">
        <Stack.Screen name="Settings" component={Settings} options={{ title: s.settings.title }} />
        <Stack.Screen name="AppSettings" component={AppSettings} options={{ title: s.settings.sectionApp }} />
        <Stack.Screen name="DataSources" component={Sources} options={{ title: s.dataSources.title }} />
        <Stack.Screen name="Privacy" component={Privacy} options={{ title: s.landing.privacy.linkLabel }} />
        <Stack.Screen name="LinkError" component={LinkErrorScreen}
          options={{ headerShown: false, presentation: 'modal' }} />
      </Stack.Navigator>
    </NavigationContainer>
  );
}
