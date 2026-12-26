import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.FRAME_ADMIN_PASSWORD = 'test-index-password';
process.env.FRAME_DATA_DIR = await mkdtemp(path.join(tmpdir(), '4kframe-index-test-'));
process.env.FRAME_DISABLE_HTTPS = '1';

const [{ buildApp }, { initStore }, { MEDIA_DIR }, auth] = await Promise.all([
  import('./index.js'),
  import('./store.js'),
  import('./env.js'),
  import('./auth.js'),
]);

async function buildTestApp() {
  await initStore();
  const app = await buildApp();
  return app;
}

async function withApp(password: string | undefined, fn: (app: Awaited<ReturnType<typeof buildTestApp>>) => Promise<void>): Promise<void> {
  const previousPassword = process.env.FRAME_ADMIN_PASSWORD;
  if (password === undefined) {
    delete process.env.FRAME_ADMIN_PASSWORD;
  } else {
    process.env.FRAME_ADMIN_PASSWORD = password;
  }

  const app = await buildTestApp();
  try {
    await fn(app);
  } finally {
    await app.close();
    if (previousPassword === undefined) {
      delete process.env.FRAME_ADMIN_PASSWORD;
    } else {
      process.env.FRAME_ADMIN_PASSWORD = previousPassword;
    }
  }
}

async function loginCookie(app: Awaited<ReturnType<typeof buildTestApp>>): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: { password: 'test-index-password' },
  });
  assert.equal(response.statusCode, 200);
  const setCookie = response.headers['set-cookie'];
  assert.ok(setCookie, 'login should set an auth cookie');
  return Array.isArray(setCookie) ? setCookie[0] : setCookie;
}

test('GET /admin redirects to the canonical admin SPA path with trailing slash', async () => {
  await withApp(undefined, async (app) => {
    const response = await app.inject({ method: 'GET', url: '/admin' });

    assert.equal(response.statusCode, 308);
    assert.equal(response.headers.location, '/admin/');
  });
});

test('unauthenticated GET / can load the display receiver shell when FRAME_ADMIN_PASSWORD is set', async () => {
  await withApp('display-password', async (app) => {
    const response = await app.inject({ method: 'GET', url: '/' });

    assert.equal(response.statusCode, 200);
    assert.match(response.body, /<title>4KFrame<\/title>/);
  });
});

test('authenticated GET / succeeds with a valid frame_auth cookie when FRAME_ADMIN_PASSWORD is set', async () => {
  await withApp('display-password', async (app) => {
    const token = auth.issueToken();
    const cookie = auth.setCookie(token, false).split(';')[0];
    const response = await app.inject({ method: 'GET', url: '/', headers: { cookie } });

    assert.equal(response.statusCode, 200);
    assert.match(response.body, /4KFrame/);
  });
});

test('GET / remains public when FRAME_ADMIN_PASSWORD is unset', async () => {
  await withApp(undefined, async (app) => {
    const response = await app.inject({ method: 'GET', url: '/' });

    assert.equal(response.statusCode, 200);
    assert.match(response.body, /4KFrame/);
    assert.match(response.body, /<title>4KFrame<\/title>/);
  });
});

test('unauthenticated requests to protected display state endpoints are blocked when auth is required', async () => {
  await withApp('test-index-password', async (app) => {
    for (const url of ['/api/current', '/api/qr']) {
      const response = await app.inject({ method: 'GET', url });
      assert.equal(response.statusCode, 401, `${url} should require authentication`);
      assert.deepEqual(response.json(), { error: 'unauthorized' });
    }
  });
});

test('unauthenticated requests to raw media under /photos are blocked when auth is required', async () => {
  await withApp('test-index-password', async (app) => {
    await writeFile(path.join(MEDIA_DIR, 'private-photo.jpg'), 'private photo bytes');

    const response = await app.inject({ method: 'GET', url: '/photos/private-photo.jpg' });

    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.json(), { error: 'unauthorized' });
  });
});

test('Cast receiver handoff tokens can read protected media without an admin cookie', async (t) => {
  const app = await buildTestApp();
  t.after(async () => {
    await app.close();
  });

  await writeFile(path.join(MEDIA_DIR, 'cast-token-photo.jpg'), 'cast token photo bytes');
  const token = auth.issueToken();

  const photo = await app.inject({
    method: 'GET',
    url: `/photos/cast-token-photo.jpg?frame_auth=${encodeURIComponent(token)}`,
  });

  assert.equal(photo.statusCode, 200);
  assert.equal(photo.body, 'cast token photo bytes');
});

