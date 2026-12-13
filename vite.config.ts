import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

const env = { ...loadEnv('', process.cwd(), 'AXIOM_'), ...process.env };
const apiPort = Number(env.AXIOM_PORT ?? 4317);
const webPort = Number(env.AXIOM_WEB_PORT ?? 5173);

export default defineConfig({
  root: 'web',
  plugins: [react()],
  server: { port: webPort, host: '127.0.0.1', proxy: { '/api': { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false } } },
  build: { outDir: '../dist', emptyOutDir: true },
});
