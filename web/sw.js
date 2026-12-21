// Service worker mínimo: hace el panel instalable. No cachea datos del panel,
// así que siempre se usan las respuestas del servidor.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
