#!/usr/bin/env node
/**
 * Boot check: does each target's app finish booting in a real browser?
 *
 * WHY THIS IS NOT AN UPTIME CHECK
 * -------------------------------
 * A single-page app can answer HTTP 200 for the page and every asset while it
 * throws during start-up and never draws its first screen. A status-code
 * monitor reports that as healthy for the whole outage. So this opens each
 * target in headless Chromium and passes only when the app FINISHED BOOTING.
 *
 * WHAT IT ASSERTS, PER TARGET
 * ---------------------------
 *  1. The page answered with a status below 400.
 *  2. The first screen rendered (`mustSee` became visible).
 *  3. Where the first screen draws without the API (`mustLoad`), the API also
 *     answered the page's own request with a list.
 *  4. No uncaught exception, and no console error outside the ignore list.
 *
 * THIS FILE, ITS LOGS AND ITS RUN HISTORY ARE PUBLIC
 * --------------------------------------------------
 * Text that comes from a page or from Playwright is never printed: error
 * messages, console messages and page titles can carry data that does not belong
 * in a public log. Neither is the token. Every line printed here is a fixed
 * message plus, at most, a label, a count, a status code, a duration, an error
 * class from a fixed list, or a Chromium network error code.
 *
 * To see the withheld detail, run this on your own machine with `--verbose`.
 * That flag is refused inside GitHub Actions.
 *
 * USAGE
 *   node boot-check.mjs --group registration
 *   node boot-check.mjs --group registration --verbose      (your machine only)
 *
 * ENVIRONMENT
 *   BOOT_URL_REGISTRATION    address for the group "registration"
 *   HEALTHCHECK_TOKEN        sent as X-Healthcheck-Token, to the API host only
 *   BOOT_CHECK_TIMEOUT_MS    optional, default 30000
 *
 * A target whose address or token is not set FAILS. A skipped target would pass
 * while checking nothing, and nobody would be told.
 */

import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const IN_ACTIONS = process.env.GITHUB_ACTIONS === 'true';
const VERBOSE = argv.includes('--verbose');
const GROUP = argv.includes('--group') ? argv[argv.indexOf('--group') + 1] : '';
const TIMEOUT_MS = Number(process.env.BOOT_CHECK_TIMEOUT_MS || 30000);

// Third-party embeds and analytics that a visitor's own browser may block.
const THIRD_PARTY_NOISE = /googletagmanager|google-analytics|doubleclick|facebook\.net/i;

// Visit tracking. Only a target with `blockTracking` uses this: its page reports
// every visit as marketing traffic, and four robot visits an hour would skew
// those numbers. Matched requests get an empty answer and never leave the
// browser. The last entry is the page's own relay to an ad network.
const TRACKING = [
  /^https:\/\/([^/]+\.)?(googletagmanager|google-analytics|doubleclick|googleadservices|googlesyndication)\.(com|net)\//i,
  /^https:\/\/analytics\.google\.com\//i,
  /^https:\/\/www\.google\.[a-z.]+\/(ccm|rmkt|pagead|ads)\//i,
  /^https:\/\/([^/]+\.)?facebook\.(com|net)\//i,
  /^https:\/\/([^/]+\.)?hotjar\.(com|io)\//i,
  /^https:\/\/[^/]+\/api\/v1\/facebook-conversion\//i,
];

const TARGETS = [
  {
    name: 'registration',
    group: 'registration',
    urlEnv: 'BOOT_URL_REGISTRATION',
    // Cloudflare answers automated clients on this host with a bot challenge. Its
    // allow rule lets a request through when it carries our token.
    tokenHost: 'app.aiwcamp.com',
    mustSee: 'app-home',
    // This home page draws in full with no API at all, so seeing it proves only
    // that the app started. The app loads the session list on every page, and
    // that answer comes from the database. An empty list passes: it still took
    // a working database, and it is normal between seasons.
    mustLoad: /\/api\/v1\/sessions\/(\?|$)/,
    ignore: /sentry|err-relay/i,
    blockTracking: true,
  },
];

// Error classes that say what kind of failure it was and nothing else.
const KNOWN_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'ReferenceError',
  'RangeError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AggregateError',
  'DOMException',
  'ChunkLoadError',
  'HttpErrorResponse',
  'TimeoutError',
]);

