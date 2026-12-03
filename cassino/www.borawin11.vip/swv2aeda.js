// Service worker: PWA install prompt + domain failover.
//
// Registered INSTEAD OF public/sw.js, and only for brands with
// `domain_failover.enabled` (see app/[locale]/layout.tsx). A scope may have
// exactly one registration, so brands that have not opted in keep the plain
// no-op public/sw.js and are genuinely untouched by everything below — no
// interception, no worker-boot cost on their navigations.
//
// Switching a brand off re-registers public/sw.js, which replaces this script
// entirely. That, not a config message, is the kill switch.
//
// Design: docs/briefs/21com-domain-failover.md
// The resolution logic mirrors utils/domain-failover.ts, which holds the Vitest
// suite that is the behavioural contract for both. A classic worker cannot
// import app TypeScript, so the two are kept deliberately small and identical.

const NAVIGATION_TIMEOUT_MS = 5000
const LOOKUP_TIMEOUT_MS = 3000
// Mirrors PROBE_LEAD_MS in utils/domain-failover.ts: how long before the deadline
// the self-probe starts, so its answer is ready the moment the deadline fires.
const PROBE_LEAD_MS = 3000

self.addEventListener('install', () => self.skipWaiting())

self.addEventListener('activate', (event) =>
  event.waitUntil(
    (async () => {
      // Navigation preload is what keeps this worker OFF the critical path.
      //
      // The plain `public/sw.js` has an EMPTY fetch listener, which browsers
      // detect so they can skip starting the worker at all. This script cannot
      // be empty — it has to see the navigation to know it failed — so without
      // preload every navigation would wait for a worker wake-up first (tens to
      // hundreds of ms on mobile). With it, the browser fires the network
      // request in parallel with that wake-up and hands us the result, so the
      // request is already in flight by the time our handler runs.
      if (self.registration.navigationPreload) {
        await self.registration.navigationPreload.enable().catch(() => {})
      }
      await clients.claim()
    })()
  )
)

// ── config ──────────────────────────────────────────────────────────────────
//
// The brand's config arrives in this script's OWN URL, put there by the page that
// registers it (app/[locale]/layout.tsx). Two of its fields cannot be derived
// here and must be supplied: `activegoKey`, because `location.hostname` is
// usually a rotated mirror that is NOT a key in activego's list — so it fails to
// resolve exactly when it is needed — and `country`, because a worker has no geo
// of its own.
//
// In the URL rather than a postMessage into IndexedDB, for three reasons:
//
//  - `self.location` is readable SYNCHRONOUSLY and always, including with the
//    origin already unreachable, which is the only situation this runs in. No
//    async read, and no read-failure branch to get wrong.
//  - There is no delivery step left that can miss. A posted seed could land on
//    the PREVIOUS worker — /sw.js has no message listener and drops it silently —
//    which cost a device its arming for an entire page load and needed a
//    three-step retry ladder in the page to work around.
//  - The script URL is part of the registration's identity, so a config change
//    triggers a worker update on its own, with no second propagation path.
//
// The kill switch is unchanged and is still not config: the page re-registers
// /sw.js, which replaces this script entirely.
const CONFIG = (() => {
  try {
    const raw = new URL(self.location.href).searchParams.get('cfg')
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    // A malformed payload must leave this worker inert, never throw while the
    // script evaluates — a worker that fails to start takes every navigation in
    // its scope down with it.
    return null
  }
})()

// ── resolution (mirrors utils/domain-failover.ts) ────────────────────────────

// Hosts are compared case-insensitively: they may arrive from config, from a
// third-party payload, or from location, and none of those guarantee a case.
const normalizeHost = (host) =>
  String(host)
    .toLowerCase()
    .replace(/^www\./, '')
    // A trailing dot is the same site to DNS but a DIFFERENT cookie domain to
    // the browser, so failing over to it would silently drop the session.
    .replace(/\.$/, '')

