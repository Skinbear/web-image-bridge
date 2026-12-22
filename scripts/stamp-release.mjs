import { fileURLToPath } from 'node:url';
import { stampRelease } from './lib/source.mjs';

stampRelease(fileURLToPath(new URL('..', import.meta.url)));
