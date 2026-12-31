import { useAtom } from 'jotai';
import { minimizedNoticesAtom } from '@/hooks/browserLayout';

export interface MinimizedNotice {
  minimized: boolean;
  setMinimized: (minimized: boolean) => void;
}

/**
 * Remembers in this browser that the user minimized a notice.
 * `id` names the place, such as one stack. `problem` names what is wrong there, so a different problem opens the notice again.
 */
export function useMinimizedNotice(id: string, problem: string): MinimizedNotice {
  const [minimizedNotices, setMinimizedNotices] = useAtom(minimizedNoticesAtom);
  return {
    minimized: minimizedNotices[id] === problem,
    setMinimized: (minimized) => setMinimizedNotices((prev) => ({ ...prev, [id]: minimized ? problem : '' })),
  };
}