// Mirrors SENSITIVE_PARAMS in utils/domain-failover.ts. The failover target is
// named by an unsigned third party, so a live reset-password or OAuth token must
// not cross to it. Attribution params still travel.
const SENSITIVE_PARAMS = [
  // Password reset / magic links, and the unsubscribe token.
  'token',
  'reset-password',
  // One-time channel-verification codes, auto-submitted on arrival.
  'verify-email-code',
  'verify-phone-code',
  // HMAC over the preview timestamp.
  'sig',
  // Not a credential, but the other half of a flow whose credential we just
  // removed: `auth=reset&step=2` with no token is a dead form, and dropping
  // `step` alone lands the player on step 1, which still works.
  //
  // `auth` itself is deliberately NOT stripped: `?auth=login` and the Binom
  // `?auth=register&w=5` variant open a modal with nothing secret in them, and
  // removing it left `w` orphaned with no modal — on the same-market hop the
  // pilot actually exercises, for the commonest campaign link shape there is.
  'step'
]

/**
 * Which market to fail over to. Mirrors utils/domain-failover.ts.
 *
 * Same market (a mirror rotating onward) keeps the path — same deployment.
 * A cross-market hop lands on the root, because the target is a separate
 * deployment with its own locales and CMS pages, so carrying the path across
 * would as often as not 404. Same reasoning as redirectToAfricaDomain.
 */
function resolveMarketKey({ countryKeys, country, fallbackKey }) {
  const marketKey = country
    ? (countryKeys || {})[country.toUpperCase()]
    : undefined
  // normalizeHost, not raw ===: a stray capital or `www.` between a country_keys
  // value and activego_key would otherwise read as a DIFFERENT market and drop
  // the path on what is really a same-market hop.
  if (!marketKey || normalizeHost(marketKey) === normalizeHost(fallbackKey)) {
    return { key: fallbackKey, crossMarket: false }
  }
  return { key: marketKey, crossMarket: true }
}

async function resolveActiveTarget({ lookupUrl, key, currentHost }) {
  let payload
  try {
    const response = await fetch(lookupUrl, {
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
    })
    if (!response.ok) return { status: 'lookup_failed' }
    payload = await response.json()
  } catch {
    // Includes activego.to being blocked by the same ISP.
    return { status: 'lookup_error' }
  }

  if (!Array.isArray(payload)) return { status: 'bad_payload' }

  const wanted = String(key).toLowerCase()
  const entry = payload.find(
    (candidate) => candidate && String(candidate.name).toLowerCase() === wanted
  )
  if (!entry) return { status: 'no_entry' }

  let parsed
  try {
    parsed = new URL(entry.url)
  } catch {
    return { status: 'bad_url' }
  }

  // A third party controls this value: `new URL()` accepts `http:` and
  // `javascript:`, and reading only `.hostname` would permit a cleartext
  // downgrade.
  if (parsed.protocol !== 'https:' || parsed.hostname === '') {
    return { status: 'unsafe_url' }
  }

  if (normalizeHost(parsed.hostname) === normalizeHost(currentHost)) {
    return { status: 'self' }
  }

  return { status: 'candidate', host: parsed.hostname }
}

/**
 * Separates "this domain is blocked" from "this device is offline". Without it a
 * player with no connectivity would be bounced to a domain that also fails.
 * /health.txt sends no CORS headers, so this must be no-cors: the response is
 * opaque, but the promise resolving proves the network reached the server.
 */
async function probeReachable(origin) {
  try {
    await fetch(new URL('health.html', origin).href, {
      mode: 'no-cors',
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
    })
    return true
  } catch {
    return false
  }
}

