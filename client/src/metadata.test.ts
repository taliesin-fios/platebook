// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

import { describe, expect, it } from 'vitest';

import html from '../index.html?raw';
import serverMeta from '../../server-rs/src/page_meta.rs?raw';
import calculator from './pages/CakePriceCalculator.tsx?raw';
import privacy from './pages/Privacy.tsx?raw';
import { DEFAULT_DESCRIPTION, DEFAULT_TITLE } from './hooks/usePageMeta';

const metaContent = (attribute: 'name' | 'property', value: string): string | undefined => {
  const escapedValue = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`<meta\\s+${attribute}="${escapedValue}"\\s+content="([^"]*)"\\s*/?>`, 'i'));
  return match?.[1]?.replaceAll('&amp;', '&');
};

describe('static page metadata', () => {
  it('describes Menustead accurately for search and social previews', () => {
    const description = metaContent('name', 'description');
    expect(description).toBeDefined();
    expect(description).toContain('private chefs and home bakers');
    expect(description).toContain('free cake price calculator');
    expect(description).not.toMatch(/hosted signup service/i);
  });

  it('provides Open Graph and Twitter metadata in the initial HTML', () => {
    expect(html).toMatch(/<meta\s+property="og:type"\s+content="website"\s*\/>/i);
    expect(metaContent('property', 'og:site_name')).toBe('Menustead');
    expect(metaContent('property', 'og:title')).toBe(DEFAULT_TITLE);
    expect(metaContent('name', 'twitter:card')).toBe('summary_large_image');
    expect(metaContent('property', 'og:image')).toBe('https://menustead.com/og-image.png');
    expect(metaContent('name', 'twitter:image')).toBe('https://menustead.com/og-image.png');
    expect(metaContent('name', 'twitter:title')).toBe(DEFAULT_TITLE);

    const description = metaContent('name', 'description');
    expect(metaContent('property', 'og:description')).toBe(description);
    expect(metaContent('name', 'twitter:description')).toBe(description);
  });

  it('keeps index.html, the client and the server on the same words', () => {
    // Rust continues a string over a line break with a backslash, TypeScript by joining with '+'.
    const rust = serverMeta.replace(/\\\n\s*/g, '');
    const ts = (source: string) => source.replace(/'\n\s*\+ '/g, '');
    const constant = (source: string, name: string) => new RegExp(`const ${name} = '([^']*)'`).exec(ts(source))?.[1];
    expect(html).toContain(`<title>${DEFAULT_TITLE}</title>`);
    expect(metaContent('name', 'description')).toBe(DEFAULT_DESCRIPTION);
    expect(rust).toContain(`title: "${DEFAULT_TITLE}"`);
    expect(rust).toContain(`description: "${DEFAULT_DESCRIPTION}"`);
    for (const source of [calculator, privacy]) {
      const description = constant(source, 'DESCRIPTION');
      expect(description).toBeTruthy();
      expect(rust).toContain(`description: "${description}"`);
    }
  });
});
