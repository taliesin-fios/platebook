// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

/**
 * Builds the installable, offline-capable app (no extra dependencies):
 * - `/manifest.webmanifest` from `manifest.ts` (served in dev too);
 * - `/sw.js` from `src/sw/sw.ts`, with the list of this build's files to
 *   cache and a version that changes whenever any of them does.
 */
import type { Plugin } from 'vite';
import { ICONS, MANIFEST_PATH, buildManifest } from './manifest';

const SW_ENTRY = '/src/sw/sw.ts';
const SW_FILE = 'sw.js';
/** Home-screen icon on iPhone and iPad (`<link rel="apple-touch-icon">` in index.html). */
export const APPLE_TOUCH_ICON = '/icons/apple-touch-icon.png';
/** Public files cached with the build (og-image.png is only for link previews). */
const PUBLIC_FILES = [...ICONS.map(i => i.src), APPLE_TOUCH_ICON];

/** The public website's pictures and font (`src/site/`): no use to a signed-in chef offline. */
const SITE_ONLY = /\.(?:webp|woff2)$/;

/** FNV-1a: a short, stable hash of the build's file list (names are content-hashed already). */
export function buildVersion(parts: readonly string[]): string {
  let h = 0x811c9dc5;
  for (const ch of parts.join('\n')) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** The URLs the service worker caches, from the build's output file names. */
export function precacheList(bundleFiles: readonly string[]): string[] {
  const built = bundleFiles.filter(f => f !== SW_FILE && !f.endsWith('.map') && !f.startsWith('.vite/') && !SITE_ONLY.test(f));
  return [...new Set([...built.map(f => `/${f}`), MANIFEST_PATH, ...PUBLIC_FILES])].sort();
}

export default function pwaPlugin(): Plugin[] {
  const manifestJson = () => `${JSON.stringify(buildManifest(), null, 2)}\n`;
  return [
    {
      name: 'menustead-pwa-dev',
      apply: 'serve',
      configureServer(server) {
        server.middlewares.use(MANIFEST_PATH, (_req, res) => {
          res.setHeader('Content-Type', 'application/manifest+json');
          res.end(manifestJson());
        });
      },
    },
    {
      name: 'menustead-pwa-build',
      apply: 'build',
      // After Vite's own HTML plugin, so index.html is in the bundle.
      enforce: 'post',
      buildStart() {
        this.emitFile({ type: 'chunk', id: SW_ENTRY, fileName: SW_FILE });
        this.emitFile({ type: 'asset', fileName: MANIFEST_PATH.slice(1), source: manifestJson() });
      },
      generateBundle(_options, bundle) {
        const sw = bundle[SW_FILE];
        if (!sw || sw.type !== 'chunk') this.error(`${SW_FILE} was not built`);
        if (sw.imports.length || sw.dynamicImports.length) {
          this.error(`${SW_FILE} must be one self-contained script; it imports ${[...sw.imports, ...sw.dynamicImports].join(', ')}`);
        }
        const files = precacheList(Object.keys(bundle));
        const index = bundle['index.html'];
        const indexSource = index && index.type === 'asset' ? String(index.source) : '';
        const version = buildVersion([...files, indexSource, manifestJson()]);
        for (const placeholder of ['__MENUSTEAD_PRECACHE__', '__MENUSTEAD_SW_VERSION__']) {
          if (!sw.code.includes(placeholder)) this.error(`${SW_FILE}: ${placeholder} not found`);
        }
        sw.code = sw.code
          .replaceAll('__MENUSTEAD_PRECACHE__', JSON.stringify(files))
          .replaceAll('__MENUSTEAD_SW_VERSION__', JSON.stringify(version));
      },
    },
  ];
}
