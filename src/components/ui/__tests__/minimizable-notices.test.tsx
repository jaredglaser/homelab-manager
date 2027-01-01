import { describe, expect, it } from 'bun:test';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MinimizableNotices, NoticePanel, NoticeToggle, type Notice } from '@/components/ui/minimizable-notices';

const full: Notice = { problem: 'full', severity: 'warning', title: 'The disk is full.', shortTitle: 'Disk full', actions: <button type="button">Clean up</button> };
const broken: Notice = { problem: 'broken', severity: 'error', title: 'The disk is broken.', shortTitle: 'Disk broken' };
const old: Notice = { problem: 'old', severity: 'info', title: 'The disk is old.', shortTitle: 'Disk old' };

const page = (place: string, ...notices: Notice[]) => pageWith(place, notices);

const pageWith = (place: string, notices: Notice[] | undefined, undecided?: string[]) => (
  <MinimizableNotices place={place} notices={notices} undecided={undecided}>
    <NoticeToggle />
    <NoticePanel />
  </MinimizableNotices>
);

const toggle = () => screen.getByRole('button', { name: /^Disk/ });
const shown = () => screen.queryAllByRole('alert').map((alert) => alert.querySelector('[data-slot="alert-title"]')?.textContent);
const minimize = () => fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));

describe('MinimizableNotices', () => {
  it('minimizes to the short title in the header, which gets the focus and opens the notice again', () => {
    render(page('toggle', full));
    expect(shown()).toEqual([full.title]);
    expect(toggle().textContent).toBe('');
    minimize();
    expect(shown()).toEqual([]);
    expect(toggle().textContent).toBe(full.shortTitle);
    expect(document.activeElement).toBe(toggle());
    fireEvent.click(toggle());
    expect(shown()).toEqual([full.title]);
  });

  it('puts the most severe notice first, and the one button takes its look', () => {
    render(page('several', old, full, broken));
    expect(shown()).toEqual([broken.title, full.title, old.title]);
    minimize();
    expect(toggle().textContent).toBe(broken.shortTitle);
    expect(toggle().className).toContain('bg-destructive');
    expect(toggle().getAttribute('aria-label')).toBe([`${broken.shortTitle}.`, broken.title, full.title, old.title].join(' '));
  });

  it('stays minimized for that place until a new problem comes up, not when one is solved', () => {
    const { unmount } = render(page('kept', full, old));
    minimize();
    unmount();
    const { rerender } = render(page('kept', full, old));
    expect(shown()).toEqual([]);
    rerender(page('kept', old));
    expect(shown()).toEqual([]);
    rerender(page('elsewhere', old));
    expect(shown()).toEqual([old.title]);
    rerender(page('kept', old, broken));
    expect(shown()).toEqual([broken.title, old.title]);
  });

  it('opens for a problem that was solved and comes back, not for one that was only loading', () => {
    const { rerender } = render(page('back', full));
    minimize();
    rerender(pageWith('back', undefined));
    rerender(page('back', full));
    expect(shown()).toEqual([]);
    rerender(page('back'));
    rerender(page('back', full));
    expect(shown()).toEqual([full.title]);
  });

  it('keeps an undecided problem minimized, also when the others are minimized meanwhile, until it is decided', () => {
    const { rerender } = render(page('undecided', full, old));
    minimize();
    rerender(pageWith('undecided', [old, broken], ['fu']));
    minimize();
    rerender(page('undecided', full, old, broken));
    expect(shown()).toEqual([]);
    rerender(pageWith('undecided', [old], ['fu']));
    rerender(page('undecided', old));
    rerender(page('undecided', full, old));
    expect(shown()).toEqual([full.title, old.title]);
  });

  it('keeps what another tab minimized while this one has not seen the problem yet', () => {
    const { rerender } = render(page('tabs', full));
    minimize();
    const key = 'homelab-layout/v1/notices/minimized';
    const minimizedInOtherTab = localStorage.getItem(key)!;
    rerender(page('tabs'));
    expect(localStorage.getItem(key)).not.toBe(minimizedInOtherTab);
    act(() => {
      localStorage.setItem(key, minimizedInOtherTab);
      window.dispatchEvent(new StorageEvent('storage', { key }));
    });
    expect(localStorage.getItem(key)).toBe(minimizedInOtherTab);
    rerender(page('tabs', full));
    expect(shown()).toEqual([]);
  });

  it('opens when a problem gets more severe, not when it gets less severe', () => {
    const { rerender } = render(page('severity', full));
    minimize();
    rerender(page('severity', { ...full, severity: 'info' }));
    expect(shown()).toEqual([]);
    rerender(page('severity', { ...full, severity: 'error' }));
    expect(shown()).toEqual([full.title]);
  });

  it('shows nothing without a notice', () => {
    render(page('empty'));
    expect(screen.queryAllByRole('button')).toEqual([]);
  });

  it('names the mistake when a part stands outside', () => {
    expect(() => render(<NoticeToggle />)).toThrow('NoticeToggle and NoticePanel belong inside MinimizableNotices');
  });
});
