import { describe, it, expect } from 'bun:test';
import { renderHook } from '@testing-library/react';
import { useStackStatusContext } from '../stacks-context';

describe('stacks-context', () => {
  it('useStackStatusContext returns default empty values outside a provider', () => {
    const { result } = renderHook(() => useStackStatusContext());
    expect(result.current.statusMap.size).toBe(0);
    expect(result.current.deployVersion).toBe(0);
  });
});
