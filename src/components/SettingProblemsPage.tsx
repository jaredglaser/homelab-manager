import { CommandText } from '@/components/shared/CommandText';
import { SETTING_PROBLEMS_HEADING } from '@/lib/errors/setting-problem-copy';

/** Rendered on the server alone, so nothing in it can react to a click. */
export default function SettingProblemsPage({ problems }: { problems: string[] }) {
  return (
    <main className="flex items-center justify-center min-h-dvh p-4">
      <div className="flex flex-col gap-4 p-8 rounded-xl bg-card shadow-lg w-full max-w-xl">
        <h1 className="text-2xl font-semibold text-foreground">{SETTING_PROBLEMS_HEADING}</h1>
        {problems.map((problem) => (
          <p key={problem} className="text-muted-foreground leading-8 [&_code]:leading-6">
            <CommandText text={problem} copyable={false} />
          </p>
        ))}
      </div>
    </main>
  );
}