function buildFailoverUrl({
  targetOrigin,
  pathname,
  search,
  fromHost,
  crossMarket
}) {
  const base = new URL(targetOrigin)
  // Assigning `pathname` cannot change the host, whereas
  // `new URL(pathname + search, base)` can: a path starting `//` is
  // protocol-relative, so a link like `https://21.com//evil.example/` would
  // otherwise turn this failover into an open redirect.
  const url = new URL(base.origin)
  // Cross-market: root only, so the target re-resolves its own locale. The query
  // still travels because it carries campaign and affiliate parameters.
  url.pathname = crossMarket ? '/' : pathname
  url.search = search
  for (const param of SENSITIVE_PARAMS) url.searchParams.delete(param)
  // Mirrors FAILOVER_FROM_PARAM in utils/domain-failover.ts — a classic worker
  // cannot import app TypeScript. Change one, change both.
  // Normalised for the same reason as the module twin: a trailing-dot host
  // reported raw is rejected by both sinks, losing a real arrival.
  url.searchParams.set('failover_from', normalizeHost(fromHost))
  if (url.origin !== base.origin) throw new Error('origin_mismatch')
  return url.href
}

async function failoverResponse(requestUrl) {
  const config = CONFIG
  if (!config || !config.enabled || !config.lookupUrl || !config.activegoKey) {
    return null
  }

  const currentHost = self.location.hostname

  // The visitor's market decides WHICH key to look up. Seeded from the server on
  // the last healthy load, because a worker has no access to geo of its own.
  const { key, crossMarket } = resolveMarketKey({
    countryKeys: config.countryKeys,
    country: config.country,
    fallbackKey: config.activegoKey
  })

  const resolved = await resolveActiveTarget({
    lookupUrl: config.lookupUrl,
    key,
    currentHost
  })

  // Remembered for the stranded-block report: `self` (ops has not rotated yet)
  // reads completely differently from `lookup_error` (activego blocked too), and
  // without it every report looks the same.
  lastResolution = resolved.status

  // Each target carries its own crossMarket flag. The `candidates` fallback is
  // same-market by definition, so it must keep the path even when the market
  // lookup that failed would have been a cross-market hop.
  const targets =
    resolved.status === 'candidate'
      ? [{ host: resolved.host, crossMarket }]
      : // activego.to unreachable (likely blocked too) — fall back to whatever
        // the brand config pinned, still probed before use.
        (config.candidates ?? [])
          .filter((host) => normalizeHost(host) !== normalizeHost(currentHost))
          .map((host) => ({ host, crossMarket: false }))

  for (const target of targets) {
    const origin = `https://${target.host}`
    if (!(await probeReachable(origin))) continue
    return Response.redirect(
      buildFailoverUrl({
        targetOrigin: origin,
        pathname: requestUrl.pathname,
        search: requestUrl.search,
        fromHost: currentHost,
        crossMarket: target.crossMarket
      }),
      302
    )
  }

  return null
}

// ── reporting a block we could NOT rescue (mirrors utils/domain-failover.ts) ──
//
// This is the only moment such a block is reportable. There is no arrival, so
// the arrival event cannot see it, and `/data/ingestbulk` is SAME-ORIGIN, so the
// events tracker is blocked along with the page. Both sinks below are therefore
// on hosts that are not ours, and both are off until configured.
//
// The payload builders mirror `buildBlockReport` / `parseSentryDsn` /
// `buildSentryEventEnvelope` in utils/domain-failover.ts, which hold their tests.

/** Set by failoverResponse; why no redirect was produced. */
let lastResolution = 'unknown'
/**
 * One report per worker instance. The worker is deliberately stateless and is
 * terminated when idle, so this is a natural throttle rather than a quota: a
 * device cannot spam, and a long-blocked device reports again on a later wake.
 */
let reported = false

/** Mirrors BLOCK_REPORT_MESSAGE. Stable and low-cardinality: it is the Sentry sampling key. */
const BLOCK_REPORT_MESSAGE =
  'domain-failover: origin unreachable, no failover target'