test('display media session cookie authorizes protected video range requests without admin access', async () => {
  await withApp('test-index-password', async (app) => {
    const bytes = Buffer.from('0123456789abcdef');
    await writeFile(path.join(MEDIA_DIR, 'range-video.mp4'), bytes);

    const session = await app.inject({ method: 'GET', url: '/api/display-media-session' });
    assert.equal(session.statusCode, 200);
    const setCookie = session.headers['set-cookie'];
    assert.ok(setCookie, 'display media session should set a cookie');
    const mediaCookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0];
    assert.match(mediaCookie, /^frame_media=/);

    const range = await app.inject({
      method: 'GET',
      url: '/photos/range-video.mp4',
      headers: { cookie: mediaCookie, range: 'bytes=4-9' },
    });
    assert.equal(range.statusCode, 206);
    assert.equal(range.body, '456789');

    const sessionBody = session.json() as { token?: string };
    assert.ok(sessionBody.token);
    const tokenRange = await app.inject({
      method: 'GET',
      url: `/photos/range-video.mp4?media_auth=${encodeURIComponent(sessionBody.token)}`,
      headers: { range: 'bytes=10-15' },
    });
    assert.equal(tokenRange.statusCode, 206);
    assert.equal(tokenRange.body, 'abcdef');

    const admin = await app.inject({
      method: 'GET',
      url: '/api/admin/status',
      headers: { cookie: mediaCookie },
    });
    assert.equal(admin.statusCode, 401, 'media-only cookie must not grant admin access');
  });
});

test('authenticated media handoff grants same Chromecast client follow-up range requests only', async () => {
  await withApp('test-index-password', async (app) => {
    await writeFile(path.join(MEDIA_DIR, 'continuation.mp4'), '0123456789abcdef');
    const token = auth.issueMediaToken();
    const headers = {
      'user-agent': 'Chromecast-Test/1.0',
      'x-forwarded-for': '203.0.113.42',
    };

    const initial = await app.inject({
      method: 'GET',
      url: `/photos/continuation.mp4?media_auth=${encodeURIComponent(token)}`,
      headers: { ...headers, range: 'bytes=0-3' },
    });
    assert.equal(initial.statusCode, 206);
    assert.equal(initial.body, '0123');

    const followUp = await app.inject({
      method: 'GET',
      url: '/photos/continuation.mp4',
      headers: { ...headers, range: 'bytes=4-7' },
    });
    assert.equal(followUp.statusCode, 206);
    assert.equal(followUp.body, '4567');

    const differentClient = await app.inject({
      method: 'GET',
      url: '/photos/continuation.mp4',
      headers: {
        'user-agent': 'Chromecast-Test/1.0',
        'x-forwarded-for': '203.0.113.99',
        range: 'bytes=4-7',
      },
    });
    assert.equal(differentClient.statusCode, 401);
  });
});

test('authenticated requests can read protected display state and raw media', async () => {
  await withApp('test-index-password', async (app) => {
    await writeFile(path.join(MEDIA_DIR, 'authed-photo.jpg'), 'authenticated photo bytes');
    const cookie = await loginCookie(app);

    const current = await app.inject({ method: 'GET', url: '/api/current', headers: { cookie } });
    assert.equal(current.statusCode, 200);
    assert.deepEqual(current.json().current, []);

    const qr = await app.inject({ method: 'GET', url: '/api/qr', headers: { cookie } });
    assert.equal(qr.statusCode, 200);
    assert.match(qr.headers['content-type'] ?? '', /image\/svg\+xml/);

    const photo = await app.inject({ method: 'GET', url: '/photos/authed-photo.jpg', headers: { cookie } });
    assert.equal(photo.statusCode, 200);
    assert.equal(photo.body, 'authenticated photo bytes');
  });
});

test('google photos retention round-trips through /api/data', async () => {
  await withApp(undefined, async (app) => {
    const set = await app.inject({ method: 'GET', url: '/api/data?googlePhotosRetentionDays=45' });
    assert.equal(set.statusCode, 200);
    assert.equal((set.json() as Record<string, string>).googlePhotosRetentionDays, '45');

    const read = await app.inject({ method: 'GET', url: '/api/data' });
    assert.equal((read.json() as Record<string, string>).googlePhotosRetentionDays, '45');
  });
});

test('health and login/session endpoints stay open when auth is required', async () => {
  await withApp('test-index-password', async (app) => {
    const health = await app.inject({ method: 'GET', url: '/api/health' });
    assert.equal(health.statusCode, 200);
    assert.equal(typeof health.json().aiProcessing, 'boolean');
    for (const url of ['/api/admin/optimization', '/api/admin/optimization/id/original', '/api/admin/playlists']) {
      assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401);
    }

    const me = await app.inject({ method: 'GET', url: '/api/me' });
    assert.equal(me.statusCode, 200);
    assert.deepEqual(me.json(), {
      required: true,
      authed: false,
      methods: { password: true, google: false },
    });
  });
});
