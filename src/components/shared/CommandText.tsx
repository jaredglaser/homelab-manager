import CopyButton from '@/components/settings/CopyButton'

/** Text between backticks renders as code, with its own copy button unless `copyable` is false. */
export function CommandText({ text, copyable = true }: { text: string; copyable?: boolean }) {
  const parts = text.split('`')
  return (
    <span>
      {parts.map((part, index) =>
        index % 2 === 0 ? (
          part
        ) : (
          <span key={index} className="inline-flex max-w-full items-center gap-0.5 align-middle">
            <code className="min-w-0 wrap-anywhere font-mono text-[0.95em] bg-level1 border border-border rounded px-1">{part}</code>
            {copyable && <CopyButton text={part} label={part} inline />}
          </span>
        ),
      )}
    </span>
  )
}
