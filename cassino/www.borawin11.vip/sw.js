// Minimal service worker for PWA install prompt
// This is required by some browsers to trigger beforeinstallprompt

self.addEventListener('install', (event) => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Undo what `public/swv2.js` turns on, because registering this script
      // is its kill switch.
      //
      // Navigation preload is a setting on the REGISTRATION, not on the worker
      // script. Both scripts share scope `/`, so swapping back to this one
      // UPDATES that registration rather than replacing its state — the preload
      // flag survives. Without this call, a brand rolled back off failover would
      // keep issuing a preload request for every navigation whose response
      // nothing ever reads, because the fetch listener below never touches
      // `event.preloadResponse`. The flag would outlive the feature indefinitely.
      //
      // A no-op for every brand that never had it on, which is most of them.
      if (self.registration.navigationPreload) {
        await self.registration.navigationPreload.disable().catch(() => {})
      }
      await clients.claim()
    })()
  )
})

self.addEventListener('fetch', () => {
  // No-op: satisfies PWA install requirement without intercepting requests
})
