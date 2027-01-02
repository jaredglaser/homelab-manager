import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { renderHook } from '@testing-library/react';
import { useKeyboardAttribute } from '@/hooks/useKeyboardAttribute';

const original = { matchMedia: window.matchMedia, visualViewport: window.visualViewport };
const root = document.documentElement;
const keyboard = () => ({ open: root.hasAttribute('data-keyboard-open'), height: root.style.getPropertyValue('--app-height') });
const CLOSED = { open: false, height: '' };

let viewport: EventTarget & { width: number; height: number; scale: number };
let field: HTMLInputElement;

function install({ touch, height = 800 }: { touch: boolean; height?: number }) {
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: () => ({ matches: touch }) });
  viewport = Object.assign(new EventTarget(), { width: 390, height, scale: 1 });
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: viewport });
  return renderHook(() => { useKeyboardAttribute(); });
}

function resize(size: Partial<{ width: number; height: number; scale: number }>) {
  Object.assign(viewport, size);
  viewport.dispatchEvent(new Event('resize'));
}

describe('useKeyboardAttribute', () => {
  beforeEach(() => {
    field = document.body.appendChild(document.createElement('input'));
  });

  afterEach(() => {
    field.remove();
    Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: original.matchMedia });
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: original.visualViewport });
  });

  it('gives the app the height above the keyboard until the keyboard closes', () => {
    install({ touch: true });
    field.focus();
    resize({ height: 460 });
    expect(keyboard()).toEqual({ open: true, height: '460px' });
    field.blur();
    resize({ height: 450 });
    expect(keyboard()).toEqual({ open: true, height: '450px' });
    resize({ height: 800 });
    expect(keyboard()).toEqual(CLOSED);
  });

  it('sees a text field that gets the focus after the page got lower, and undoes the push of the page', () => {
    const scrollTo = spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    install({ touch: true });
    resize({ height: 460 });
    expect(scrollTo).not.toHaveBeenCalled();
    field.focus();
    expect(keyboard()).toEqual({ open: true, height: '460px' });
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    scrollTo.mockRestore();
  });

  it('undoes a push that comes while the keyboard is open, except on a zoomed page', () => {
    const scrollTo = spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    install({ touch: true });
    const pushes = (size = {}) => {
      resize(size);
      scrollTo.mockClear();
      viewport.dispatchEvent(new Event('scroll'));
      return scrollTo.mock.calls.length;
    };
    expect(pushes()).toBe(0);
    field.focus();
    expect(pushes({ height: 460 })).toBe(1);
    expect(pushes({ width: 312, height: 368, scale: 1.25 })).toBe(0);
    expect(pushes({ width: 390, height: 800, scale: 1 })).toBe(0);
    scrollTo.mockRestore();
  });

  it('sees the keyboard when the browser zooms in on the field', () => {
    install({ touch: true });
    field.focus();
    resize({ width: 312, height: 368, scale: 1.25 });
    expect(keyboard()).toEqual({ open: true, height: '460px' });
  });

  it('keeps the keyboard open while the phone turns, there and back', () => {
    install({ touch: true });
    field.focus();
    resize({ height: 460 });
    resize({ width: 800, height: 170 });
    expect(keyboard()).toEqual({ open: true, height: '170px' });
    resize({ width: 390, height: 460 });
    expect(keyboard()).toEqual({ open: true, height: '460px' });
    resize({ height: 800 });
    expect(keyboard()).toEqual(CLOSED);
  });

  it('sees the keyboard close after the phone turned', () => {
    install({ touch: true });
    field.focus();
    resize({ height: 460 });
    resize({ width: 800, height: 170 });
    resize({ height: 330 });
    expect(keyboard()).toEqual(CLOSED);
  });

  it('sees the keyboard close during the turn', () => {
    install({ touch: true });
    field.focus();
    resize({ height: 460 });
    resize({ width: 800, height: 330 });
    expect(keyboard()).toEqual(CLOSED);
  });

  it('ignores the address bar, a turned phone and a window that shrinks without a text field', () => {
    install({ touch: true });
    resize({ height: 460 });
    expect(keyboard()).toEqual(CLOSED);
    resize({ height: 800 });
    field.focus();
    resize({ height: 720 });
    expect(keyboard()).toEqual(CLOSED);
    resize({ width: 800, height: 390 });
    expect(keyboard()).toEqual(CLOSED);
  });

  it('does nothing on a computer', () => {
    install({ touch: false });
    field.focus();
    resize({ height: 460 });
    expect(keyboard()).toEqual(CLOSED);
  });

  it('sees a keyboard that was open before, by the full height of the page below it', () => {
    Object.defineProperty(root, 'clientHeight', { configurable: true, value: 800 });
    field.focus();
    install({ touch: true, height: 460 });
    expect(keyboard()).toEqual({ open: true, height: '460px' });
    Reflect.deleteProperty(root, 'clientHeight');
  });

  it('stays on for the page when a dialog above it closes', () => {
    install({ touch: true });
    const dialog = renderHook(() => { useKeyboardAttribute(); });
    field.focus();
    resize({ height: 460 });
    dialog.unmount();
    expect(keyboard()).toEqual({ open: true, height: '460px' });
    resize({ height: 800 });
    expect(keyboard()).toEqual(CLOSED);
  });

  it('scrolls to the field being typed in, with its label and message, when it is in a dialog, and not when a button has the focus', () => {
    const body = document.body.appendChild(document.createElement('div'));
    body.dataset.slot = 'dialog-body';
    const wrapper = document.createElement('div');
    wrapper.dataset.slot = 'field';
    const button = document.createElement('button');
    wrapper.append(field);
    body.append(wrapper, button);
    const scrolledTo: string[] = [];
    spyOn(wrapper, 'scrollIntoView').mockImplementation(() => { scrolledTo.push('label and message'); });
    spyOn(field, 'scrollIntoView').mockImplementation(() => { scrolledTo.push('field'); });
    spyOn(button, 'scrollIntoView').mockImplementation(() => { scrolledTo.push('button'); });
    install({ touch: true });
    field.focus();
    expect(scrolledTo).toEqual([]);
    resize({ height: 460 });
    expect(scrolledTo).toEqual(['label and message', 'field']);
    button.focus();
    expect(scrolledTo).toEqual(['label and message', 'field']);
    body.remove();
  });

  it('cleans up when the page closes', () => {
    const { unmount } = install({ touch: true });
    field.focus();
    resize({ height: 460 });
    unmount();
    expect(keyboard()).toEqual(CLOSED);
    resize({ height: 450 });
    expect(keyboard()).toEqual(CLOSED);
  });
});
