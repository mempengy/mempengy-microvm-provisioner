import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const [image, outputDirectory] = process.argv.slice(2);
if (!image || !/^[a-z0-9][a-z0-9._/-]*(?::[0-9]+)?(?:\/[a-z0-9._/-]+)?@sha256:[a-f0-9]{64}$/.test(image) || !outputDirectory) {
  throw new Error('Provide a lowercase container image reference pinned by sha256 digest and an output directory.');
}
const output = resolve(outputDirectory);
await mkdir(output, { recursive: true });
const template = await readFile(new URL('../image/Dockerfile.template', import.meta.url), 'utf8');
await writeFile(resolve(output, 'Dockerfile'), template.replace('__MEMPENGY_IMAGE__', image));
await copyFile(new URL('../image/bootstrap.mjs', import.meta.url), resolve(output, 'bootstrap.mjs'));