function buildBlockReport(pathname, probe) {
  const nav = self.navigator
  const connection = nav && nav.connection
  let timezone = ''
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''
  } catch {
    // Telemetry never throws.
  }
  const languages =
    (nav && nav.languages) || (nav && nav.language ? [nav.language] : [])

  return {
    blocked_host: self.location.hostname,
    activego_key: (CONFIG && CONFIG.activegoKey) || '',
    country: (CONFIG && CONFIG.country) || '',
    resolution: lastResolution,
    // What the probe ACTUALLY said. It only runs on the timeout path, so an
    // outright navigation rejection reports 'skipped' rather than inventing a
    // verdict — and that is the case where a block is least certain.
    probe: probe || 'skipped',
    online: !(nav && nav.onLine === false),
    timezone,
    languages: Array.from(languages).join(','),
    effective_type: (connection && connection.effectiveType) || '',
    downlink:
      connection && typeof connection.downlink === 'number'
        ? connection.downlink
        : -1,
    rtt: connection && typeof connection.rtt === 'number' ? connection.rtt : -1,
    user_agent: (nav && nav.userAgent) || '',
    // Path only — a query string can carry campaign and recovery params.
    pathname
  }
}

function parseSentryDsn(dsn) {
  try {
    const url = new URL(dsn)
    const projectId = url.pathname.replace(/^\//, '')
    if (!url.username || !projectId) return null
    return {
      publicKey: url.username,
      envelopeUrl: `${url.protocol}//${url.host}/api/${projectId}/envelope/?sentry_key=${url.username}&sentry_version=7`
    }
  } catch {
    return null
  }
}

function randomHexId() {
  const bytes = new Uint8Array(16)
  if (self.crypto && self.crypto.getRandomValues) {
    self.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Mirrors buildSentryEventEnvelope in utils/domain-failover.ts.
 *
 * An EVENT, not a log: logs land in Sentry's separate Logs stream, which is not
 * where anyone looks and which ordinary issue alert rules cannot fire on. The
 * fingerprint is brand + market rather than the host, so a national block is ONE
 * issue and a mirror rotation does not fork a new one; the host rides in a tag.
 */
function buildSentryEventEnvelope(dsn, report, sampleRate, environment) {
  const parsed = parseSentryDsn(dsn)
  if (!parsed) return null

  const eventId = randomHexId()
  const event = {
    event_id: eventId,
    timestamp: Date.now() / 1000,
    platform: 'javascript',
    level: 'warning',
    logger: 'domain-failover',
    environment,
    message: { formatted: BLOCK_REPORT_MESSAGE },
    fingerprint: [
      'domain-failover-stranded',
      report.activego_key,
      report.country
    ],
    tags: {
      blocked_host: report.blocked_host,
      activego_key: report.activego_key,
      country: report.country,
      resolution: report.resolution,
      probe: report.probe,
      effective_type: report.effective_type
    },
    extra: { ...report, sample_rate: sampleRate },
    // The browser cannot read its own IP; Sentry fills this from the request.
    user: { ip_address: '{{auto}}' },
    request: { headers: { 'User-Agent': report.user_agent } }
  }

  return {
    url: parsed.envelopeUrl,
    body: [
      JSON.stringify({ dsn, event_id: eventId }),
      JSON.stringify({ type: 'event' }),
      JSON.stringify(event)
    ].join('\n')
  }
}

/**
 * Sends the report. Never throws, never awaited by the response path — the
 * caller hands this to `event.waitUntil`, which is what keeps the worker alive
 * long enough to finish while the tab shows the browser's own error page.
 * `keepalive` is deliberately NOT used: it fails a CORS preflight on older
 * Android WebViews, the same reason the events tracker avoids it.
 */
async function reportBlock(pathname, probe) {
  const config = CONFIG
  if (!config || reported) return
  reported = true

  const report = buildBlockReport(pathname, probe)

  // 1. The system of record, at 100%.
  if (config.blockReportUrl) {
    try {
      const headers = { 'Content-Type': 'application/json' }
      if (config.blockReportKey) {
        headers[config.blockReportKeyHeader || 'X-Api-Key'] =
          config.blockReportKey
      }
      await fetch(config.blockReportUrl, {
        method: 'POST',
        mode: 'cors',
        credentials: 'omit',
        cache: 'no-store',
        headers,
        body: JSON.stringify({ events: [report] }),
        signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
      })
    } catch {
      // The network we are reporting about is the one we are reporting over.
    }
  }

  // 2. The real-time tripwire, heavily sampled. A domain block is a correlated
  //    fleet-wide spike, and Sentry is metered per record: tens of records prove
  //    a market is blocked, tens of thousands only cost money.
  const rate = config.blockReportSentrySampleRate
  if (
    config.sentryDsn &&
    typeof rate === 'number' &&
    rate > 0 &&
    Math.random() < rate
  ) {
    const envelope = buildSentryEventEnvelope(
      config.sentryDsn,
      report,
      rate,
      config.environment || 'unknown'
    )
    if (envelope) {
      try {
        await fetch(envelope.url, {
          method: 'POST',
          mode: 'cors',
          credentials: 'omit',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/x-sentry-envelope' },
          body: envelope.body,
          signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
        })
      } catch {
        // Sentry ingest is itself blocked on some censored networks — see
        // `sentry_log_sample_rates` in .config/default.js. Absence of these
        // records is NOT evidence of absence of blocks.
      }
    }
  }
}

// ── navigation decision (mirrors navigateWithFailover in utils/domain-failover.ts) ──

/**
 * Races the navigation against a headers deadline and decides what to render.
 *
 * Mirrors `navigateWithFailover` in utils/domain-failover.ts, which holds the
 * Vitest suite for this decision. Two rules it enforces:
 *
 * 1. The body is NEVER aborted. This app streams SSR responses, and an
 *    AbortSignal cancels the body as well as the headers, truncating any page
 *    still streaming past the deadline. So this is a race, not an abort, and the
 *    losing `navigation` promise is deliberately kept rather than cancelled.
 * 2. A SLOW origin is not a BLOCKED origin. A cold pod can exceed the deadline
 *    and still be healthy, and failing over would move the player off a working
 *    site — for a mapped country, to another market's root, losing their
 *    cookies. So on timeout we probe our OWN origin first.
 */
async function navigateWithFailover({
  navigation,
  probeSelf,
  failover,
  isOffline,
  onBlocked
}) {
  // Defensive only: Promise.race below already attaches a rejection handler.
  navigation.catch(() => {})

  // Prefer the real request's own outcome over a synthetic error page.
  const settle = async () => {
    try {
      return await navigation
    } catch {
      return Response.error()
    }
  }

  let timedOut = false
  let timer
  let probeTimer

  // Started at most once, and always resolves. Memoised because both the lead
  // timer and the timeout branch ask for it.
  let probe
  // The probe's answer, recorded as it settles so the report can read it
  // SYNCHRONOUSLY. Awaiting the promise would put telemetry on the response
  // path: the lead timer can start a probe that is still in flight when the
  // rejection branch finishes, and the player would wait on it for nothing.
  let probeOutcome
  const startProbe = () => {
    if (!probe) {
      probe = Promise.resolve()
        .then(probeSelf)
        .catch(() => false)
      // Attached at creation, so it runs before any later `await` resumes.
      probe.then((ok) => {
        probeOutcome = ok
      })
    }
    return probe
  }

  try {
    // Only fires for a navigation still in flight this close to the deadline, so
    // a healthy page costs nothing. See PROBE_LEAD_MS.
    probeTimer = setTimeout(
      startProbe,
      Math.max(0, NAVIGATION_TIMEOUT_MS - PROBE_LEAD_MS)
    )

    return await Promise.race([
      navigation,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          reject(new Error('navigation_timeout'))
        }, NAVIGATION_TIMEOUT_MS)
      })
    ])
  } catch {
    // Offline is not a block. There is nowhere to fail over TO, and the probe and
    // the lookup are both guaranteed to fail, so spending their timeouts only
    // delays the browser's own offline page.
    if (isOffline && isOffline()) return settle()

    // Rule 2: confirm a block before acting on one. The probe was very likely
    // started before the deadline, so this usually resolves immediately.
    if (timedOut && (await startProbe())) return settle()

    // Never let failover itself turn a network error into a broken tab. Routed
    // through Promise.resolve().then so a SYNCHRONOUS throw is caught too.
    const redirect = await Promise.resolve()
      .then(failover)
      .catch(() => null)
    if (redirect) return redirect

    // Blocked, with nowhere to send them. Reported here because there is no
    // arrival to count and our own origin is exactly what is unreachable.
    try {
      // Read, never awaited — see probeOutcome. `undefined` means no verdict was
      // available: the probe either never ran or had not answered yet.
      const probeVerdict =
        probeOutcome === undefined
          ? 'skipped'
          : probeOutcome
            ? 'reachable'
            : 'unreachable'
      if (onBlocked) onBlocked({ probe: probeVerdict })
    } catch {
      // Telemetry never changes what the player gets.
    }

    return settle()
  } finally {
    // The race is decided; a late timer would only keep the worker alive.
    clearTimeout(timer)
    clearTimeout(probeTimer)
  }
}

