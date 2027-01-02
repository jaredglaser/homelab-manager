/** An `[epoch ms, value]` pair. A null value ends the line, and the next number starts a new one. */
export type ChartPoint = [number, number | null];

/**
 * A replaced container can go unmeasured for over a minute, because the agent looks for new containers
 * only once a minute. A silence no longer than this is therefore drawn as an unbroken line.
 */
const LONGEST_NORMAL_SILENCE_MS = 90_000;

/** The server groups rows into time steps of one fixed length, so the closest two rows are one step apart. */
function stepBetween(rows: { time: number }[]): number {
  let step = Infinity;
  for (let i = 1; i < rows.length; i++) {
    const distance = rows[i].time - rows[i - 1].time;
    if (distance > 0 && distance < step) step = distance;
  }
  return step;
}

/** Turns history rows, oldest first, into the points of one metric's line, broken where nothing was measured. */
export function pointsWithGaps<Row extends { time: number }>(
  rows: Row[],
  extract: (row: Row) => number | null,
): ChartPoint[] {
  const step = stepBetween(rows);
  const lines: [number, number][][] = [];
  let previousTime = -Infinity;
  for (const row of rows) {
    const value = extract(row);
    if (value == null) continue;
    if (row.time - previousTime - step > LONGEST_NORMAL_SILENCE_MS || lines.length === 0) lines.push([]);
    lines[lines.length - 1].push([row.time, value]);
    previousTime = row.time;
  }

  return lines.flatMap((line, i) => {
    const points: ChartPoint[] = line;
    const [lastTime, lastValue] = line[line.length - 1];
    // A line needs two points, so a lone measurement is drawn over the whole step it stands for.
    if (line.length === 1 && Number.isFinite(step)) points.push([lastTime + step, lastValue]);
    // One null per step: the small preview in the range slider reads only every few points and would miss a single null.
    const nextLine = lines.at(i + 1);
    if (nextLine) {
      for (let time = lastTime + step; time < nextLine[0][0]; time += step) points.push([time, null]);
    }
    return points;
  });
}
