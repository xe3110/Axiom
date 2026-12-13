#!/usr/bin/env node
// Launcher for the `axiom` CLI: registers the TypeScript loader, then runs cli/axiom.ts.
import { register } from 'tsx/esm/api';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

process.env.AXIOM_ROOT ??= resolve(dirname(fileURLToPath(import.meta.url)), '..');
register();
await import('../cli/axiom.ts');