function errorName(err) {
  const name = err && typeof err.name === 'string' ? err.name : '';
  return KNOWN_ERROR_NAMES.has(name) ? name : 'Error';
}

function rawText(err) {
  return String(err && err.message ? err.message : err);
}

/** Count repeats: ['a', 'b', 'a'] -> 'a x2, b x1'. */
function tally(labels) {
  const counts = new Map();
  for (const label of labels) {
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts].map(([label, count]) => `${label} x${count}`).join(', ');
}

/** Chromium's two fixed resource-failure messages, reduced to their code. */
function consoleErrorKind(text) {
  const status = /the server responded with a status of (\d{3})\b/.exec(text);
  if (status) return `a resource answered HTTP ${status[1]}`;
  const net = /\bnet::(ERR_[A-Z0-9_]+)\b/.exec(text);
  if (net) return `a resource failed to load (${net[1]})`;
  return 'other console error (text withheld)';
}

function navigationFailure(err) {
  if (err && err.name === 'TimeoutError') {
    return `navigation timed out after ${TIMEOUT_MS} ms`;
  }
  const net = /\bnet::(ERR_[A-Z0-9_]+)\b/.exec(rawText(err));
  return net ? `navigation failed (${net[1]})` : 'navigation failed (detail withheld)';
}

/** Read one target's settings from the environment. Never prints them. */
function configure(target) {
  const problems = [];

  const url = (process.env[target.urlEnv] || '').trim();
  if (!url) {
    problems.push(`not configured: ${target.urlEnv} is not set`);
  } else if (!/^https?:\/\/\S+$/i.test(url) || /[\u0000-\u001f\u007f]/.test(url) || !URL.canParse(url)) {
    problems.push(`not configured: ${target.urlEnv} is not a web address`);
  }

  const token = (process.env.HEALTHCHECK_TOKEN || '').trim();
  if (target.tokenHost && !token) {
    problems.push('not configured: the secret HEALTHCHECK_TOKEN is not set');
  }

  return { url, token, mustSee: target.mustSee, ignore: [THIRD_PARTY_NOISE, target.ignore], problems };
}

async function checkTarget(browser, target) {
  const config = configure(target);
  const result = { name: target.name, ok: false, failures: [], detail: [], ms: 0 };
  const fail = (message, detail) => {
    result.failures.push(message);
    if (detail) result.detail.push(`${message} -> ${detail}`);
  };

  if (config.problems.length) {
    result.failures.push(...config.problems);
    return result;
  }
  result.detail.push(`address -> ${config.url}`);

  const started = Date.now();
  const context = await browser.newContext();
  const page = await context.newPage();

  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err));
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (!config.ignore.some((pattern) => pattern.test(text))) {
      consoleErrors.push(text);
    }
  });

  try {
    if (target.tokenHost) {
      await page.route(
        (url) => url.protocol === 'https:' && url.hostname === target.tokenHost,
        (route) => route.continue({ headers: { ...route.request().headers(), 'x-healthcheck-token': config.token } }),
      );
    }

    // Registered last, so it is asked first: the page's ad relay is on the API host.
    if (target.blockTracking) {
      await page.route(
        (url) => TRACKING.some((pattern) => pattern.test(url.href)),
        async (route) => {
          const origin = (await route.request().headerValue('origin')) || '*';
          await route.fulfill({
            status: 200,
            headers: { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' },
            body: '',
          });
        },
      );
    }

    // Listen before navigating, so an early answer is not missed.
    const loading = target.mustLoad
      ? page.waitForResponse((res) => target.mustLoad.test(res.url()), { timeout: TIMEOUT_MS }).catch(() => null)
      : null;

    const response = await page.goto(config.url, { waitUntil: 'domcontentloaded', timeout: TIMEOUT_MS });

    if (!response || response.status() >= 400) {
      fail(`HTTP ${response ? response.status() : 'no response'}`);
    }

    try {
      await page.waitForSelector(config.mustSee, { state: 'visible', timeout: TIMEOUT_MS });
    } catch (err) {
      if (err && err.name !== 'TimeoutError') {
        fail('the first-screen selector could not be used (detail withheld)', rawText(err));
      } else {
        fail(
          `the first screen never appeared within ${TIMEOUT_MS} ms: the app mounted but never finished booting`,
          config.mustSee,
        );
      }
    }

    if (loading) {
      const answer = await loading;
      if (!answer) {
        fail(`the API never answered the page's data request within ${TIMEOUT_MS} ms`);
      } else if (!answer.ok()) {
        fail(`the API answered the page's data request with HTTP ${answer.status()}`);
      } else {
        const data = await answer.json().catch(() => null);
        const records = Array.isArray(data) ? data : data && data.results;
        if (!Array.isArray(records)) {
          fail("the API's answer to the page's data request was not a list");
        }
      }
    }

    if (pageErrors.length) {
      fail(`uncaught exception(s): ${tally(pageErrors.map(errorName))}`, pageErrors.map(rawText).join(' | '));
    }
    if (consoleErrors.length) {
      fail(`console error(s): ${tally(consoleErrors.map(consoleErrorKind))}`, consoleErrors.join(' | '));
    }
  } catch (err) {
    fail(navigationFailure(err), rawText(err));
  } finally {
    await context.close().catch(() => {});
  }

  result.ms = Date.now() - started;
  result.ok = result.failures.length === 0;
  return result;
}

