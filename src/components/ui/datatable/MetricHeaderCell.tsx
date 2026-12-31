import { memo, type ReactNode } from 'react';
import { useSparklinesFit } from '@/components/ui/datatable/layout-context';
import { useGeneralSettings } from '@/hooks/useSettings';

/**
 * Column header that aligns with MetricCell's value portion.
 * Renders left-to-right: optional sparkline spacer, label, then a unit-width spacer.
 * The unit-width spacer mirrors MetricCell's unit span so column text aligns
 * even when abbreviated and full unit labels differ in width.
 */
export const MetricHeaderCell = memo(function MetricHeaderCell({ children }: { children: ReactNode }) {
  const { general } = useGeneralSettings();
  const { useAbbreviatedUnits, showSparklines } = general;
  const sparklinesVisible = useSparklinesFit() && showSparklines;
  const unitWidthClass = useAbbreviatedUnits ? 'w-10' : 'w-14';

  return (
    <div className="flex items-center gap-2">
      {sparklinesVisible && (
        <div className="shrink-0" style={{ width: 60 }} />
      )}
      <span className="shrink-0 font-semibold text-sm whitespace-nowrap">{children}</span>
      <span className={`${unitWidthClass} min-w-0`} />
    </div>
  );
});
