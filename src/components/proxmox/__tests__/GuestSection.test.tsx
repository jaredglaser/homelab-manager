import { describe, it, expect } from 'bun:test';
import { render, screen } from '@testing-library/react';
import { GuestSection } from '../GuestSection';
import type { GuestRow } from '@/types/proxmox';

function makeGuest(host: string, name: string): GuestRow {
  return {
    host,
    node: 'pve1',
    vmid: 100,
    name,
    status: 'running',
    cpu: 0,
    cpus: 2,
    mem: 0,
    maxmem: 0,
    netInBytesPerSec: null,
    netOutBytesPerSec: null,
    diskReadBytesPerSec: null,
    diskWriteBytesPerSec: null,
  };
}

function renderSection(guests: GuestRow[]) {
  return (
    <GuestSection
      label="Virtual machines"
      guests={guests}
      expanded
      onToggle={() => {}}
      showSparklines={false}
      useAbbreviatedUnits={false}
    />
  );
}

describe('GuestSection', () => {
  it('keys each row by cluster, so guest 100 of one cluster keeps its row when the other cluster drops out', () => {
    const alpha = makeGuest('alpha.lan', 'web-alpha');
    const beta = makeGuest('beta.lan', 'web-beta');
    const { rerender } = render(renderSection([alpha, beta]));
    expect(screen.getByText('web-alpha')).toBeTruthy();
    const betaName = screen.getByText('web-beta');

    rerender(renderSection([beta]));

    expect(screen.queryByText('web-alpha')).toBeNull();
    expect(betaName.isConnected).toBe(true);
    expect(betaName.textContent).toBe('web-beta');
  });
});
