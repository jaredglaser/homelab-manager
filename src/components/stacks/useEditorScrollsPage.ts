import { useEffect, type RefObject } from 'react';
import type { editor } from 'monaco-editor';

/**
 * For an editor as tall as its text, on a page that scrolls around it: swipes on the text scroll the page, and the page follows the cursor.
 * Monaco does neither, because it only knows its own scrolling. The event and class names below are Monaco's own.
 */
export function useEditorScrollsPage(instance: editor.IStandaloneCodeEditor | null, pageRef: RefObject<HTMLElement | null>, enabled: boolean) {
  useEffect(() => {
    const page = pageRef.current;
    if (!enabled || !instance || !page) return;
    const container = instance.getContainerDomNode();

    const scrollPage = (event: Event) => {
      if ('translationY' in event && typeof event.translationY === 'number') page.scrollBy(0, -event.translationY);
    };

    // Monaco focuses its input before it reads which line was tapped. That focus scrolls the page to the old cursor, so the tap would land on another line.
    const focusWithoutScrolling = () => {
      container.querySelector<HTMLElement>('.native-edit-context')?.focus({ preventScroll: true });
    };

    let frame = 0;
    const showCursor = () => {
      cancelAnimationFrame(frame);
      // Monaco moves its cursor element in its own animation frame, so this waits for the one after it.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => container.querySelector('.cursor')?.scrollIntoView({ block: 'nearest' }));
      });
    };

    let pageHeight = page.clientHeight;
    const keyboardOpened = new ResizeObserver(() => {
      if (page.clientHeight < pageHeight && instance.hasTextFocus()) showCursor();
      pageHeight = page.clientHeight;
    });
    keyboardOpened.observe(page);

    // Both gesture events don't bubble, so only a capturing listener sees them.
    container.addEventListener('-monaco-gesturechange', scrollPage, { capture: true });
    container.addEventListener('-monaco-gesturetap', focusWithoutScrolling, { capture: true });
    const monacoListeners = [
      instance.onDidChangeCursorPosition(() => { if (instance.hasTextFocus()) showCursor(); }),
      instance.onDidLayoutChange(() => { if (instance.hasTextFocus()) showCursor(); }),
    ];
    return () => {
      cancelAnimationFrame(frame);
      keyboardOpened.disconnect();
      container.removeEventListener('-monaco-gesturechange', scrollPage, { capture: true });
      container.removeEventListener('-monaco-gesturetap', focusWithoutScrolling, { capture: true });
      monacoListeners.forEach((listener) => listener.dispose());
    };
  }, [instance, pageRef, enabled]);
}
