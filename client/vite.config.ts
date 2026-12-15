import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  // Opt in to extra hostnames (e.g. a tunnel) via VITE_ALLOWED_HOSTS=a,b.
  // Without it, Vite's safe default (localhost/LAN IPs only) applies.
  const env = loadEnv(mode, '.', 'VITE_');
  const allowedHosts = env.VITE_ALLOWED_HOSTS
    ?.split(',')
    .map((host) => host.trim())
    .filter(Boolean);

  return {
    plugins: [react()],
    server: {
      ...(allowedHosts && allowedHosts.length > 0 ? { allowedHosts } : {}),
      port: 5173,
      proxy: {
        '/api': 'http://localhost:3001',
      },
    },
  };
});
