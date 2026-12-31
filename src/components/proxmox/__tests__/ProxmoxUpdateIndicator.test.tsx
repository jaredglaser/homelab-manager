import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { act, cleanup, render } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { proxmoxLastUpdateAtom } from '@/hooks/settingsAtom';
import { installMotionClock } from '@/lib/test/motion-clock';
import { UpdateIndicator } from '../ProxmoxUpdateIndicator';

describe('UpdateIndicator', () => {
  let clock: ReturnType<typeof installMotionClock>;
  beforeEach(() => { clock = installMotionClock(); });
  afterEach(() => {
    cleanup();
    clock.restore();
  });

  it('pings once for each update', () => {
    const store = createStore();
    const { container } = render(<Provider store={store}><UpdateIndicator expectedInterval={10_000} /></Provider>);
    const ping = container.querySelector<HTMLElement>('[role=status] > :last-child')!;
    clock.step(2);
    expect(ping.style.opacity).toBe('');

    act(() => { store.set(proxmoxLastUpdateAtom, Date.now()); });
    clock.step(3);
    expect(Number(ping.style.opacity)).toBeGreaterThan(0);
    clock.step(20);
    expect(ping.style.opacity).toBe('0');
  });
});
