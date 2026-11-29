import os from 'node:os';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import basicSsl from '@vitejs/plugin-basic-ssl';

/** Local network addresses a phone on the same Wi-Fi can reach (virtual adapters skipped). */
function lanAddresses(): string[] {
  const virtual = /vethernet|virtualbox|vmware|hyper-v|wsl|docker|loopback|vbox/i;
  const all = Object.entries(os.networkInterfaces()).flatMap(([name, list]) =>
    (list ?? []).filter((i) => i.family === 'IPv4' && !i.internal).map((i) => ({ name, address: i.address })),
  );
  const real = all.filter((i) => !virtual.test(i.name) && !i.address.startsWith('192.168.56.'));
  return (real.length ? real : all).map((i) => i.address);
}

/** Prints phone-testing instructions once the dev server is up. */
function phoneBanner(): Plugin {
  return {
    name: 'phone-banner',
    configureServer(server) {
      server.httpServer?.once('listening', () => {
        const addr = server.httpServer?.address();
        const port = typeof addr === 'object' && addr ? addr.port : 5173;
        const urls = lanAddresses().map((a) => `https://${a}:${port}`);
        const lines = [
          '',
          '  PHONE TESTING (same Wi-Fi as this computer)',
          '  -------------------------------------------',
          ...(urls.length ? urls.map((u) => `  Open on your phone:  ${u}`) : ['  No network address found. Is this computer on Wi-Fi?']),
          '  1. Your phone will warn the certificate is not trusted (it is self-signed).',
          '     Tap "Advanced" / "Show details", then continue to the site.',
          '  2. If the page never loads, allow Node.js through Windows Firewall (Private networks).',
          '  3. Allow microphone (in-app calls) and location (GPS) when the browser asks.',
          '  Anyone on this Wi-Fi can reach the sign-in page while this runs. Demo data only.',
          '',
        ];
        setTimeout(() => console.log(lines.join('\n')), 200);
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  // `vite --mode phone` (npm run dev:phone): HTTPS on the local network so a
  // phone can use the microphone and GPS, which browsers only allow over HTTPS.
  const phone = mode === 'phone';
  const port = 5173;
  return {
    plugins: [react(), ...(phone ? [basicSsl({ name: 'moonshot-dev' }), phoneBanner()] : [])],
    server: {
      host: phone ? '0.0.0.0' : '127.0.0.1',
      port,
      strictPort: true,
      proxy: {
        // The API stays bound to this computer only; the phone reaches it through this proxy.
        '/api': { target: 'http://127.0.0.1:4000', changeOrigin: false },
      },
    },
    build: {
      sourcemap: false,
    },
  };
});
