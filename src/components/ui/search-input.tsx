import { useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils/cn';

interface SearchInputProps {
  value: string;
  onValueChange: (value: string) => void;
  /** Also names the box for screen readers. */
  placeholder: string;
}

/**
 * Search box for a PageStatusBar. On a phone it is only an icon until it is tapped. Then it covers the whole bar.
 */
export function SearchInput({ value, onValueChange, placeholder }: Readonly<SearchInputProps>) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const inUse = focused || value !== '';

  return (
    <div className="h-8 w-64 shrink-0 max-sm:size-9">
      <div className={cn('size-full', inUse && 'max-sm:absolute max-sm:inset-0 max-sm:z-10 max-sm:flex max-sm:items-center max-sm:bg-background max-sm:px-4')}>
        <div className="relative h-full w-full max-sm:h-9">
          <Search size={16} className="absolute left-2.5 top-1/2 -translate-y-1/2 opacity-60 pointer-events-none" />
          {/* iOS zooms the page when a field with text below 16 px gets the focus. */}
          <Input
            ref={inputRef}
            type="search"
            aria-label={placeholder}
            placeholder={placeholder}
            value={value}
            onChange={(e) => onValueChange(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') onValueChange(''); }}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            className={cn(
              'h-full px-8 pointer-coarse:text-base [&::-webkit-search-cancel-button]:hidden',
              !inUse && 'max-sm:px-0 max-sm:placeholder:text-transparent',
            )}
          />
          {value && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Clear search"
              onClick={() => { onValueChange(''); inputRef.current?.focus(); }}
              className="absolute right-0.5 top-1/2 -translate-y-1/2"
            >
              <X size={14} />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
