// Entry for `import { createAxiom } from 'axiom/sdk'` from plain JavaScript: registers the TypeScript
// loader (tsx), then loads the SDK. TypeScript projects run through tsx can import sdk/index.ts directly.
import { register } from 'tsx/esm/api';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

process.env.AXIOM_ROOT ??= resolve(dirname(fileURLToPath(import.meta.url)), '..');
register();
const sdk = await import('./index.ts');
export const createAxiom = sdk.createAxiom;
export default sdk;
