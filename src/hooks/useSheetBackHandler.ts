import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { BackHandler } from 'react-native';
import type BottomSheet from '@gorhom/bottom-sheet';

/**
 * Obsługuje systemowy gest wstecz dla arkuszy `@gorhom/bottom-sheet`:
 * pierwsze cofnięcie zamyka arkusz animacją, drugie (lub brak refa) domyka go natychmiast,
 * żeby gest wstecz nigdy nie był połykany.
 */
export function useSheetBackHandler(
  sheetRef: RefObject<BottomSheet | null>,
  onClose: () => void,
) {
  const closingRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (closingRef.current || !sheetRef.current) {
        onCloseRef.current();
        return true;
      }
      closingRef.current = true;
      sheetRef.current.close();
      return true;
    });
    return () => sub.remove();
  }, [sheetRef]);

  const onSheetChange = useCallback((index: number) => {
    if (index >= 0) {
      closingRef.current = false;
    }
  }, []);

  return { onSheetChange };
}
