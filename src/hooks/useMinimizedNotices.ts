import { useAtom } from 'jotai';
import { minimizedNoticesAtom } from '@/hooks/browserLayout';

/**
 * Remembers in this browser that the user minimized the notices of a place, such as one stack.
 * A problem that was not there at that moment opens them again. A solved one does not.
 */
export function useMinimizedNotices(place: string, problems: string[]) {
  const [minimizedNotices, setMinimizedNotices] = useAtom(minimizedNoticesAtom);
  const minimizedProblems = (minimizedNotices[place] ?? '').split('\n');
  return {
    minimized: problems.every((problem) => minimizedProblems.includes(problem)),
    setMinimized: (minimized: boolean) => setMinimizedNotices((prev) => ({ ...prev, [place]: minimized ? problems.join('\n') : '' })),
  };
}
