import { useEffect, type RefObject } from 'react';
import type { editor } from 'monaco-editor';

const SMALLEST_TEXT_HEIGHT = 400;

/**
 * For an editor on a page that scrolls around it: the box is as tall as the text, so the browser scrolls through the text by scrolling the page.
 * The editor itself is only as tall as the page and sticks to its top, because Monaco gets slow to type in when it draws every line of a long file.
 */
export function useEditorScrollsPage(
  instance: editor.IStandaloneCodeEditor | null,
  pageRef: RefObject<HTMLElement | null>,
  boxRef: RefObject<HTMLElement | null>,
  enabled: boolean,
) {
  useEffect(() => {
    const page = pageRef.current;
    const box = boxRef.current;
    if (!enabled || !instance || !page || !box) return;
    const container = instance.getContainerDomNode();

    const setHeights = () => {
      const text = Math.max(SMALLEST_TEXT_HEIGHT, instance.getContentHeight());
      const drawn = text === SMALLEST_TEXT_HEIGHT ? text : Math.min(text, page.clientHeight);
      box.style.setProperty('--text-height', `${text}px`);
      box.style.setProperty('--drawn-height', `${drawn}px`);
    };
    const hiddenAbove = () => container.getBoundingClientRect().top - box.getBoundingClientRect().top;
    const followPage = () => { instance.setScrollTop(hiddenAbove()); };
    const followEditor = (scrollTop: number) => {
      if (Math.abs(scrollTop - hiddenAbove()) < 1) return;
      page.scrollTop += box.getBoundingClientRect().top - page.getBoundingClientRect().top + scrollTop;
    };

    // A tablet held sideways gets here when its keyboard opens. Until then the editor scrolled by itself, and the page has to show the same lines.
    const scrolledBefore = instance.getScrollTop();
    setHeights();
    instance.layout();
    followEditor(scrolledBefore);
    followPage();

    // Monaco listens for touches on the document and cancels the browser's scrolling there.
    const keepFromMonaco = (event: TouchEvent) => { event.stopPropagation(); };

    let withMouse = true;
    const rememberPointer = (event: PointerEvent) => { withMouse = event.pointerType === 'mouse'; };

    const focusClickedLine = (event: MouseEvent) => {
      if (!withMouse) {
        // The browser sends a mousedown after a tap. Monaco would take it for the start of a mouse selection and select text during the next swipe.
        event.preventDefault();
        event.stopPropagation();
        const position = instance.getTargetAtClientPoint(event.clientX, event.clientY)?.position;
        const word = event.detail === 2 && position ? instance.getModel()?.getWordAtPosition(position) : null;
        if (position && word) {
          const { lineNumber } = position;
          instance.setSelection({ startLineNumber: lineNumber, startColumn: word.startColumn, endLineNumber: lineNumber, endColumn: word.endColumn });
        } else if (position) {
          instance.setPosition(position);
        }
      }
      // The browser scrolls to the old cursor when the editor gets the focus. Monaco reads the clicked line after that and would pick another one.
      const { scrollTop } = page;
      instance.focus();
      page.scrollTop = scrollTop;
    };

    let frame = 0;
    const showCursor = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const position = instance.getPosition();
        if (position) instance.revealPosition(position);
        // Monaco draws in its own animation frame. Its reveal ignores the toolbar and the buttons in front of the text, which the page's scroll padding covers.
        frame = requestAnimationFrame(() => container.querySelector('.cursor')?.scrollIntoView({ block: 'nearest' }));
      });
    };

    if (instance.hasTextFocus()) showCursor();

    let pageHeight = page.clientHeight;
    const pageResized = new ResizeObserver(() => {
      setHeights();
      instance.layout();
      followPage();
      if (page.clientHeight < pageHeight && instance.hasTextFocus()) showCursor();
      pageHeight = page.clientHeight;
    });
    pageResized.observe(page);

    const listeners = new AbortController();
    const { signal } = listeners;
    page.addEventListener('scroll', followPage, { signal, passive: true });
    container.addEventListener('touchstart', keepFromMonaco, { signal, passive: true });
    container.addEventListener('touchmove', keepFromMonaco, { signal, passive: true });
    container.addEventListener('touchend', keepFromMonaco, { signal, passive: true });
    container.addEventListener('pointerdown', rememberPointer, { signal, capture: true });
    container.addEventListener('mousedown', focusClickedLine, { signal, capture: true });
    const monacoListeners = [
      instance.onDidContentSizeChange(setHeights),
      instance.onDidScrollChange((scroll) => { if (scroll.scrollTopChanged) followEditor(scroll.scrollTop); }),
      instance.onDidChangeCursorPosition(() => { if (instance.hasTextFocus()) showCursor(); }),
    ];
    return () => {
      cancelAnimationFrame(frame);
      pageResized.disconnect();
      listeners.abort();
      monacoListeners.forEach((listener) => listener.dispose());
    };
  }, [instance, pageRef, boxRef, enabled]);
}
