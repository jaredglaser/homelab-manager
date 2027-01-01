import { describe, it, expect } from 'bun:test';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import { setupUser } from '@/lib/test/user-event';
import { SearchInput } from '../search-input';

function Page() {
  const [text, setText] = useState('');
  return <SearchInput placeholder="Search containers" value={text} onValueChange={setText} />;
}

const box = () => screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search containers' });

describe('SearchInput', () => {
  it('Escape clears the text and keeps the focus', async () => {
    const user = setupUser();
    render(<Page />);
    await user.type(box(), 'plex');
    expect(box().value).toBe('plex');
    await user.keyboard('{Escape}');
    expect(box().value).toBe('');
    expect(document.activeElement).toBe(box());
  });

  it('the clear button shows only with text, and gives the focus back to the box', async () => {
    const user = setupUser();
    render(<Page />);
    expect(screen.queryByRole('button')).toBeNull();
    await user.type(box(), 'plex');
    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(box().value).toBe('');
    expect(document.activeElement).toBe(box());
  });
});
