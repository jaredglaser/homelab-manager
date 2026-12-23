import { createContext, useContext } from 'react';
import type { StackStatusEntry } from '@/types/stacks';

/** Live container status + deploy change counter. Changes on every stream tick. */
export interface StackStatusContextValue {
  statusMap: Map<string, StackStatusEntry>;
  deployVersion: number;
}

export const StackStatusContext = createContext<StackStatusContextValue>({
  statusMap: new Map(),
  deployVersion: 0,
});

export function useStackStatusContext() {
  return useContext(StackStatusContext);
}
