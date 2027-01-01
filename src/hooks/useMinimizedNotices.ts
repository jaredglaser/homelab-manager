import { useEffect } from 'react';
import { useAtom } from 'jotai';
import { minimizedNoticesAtom } from '@/hooks/browserLayout';

interface Problem {
  problem: string;
  /** 0 is the most severe. */
  rank: number;
}

const encode = (problems: Problem[]) => problems.map(({ problem, rank }) => `${rank} ${problem}`).join('\n');

const decode = (stored = ''): Problem[] => stored.split('\n').filter(Boolean).map((line) => {
  const space = line.indexOf(' ');
  return { rank: Number(line.slice(0, space)), problem: line.slice(space + 1) };
});

/**
 * Remembers in this browser that the user minimized the notices of a place, such as one stack, for as long as their problems go on.
 * A new or more severe problem opens them again. So does one that was solved and comes back.
 * `problems` is undefined while the page can't tell yet. An empty list would count as solved.
 * A problem whose name starts with one of `undecided` does not count as solved either.
 */
export function useMinimizedNotices(place: string, problems: Problem[] | undefined, undecided: string[] = []) {
  const [minimizedNotices, setMinimizedNotices] = useAtom(minimizedNoticesAtom);
  const save = (next: Problem[]) => setMinimizedNotices((prev) => ({ ...prev, [place]: encode(next) }));

  const remembered = decode(minimizedNotices[place]);
  const unsolved = remembered.filter((old) => {
    if (!problems || undecided.some((start) => old.problem.startsWith(start))) return true;
    return problems.some(({ problem }) => problem === old.problem);
  });
  const hasSolved = unsolved.length < remembered.length;
  useEffect(() => {
    if (hasSolved) save(unsolved);
    // Only when this page's own list changes. Another tab may have minimized a problem that this one
    // has not seen yet, and forgetting that problem here would open it again there.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [problems && encode(problems), JSON.stringify(undecided)]);

  return {
    minimized: (problems ?? []).every(({ problem, rank }) => remembered.some((old) => old.problem === problem && old.rank <= rank)),
    setMinimized: (minimized: boolean) => {
      const shown = problems ?? [];
      const hidden = unsolved.filter((old) => !shown.some(({ problem }) => problem === old.problem));
      save(minimized ? [...shown, ...hidden] : []);
    },
  };
}
