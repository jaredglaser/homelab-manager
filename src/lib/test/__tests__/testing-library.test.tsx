import { describe, expect, it } from 'bun:test';
import { render, screen } from '@testing-library/react';

describe('a failed expect() on an element', () => {
  it('prints the HTML of the element, not the React tree behind it', () => {
    render(<button type="button">Save</button>);
    const button = screen.getByRole('button');

    expect(() => expect(button).toBeNull()).toThrow(
      'expect(received).toBeNull()\n\nReceived: <button\n  type="button"\n>\n  Save\n</button>\n',
    );
  });
});
