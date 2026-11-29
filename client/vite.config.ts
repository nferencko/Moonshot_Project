import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

// A locally trusted certificate (made with mkcert, see README) lets phones
// register the service worker and push notifications. Without one we fall
// back to a self-signed certificate: the app works, push does not.
const certDir = path.resolve(__dirname, '.certs');
const trustedCert =
  fs.existsSync(path.join(certDir, 'cert.pem')) && fs.existsSync(path.join(certDir, 'key.pem'))
    ? { cert: fs.readFileSync(path.join(certDir, 'cert.pem')), key: fs.readFileSync(path.join(certDir, 'key.pem')) }
    : null;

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
          ...(trustedCert
            ? ['  1. Using your trusted certificate from client/.certs: install app + notifications will work.']
            : [
                '  1. Self-signed certificate: tap "Advanced" / "Show details" and continue.',
                '     Install-to-home-screen and push notifications need a trusted certificate:',
                '     see "Notifications on your phone" in the README.',
              ]),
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
    plugins: [react(), ...(phone ? [...(trustedCert ? [] : [basicSsl({ name: 'moonshot-dev' })]), phoneBanner()] : [])],
    server: {
      host: phone ? '0.0.0.0' : '127.0.0.1',
      ...(phone && trustedCert ? { https: trustedCert } : {}),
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
