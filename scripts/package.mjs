/*
 * Creates artifacts/lite-upscale-<version>.zip from the already built dist/
 * folder. Uses the system `zip` command; `npm run package` runs the build
 * first.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

const manifest = JSON.parse(await readFile('dist/manifest.json', 'utf8'));
const name = `lite-upscale-${manifest.version}.zip`;
const target = path.resolve('artifacts', name);

await mkdir('artifacts', { recursive: true });
await rm(target, { force: true });

try {
  execFileSync('zip', ['-qr', target, '.'], { cwd: 'dist', stdio: 'inherit' });
} catch (error) {
  console.error('Could not create the ZIP archive. Is the `zip` command installed?');
  throw error;
}

console.log(`\nCreated ${target}`);
