// @vitest-environment jsdom
import { AppShell, THEME_STORAGE_KEY } from '@penguin/ui';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

afterEach(() => {
  cleanup();
});

describe('AppShell', () => {
  it('renders the app bar, the three panels and an honest empty state', () => {
    render(<AppShell />);

    expect(screen.getByText('PENGUIN AI')).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Sessions' })).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Foundation S1' })).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Engine host' })).toBeDefined();
    expect(screen.getByText('No sessions yet')).toBeDefined();
    expect(screen.getByText('not implemented in S1')).toBeDefined();
    expect(screen.getByText('Start it with: pnpm dev:server')).toBeDefined();
  });

  it('switches theme, updates the root attribute and stores the choice', () => {
    render(<AppShell />);

    const toggle = screen.getByRole('button', { name: 'Switch to dark theme' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(toggle);

    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');

    const nextToggle = screen.getByRole('button', { name: 'Switch to light theme' });
    expect(nextToggle.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(nextToggle);

    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
  });
});