/** Our own line number in a stack, so a crash can be found without its message. */
function ownLine(err) {
  const match = /boot-check\.mjs:(\d+):\d+/.exec(String(err && err.stack ? err.stack : ''));
  return match ? ` at line ${match[1]}` : '';
}

function crash(err) {
  console.log(`ERROR  the boot check itself crashed (${errorName(err)}${ownLine(err)}); detail withheld`);
  if (VERBOSE && !IN_ACTIONS) console.log(err);
  process.exit(2);
}

async function main() {
  if (VERBOSE && IN_ACTIONS) {
    console.log('ERROR  --verbose is refused inside GitHub Actions: this log is public.');
    process.exit(2);
  }

  const targets = TARGETS.filter((target) => target.group === GROUP);
  if (!targets.length) {
    const groups = [...new Set(TARGETS.map((target) => target.group))].join(', ');
    console.log(`ERROR  pass --group with one of: ${groups}`);
    process.exit(2);
  }

  // Every wait has its own timeout. This is the backstop for a hang none of
  // them covers, so a stuck run ends as a FAILURE, which alerts, and not as a
  // cancelled run, which does not.
  const waits = targets.reduce((sum, target) => sum + 2 + (target.mustLoad ? 1 : 0), 0);
  const deadlineMs = waits * TIMEOUT_MS + 60000;
  setTimeout(() => {
    console.log(`ERROR  the check did not finish within ${Math.round(deadlineMs / 1000)} s and was stopped`);
    process.exit(1);
  }, deadlineMs).unref();

  let browser;
  try {
    browser = await chromium.launch();
  } catch (err) {
    // Playwright's launch error quotes paths and the browser's own stderr, so
    // it is reduced to the two causes worth telling apart.
    const text = rawText(err);
    let why = 'detail withheld';
    if (/Executable doesn't exist|playwright install/i.test(text)) {
      why = 'the browser is not installed';
    } else if (/shared libraries|missing dependencies|install-deps/i.test(text)) {
      why = 'the runner lacks system libraries the browser needs';
    }
    console.log(`ERROR  could not start the browser (${why})`);
    if (VERBOSE) console.log(text);
    process.exit(2);
  }

  let failed = 0;
  try {
    for (const target of targets) {
      const result = await checkTarget(browser, target);
      if (result.ok) {
        console.log(`PASS  ${result.name}  ${result.ms} ms`);
      } else {
        failed += 1;
        console.log(`FAIL  ${result.name}`);
        for (const failure of result.failures) {
          console.log(`        - ${failure}`);
        }
        if (IN_ACTIONS) {
          console.log(`::error title=Boot check failed::${result.name}: ${result.failures.join('; ')}`);
        }
      }
      if (VERBOSE) {
        for (const line of result.detail) {
          console.log(`          detail: ${line}`);
        }
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }

  console.log(`${targets.length - failed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

process.on('uncaughtException', crash);
process.on('unhandledRejection', crash);
main().catch(crash);
