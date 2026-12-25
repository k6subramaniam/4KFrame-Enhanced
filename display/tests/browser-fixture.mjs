import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

export const browser = [
  process.env.CHROME_BIN, '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable',
].filter(Boolean).find((candidate) => existsSync(candidate));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function start(command, args, options = {}) {
  const child = spawn(command, args, {
    ...options,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let launchError;
  const append = (chunk) => { output = (output + chunk).slice(-16_000); };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  child.on('error', (error) => { launchError = error; });
  const closed = new Promise((resolve) => child.once('close', resolve));
  return {
    child,
    output: () => output,
    check() {
      if (launchError) throw launchError;
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error('Process exited: ' + command + '\n' + output);
      }
    },
    async stop() {
      if (child.pid) {
        try {
          if (process.platform === 'win32') child.kill('SIGKILL');
          else process.kill(-child.pid, 'SIGKILL');
        } catch {}
      }
      await Promise.race([closed, sleep(1000)]);
    },
  };
}

async function poll(fn, timeout, label) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (error) { lastError = error; }
    await sleep(100);
  }
  throw new Error('Timed out waiting for ' + label + (lastError ? ': ' + lastError : ''));
}

export async function withFixtureServer(port, work) {
  const origin = 'http://127.0.0.1:' + port;
  const vite = start(process.execPath, [
    new URL('../../node_modules/vite/bin/vite.js', import.meta.url).pathname,
    '--host', '127.0.0.1', '--port', String(port), '--strictPort',
  ], { cwd: new URL('..', import.meta.url) });
  try {
    await poll(async () => {
      vite.check();
      const response = await fetch(origin + '/tests/quick-actions.browser.html', { signal: AbortSignal.timeout(1500) });
      return response.ok;
    }, 20_000, 'Vite test server');
    await work(origin);
  } catch (error) {
    throw new Error(String(error) + '\nVite output:\n' + vite.output(), { cause: error });
  } finally {
    await vite.stop();
  }
}

let messageId = 0;
function cdp(socket, method, params = {}) {
  const id = ++messageId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('CDP timeout: ' + method)), 6000);
    const onMessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id !== id) return;
      finish(msg.error ? new Error(JSON.stringify(msg.error)) : null, msg.result);
    };
    function finish(error, result) {
      clearTimeout(timer);
      socket.removeEventListener('message', onMessage);
      if (error) reject(error);
      else resolve(result);
    }
    socket.addEventListener('message', onMessage);
    try { socket.send(JSON.stringify({ id, method, params })); }
    catch (error) { finish(error); }
  });
}

async function connect(url) {
  // CI uses Node 22. Node 20 can use the ws dependency already provided by
  // the Fastify WebSocket package, without a separate browser-test dependency.
  const WebSocketImpl = globalThis.WebSocket ?? (await import('ws')).WebSocket;
  const socket = new WebSocketImpl(url);
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket open timeout')), 5000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket failed')); }, { once: true });
    });
    return socket;
  } catch (error) {
    socket.close();
    throw error;
  }
}

/** Use real elapsed time and inspect the fixture's PASS/FAIL result directly.
 * --dump-dom/virtual-time-budget can hang waiting on GPU/network/browser tasks.
 * Every browser gets an isolated profile and is killed in finally. */
export async function assertBrowserFixture(url) {
  const profile = await mkdtemp(join(tmpdir(), '4kframe-browser-'));
  const chrome = start(browser, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu-sandbox',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank',
  ]);
  let socket;
  let lastResult;
  try {
    const port = await poll(async () => {
      chrome.check();
      return (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0];
    }, 20_000, 'Chrome DevTools port');
    const page = await poll(async () => {
      chrome.check();
      const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(1500) })).json();
      return targets.find((target) => target.type === 'page' && target.webSocketDebuggerUrl);
    }, 10_000, 'Chrome page target');
    socket = await connect(page.webSocketDebuggerUrl);
    await cdp(socket, 'Page.navigate', { url });
    const result = await poll(async () => {
      chrome.check();
      const response = await cdp(socket, 'Runtime.evaluate', {
        expression: '({title:document.title,result:document.getElementById("result")?.textContent ?? ""})',
        returnByValue: true,
      });
      lastResult = response.result?.value;
      return lastResult && ['PASS', 'FAIL'].includes(lastResult.title) ? lastResult : null;
    }, 35_000, 'fixture result ' + url);
    assert.equal(result.title, 'PASS', result.result);
  } catch (error) {
    throw new Error(String(error) + '\nFixture: ' + JSON.stringify(lastResult) + '\nChrome output:\n' + chrome.output(), { cause: error });
  } finally {
    socket?.close();
    await chrome.stop();
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