// ── fetch ───────────────────────────────────────────────────────────────────

self.addEventListener('fetch', (event) => {
  const request = event.request
  const url = new URL(request.url)

  // Deliberately the NARROWEST set of requests that can still detect a block.
  // Everything outside it is left entirely to the browser — no respondWith, so
  // we are not in its path at all.
  //
  // This is not a style preference. The previously shipped version intercepted
  // the same set but RE-ISSUED each navigation with `fetch(request)`, and that
  // broke login: the profile-session cookie (`_ps_`) was never minted for a
  // worker-originated navigation, so every player stayed logged out. Proven by
  // swapping only the worker script in front of the real app.
  //
  // The rule that follows from it: OBSERVE navigations, never ORIGINATE them.

  // 1. Same-origin only. A cross-origin navigation is not ours to rescue.
  if (url.origin !== self.location.origin) return

  // 2. Top-level navigations only. Sub-resources, RSC payloads, API calls and
  //    iframes (games, sports) are untouched — when an App Router transition's
  //    RSC fetch fails, Next hard-navigates, and that comes back here.
  if (request.mode !== 'navigate') return

  // 3. GET only. A POST navigation (a form submit) carries a body we must never
  //    risk re-sending, and navigation preload does not cover it either.
  if (request.method !== 'GET') return

  // 4. Only when navigation preload exists. It is what lets the BROWSER issue
  //    the navigation while we merely watch the result. Without it the only way
  //    to see the outcome is to re-issue the request ourselves — which is the
  //    bug above — so on a browser that lacks it (Safari today) this worker
  //    stays completely inert and the brand simply has no failover there.
  if (!self.registration.navigationPreload) return

  event.respondWith(
    navigateWithFailover({
      // The browser's own in-flight navigation response. We pass it through
      // untouched; we never construct or re-issue it.
      //
      // `preloadResponse` resolves to undefined only in narrow cases (notably
      // the first navigation after install, before activate has run). Falling
      // back to the browser's default handling is not possible once
      // respondWith has been called, so this re-issues — the one remaining
      // path that does, and the reason gate 4 exists to keep it rare.
      navigation: event.preloadResponse.then(
        (preloaded) => preloaded || fetch(request)
      ),
      probeSelf: () => probeReachable(self.location.origin),
      failover: () => failoverResponse(url),
      // Consulted only in the negative: `onLine === true` proves nothing (a
      // captive portal reports it), so this can skip work but never cause a
      // failover. Guarded because `navigator` is not in every worker environment.
      isOffline: () =>
        Boolean(self.navigator) && self.navigator.onLine === false,
      // `waitUntil`, not `await`: the player must not wait on telemetry, but the
      // worker has to stay alive long enough for the POSTs to leave while the tab
      // shows the browser's own error page.
      onBlocked: (context) =>
        event.waitUntil(reportBlock(url.pathname, context.probe))
    })
  )
})
