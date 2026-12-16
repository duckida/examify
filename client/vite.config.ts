import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  // Always allow the deployed hostname; opt in to extra hostnames
  // (e.g. a tunnel) via VITE_ALLOWED_HOSTS=a,b.
  const env = loadEnv(mode, '.', 'VITE_');
  const envHosts = (env.VITE_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean);
  const allowedHosts = [
    'examify.nirvaan.hackclub.app',
    ...envHosts,
  ];

  return {
    plugins: [react()],
    server: {
      allowedHosts,
      port: 5173,
      proxy: {
        '/api': 'http://localhost:3001',
      },
    },
  };
});
