/*
 * Bundles the two scripts the extension needs and copies the static files.
 * The output directory (dist/) is the folder to load as an unpacked extension.
 */
import * as esbuild from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

const common = {
  bundle: true,
  target: ['chrome109'],
  loader: { '.glsl': 'text' },
  sourcemap: false,
  minifySyntax: true,
  logLevel: 'info',
};

await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });
await cp('extension', 'dist', { recursive: true });
await cp('THIRD_PARTY_NOTICES.md', 'dist/THIRD_PARTY_NOTICES.md');
await cp('LICENSE', 'dist/LICENSE');
await cp('README.md', 'dist/README.md');
await cp('docs', 'dist/docs', { recursive: true });

await Promise.all([
  esbuild.build({
    ...common,
    entryPoints: {
      content: 'src/content/main.js',
      background: 'src/background/main.js',
    },
    outdir: 'dist',
    format: 'iife',
  }),
  esbuild.build({
    ...common,
    entryPoints: { popup: 'src/popup/main.js' },
    outdir: 'dist',
    format: 'iife',
  }),
]);
