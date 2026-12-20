import { useEffect } from 'react';
import { useKilometrNavigation } from '../navigation';

export function useFocusEffect(effect: () => void | (() => void)) {
  const navigation = useKilometrNavigation();
  useEffect(() => {
    let focused = false;
    let cleanup: void | (() => void);
    function focus() {
      if (focused) return;
      focused = true;
      cleanup = effect();
    }
    function blur() {
      if (!focused) return;
      focused = false;
      cleanup?.();
      cleanup = undefined;
    }
    if (navigation.isFocused()) focus();
    const removeFocus = navigation.addListener('focus', focus);
    const removeBlur = navigation.addListener('blur', blur);
    return () => { blur(); removeFocus(); removeBlur(); };
  }, [effect, navigation]);
}
