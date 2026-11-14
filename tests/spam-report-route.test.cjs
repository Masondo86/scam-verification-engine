const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const routePath = path.join(__dirname, '..', 'app', 'api', 'spam', 'report', 'route.ts');
const migrationPath = path.join(__dirname, '..', 'supabase', 'migrations', '20261022000000_atomic_user_report_submission.sql');

function loadRoute({
  limiterResult = { success: true, unavailable: false },
  rpcResult = { data: 'accepted', error: null },
} = {}) {
  const source = fs.readFileSync(routePath, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const insertedReports = [];
  const calls = { limiter: 0, rpc: 0 };
  const events = [];
  let transactionQueue = Promise.resolve();
  const originalLoad = Module._load;

  Module._load = function (request, parent, isMain) {
    if (request === '@supabase/supabase-js') {
      return {
        createClient() {
          return {
            async rpc(name, args) {
              assert.equal(name, 'submit_user_report');
              assert.equal(typeof args.p_type, 'string');
              assert.equal(typeof args.p_content, 'string');
              assert.match(args.p_ip_hash, /^[a-f0-9]{64}$/);
              calls.rpc += 1;
              events.push('rpc');
              let finish;
              const previous = transactionQueue;
              transactionQueue = new Promise(resolve => { finish = resolve; });
              await previous;
              try {
                if (rpcResult.error || rpcResult.data !== 'accepted') return rpcResult;
                const recent = insertedReports.filter(report =>
                  report.ip_hash === args.p_ip_hash && Date.now() - report.created_at < 24 * 60 * 60 * 1000
                );
                if (recent.some(report => report.type === args.p_type && report.content === args.p_content)) {
                  return { data: 'duplicate', error: null };
                }
                if (recent.length >= 10) return { data: 'daily_limit', error: null };
                insertedReports.push({
                  type: args.p_type,
                  content: args.p_content,
                  ip_hash: args.p_ip_hash,
                  created_at: Date.now(),
                });
                return { data: 'accepted', error: null };
              } finally {
                finish();
              }
            },
          };
        },
      };
    }
    if (request === 'next/server') {
      return {
        NextResponse: {
          json(body, init = {}) {
            return { status: init.status ?? 200, body };
          },
        },
      };
    }
    if (request === '@/app/lib/ratelimit') {
      return {
        getRateLimitKey: () => 'mock-key',
        rateLimit: {
          async limit() {
            calls.limiter += 1;
            events.push('limiter');
            return limiterResult;
          },
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const routeModule = new Module(routePath, module);
    routeModule.filename = routePath;
    routeModule.paths = Module._nodeModulePaths(path.dirname(routePath));
    routeModule._compile(compiled, routePath);
    return { POST: routeModule.exports.POST, insertedReports, calls, events };
  } finally {
    Module._load = originalLoad;
  }
}

function loadRealRateLimiter({ RedisClass, RatelimitClass } = {}) {
  const sourcePath = path.join(__dirname, '..', 'app', 'lib', 'ratelimit.ts');
  const source = fs.readFileSync(sourcePath, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === '@upstash/redis') return { Redis: RedisClass };
    if (request === '@upstash/ratelimit') return { Ratelimit: RatelimitClass };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const rateLimitModule = new Module(sourcePath, module);
    rateLimitModule.filename = sourcePath;
    rateLimitModule.paths = Module._nodeModulePaths(path.dirname(sourcePath));
    rateLimitModule._compile(compiled, sourcePath);
    return rateLimitModule.exports;
  } finally {
    Module._load = originalLoad;
  }
}

async function withRedisEnvironment({ url, token }, run) {
  const previousUrl = process.env.UPSTASH_REDIS_REST_URL;
  const previousToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
  else process.env.UPSTASH_REDIS_REST_URL = url;
  if (token === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
  else process.env.UPSTASH_REDIS_REST_TOKEN = token;
  try {
    return await run();
  } finally {
    if (previousUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = previousUrl;
    if (previousToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = previousToken;
  }
}

async function withMockCredentials(run) {
  const previousUrl = process.env.SUPABASE_URL;
  const previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL = 'https://supabase.mock.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'mock-service-role-key';
  try {
    return await run();
  } finally {
    if (previousUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = previousUrl;
    if (previousKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
  }
}

test('malformed JSON returns a generic 400 without running report checks', async () => {
  await withMockCredentials(async () => {
    const route = loadRoute();
    const response = await route.POST(new Request('http://localhost/api/spam/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"type":',
    }));

    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: 'Type and content are required' });
    assert.equal(JSON.stringify(response.body).includes('SyntaxError'), false);
    assert.equal(JSON.stringify(response.body).includes('Unexpected end'), false);
    assert.deepEqual(route.calls, { limiter: 0, rpc: 0 });
    assert.equal(route.insertedReports.length, 0);
  });
});

test('missing and empty request bodies return 400 before report checks', async () => {
  await withMockCredentials(async () => {
    for (const body of [undefined, '']) {
      const route = loadRoute();
      const init = { method: 'POST', headers: { 'content-type': 'application/json' } };
      if (body !== undefined) init.body = body;
      const response = await route.POST(new Request('http://localhost/api/spam/report', init));

      assert.equal(response.status, 400);
      assert.deepEqual(response.body, { error: 'Type and content are required' });
      assert.deepEqual(route.calls, { limiter: 0, rpc: 0 });
    }
  });
});

test('review migration validates RPC inputs and limits SECURITY DEFINER lookup scope', () => {
  const migration = fs.readFileSync(migrationPath, 'utf8');

  assert.match(migration, /p_type is null or p_type not in \('message', 'url', 'phone', 'loan'\)/);
  assert.match(migration, /p_content is null or pg_catalog\.btrim\(p_content\) = ''/);
  assert.ok(migration.includes("regexp_replace(p_content, '\\s', '', 'g') !~ '^(\\+27|0)[6-8][0-9]{8}$'"));
  assert.match(migration, /p_ip_hash is null or p_ip_hash !~ '\^\[0-9a-f\]\{64\}\$'/);
  assert.match(migration, /set search_path = pg_catalog/i);
  assert.match(migration, /pg_catalog\.gen_random_uuid\(\)/);
  assert.match(migration, /grant execute on function public\.submit_user_report\(text, text, text\) to service_role/i);
});

test('structured invalid input remains 400', async () => {
  await withMockCredentials(async () => {
    const route = loadRoute();
    const response = await route.POST(new Request('http://localhost/api/spam/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'unknown', content: 'sample' }),
    }));

    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: 'Invalid report type' });
    assert.deepEqual(route.calls, { limiter: 0, rpc: 0 });
    assert.equal(route.insertedReports.length, 0);
  });
});

test('invalid South African phone number returns 400 before limiter or RPC', async () => {
  await withMockCredentials(async () => {
    const route = loadRoute();
    const response = await route.POST(new Request('http://localhost/api/spam/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'phone', content: '021 555 0100' }),
    }));

    assert.equal(response.status, 400);
    assert.deepEqual(response.body, { error: 'Invalid South African phone number format' });
    assert.deepEqual(route.calls, { limiter: 0, rpc: 0 });
  });
});

test('valid report continues through mocked checks and inserts normally', async () => {
  await withMockCredentials(async () => {
    const route = loadRoute();
    const response = await route.POST(new Request('http://localhost/api/spam/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.10' },
      body: JSON.stringify({ type: 'message', content: 'Suspicious sample message' }),
    }));

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { success: true, message: 'Thank you for reporting.' });
    assert.equal(route.calls.limiter, 1);
    assert.equal(route.calls.rpc, 1);
    assert.deepEqual(route.events, ['limiter', 'rpc']);
    assert.equal(route.insertedReports.length, 1);
    assert.equal(route.insertedReports[0].type, 'message');
    assert.equal(route.insertedReports[0].content, 'Suspicious sample message');
    assert.match(route.insertedReports[0].ip_hash, /^[a-f0-9]{64}$/);
  });
});

test('Supabase RPC errors return 503 without accepting the report', async () => {
  await withMockCredentials(async () => {
    const route = loadRoute({ rpcResult: { data: null, error: { message: 'mock failure' } } });
    const response = await route.POST(new Request('http://localhost/api/spam/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'message', content: 'RPC error sample' }),
    }));

    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { error: 'Unable to submit report safely' });
    assert.equal(route.calls.limiter, 1);
    assert.equal(route.calls.rpc, 1);
    assert.equal(route.insertedReports.length, 0);
  });
});

test('unexpected Supabase RPC outcomes return 503', async () => {
  await withMockCredentials(async () => {
    const route = loadRoute({ rpcResult: { data: 'unknown_outcome', error: null } });
    const response = await route.POST(new Request('http://localhost/api/spam/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'message', content: 'Unexpected outcome sample' }),
    }));

    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { error: 'Unable to submit report safely' });
    assert.equal(route.calls.limiter, 1);
    assert.equal(route.calls.rpc, 1);
    assert.equal(route.insertedReports.length, 0);
  });
});

test('Redis unavailable fails closed without calling the report RPC', async () => {
  await withMockCredentials(async () => {
    const route = loadRoute({ limiterResult: { success: false, unavailable: true } });
    const response = await route.POST(new Request('http://localhost/api/spam/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'message', content: 'Suspicious sample message' }),
    }));

    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { error: 'Rate limiting is temporarily unavailable' });
    assert.equal(route.calls.limiter, 1);
    assert.equal(route.calls.rpc, 0);
    assert.equal(route.insertedReports.length, 0);
  });
});

test('missing Redis configuration fails closed', async () => {
  await withRedisEnvironment({}, async () => {
    class RedisMock {
      constructor() { throw new Error('Redis should not be constructed'); }
    }
    class RatelimitMock {
      static slidingWindow() { return {}; }
    }
    const limiter = loadRealRateLimiter({ RedisClass: RedisMock, RatelimitClass: RatelimitMock });
    const result = await limiter.rateLimit.limit('test-key');
    assert.deepEqual(result, { success: false, unavailable: true });
  });
});

test('Redis constructor exceptions fail closed', async () => {
  await withRedisEnvironment({ url: 'https://redis.mock.invalid', token: 'mock-token' }, async () => {
    class RedisMock {
      constructor() { throw new Error('mock constructor failure'); }
    }
    class RatelimitMock {
      static slidingWindow() { return {}; }
    }
    const limiter = loadRealRateLimiter({ RedisClass: RedisMock, RatelimitClass: RatelimitMock });
    const result = await limiter.rateLimit.limit('test-key');
    assert.deepEqual(result, { success: false, unavailable: true });
  });
});

test('rate limiter exceptions fail closed', async () => {
  await withRedisEnvironment({ url: 'https://redis.mock.invalid', token: 'mock-token' }, async () => {
    class RedisMock {}
    class RatelimitMock {
      static slidingWindow() { return {}; }
      async limit() { throw new Error('mock limiter failure'); }
    }
    const limiter = loadRealRateLimiter({ RedisClass: RedisMock, RatelimitClass: RatelimitMock });
    const result = await limiter.rateLimit.limit('test-key');
    assert.deepEqual(result, { success: false, unavailable: true });
  });
});

test('rate limit key hashes the trusted forwarded IP', () => {
  const forwardedIp = '192.0.2.44';
  const spoofedIp = '198.51.100.77';
  const previousVercel = process.env.VERCEL;
  process.env.VERCEL = '1';
  try {
    const { getRateLimitKey } = loadRealRateLimiter({
      RedisClass: class RedisMock {},
      RatelimitClass: class RatelimitMock {},
    });
    const key = getRateLimitKey('spam-report', new Request('http://localhost/', {
      headers: {
        'x-vercel-forwarded-for': `${forwardedIp}, 203.0.113.9`,
        'x-forwarded-for': spoofedIp,
      },
    }));
    const expectedHash = require('node:crypto').createHash('sha256').update(forwardedIp).digest('hex');
    assert.equal(key, `spam-report:${expectedHash}`);
    assert.equal(key.includes(forwardedIp), false);
    assert.equal(key.includes(spoofedIp), false);
  } finally {
    if (previousVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = previousVercel;
  }
});

test('oversized request body returns 413 before rate limiting or RPC', async () => {
  await withMockCredentials(async () => {
    const route = loadRoute();
    const response = await route.POST(new Request('http://localhost/api/spam/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'message', content: 'x'.repeat(10_000) }),
    }));

    assert.equal(response.status, 413);
    assert.deepEqual(response.body, { error: 'Request body too large' });
    assert.deepEqual(route.calls, { limiter: 0, rpc: 0 });
    assert.equal(route.insertedReports.length, 0);
  });
});

test('concurrent duplicate submissions accept only one report', async () => {
  await withMockCredentials(async () => {
    const route = loadRoute();
    const request = () => route.POST(new Request('http://localhost/api/spam/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.20' },
      body: JSON.stringify({ type: 'message', content: 'Concurrent sample' }),
    }));

    const responses = await Promise.all([request(), request()]);
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 429]);
    assert.equal(route.insertedReports.length, 1);
    assert.equal(route.calls.rpc, 2);
  });
});

test('daily max is enforced atomically for concurrent distinct reports', async () => {
  await withMockCredentials(async () => {
    const route = loadRoute();
    const seed = '192.0.2.30';
    const initial = await route.POST(new Request('http://localhost/api/spam/report', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': seed },
      body: JSON.stringify({ type: 'message', content: 'seed' }),
    }));
    assert.equal(initial.status, 200);
    // The mock's transaction store is populated by calls to the RPC; add nine
    // prior distinct reports to reach the edge of the shared rolling window.
    for (let i = 1; i < 9; i++) {
      const response = await route.POST(new Request('http://localhost/api/spam/report', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': seed },
        body: JSON.stringify({ type: 'message', content: `seed ${i}` }),
      }));
      assert.equal(response.status, 200);
    }
    const request = content => route.POST(new Request('http://localhost/api/spam/report', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': seed },
      body: JSON.stringify({ type: 'message', content }),
    }));
    const responses = await Promise.all([request('tenth'), request('eleventh')]);
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 429]);
    assert.equal(route.insertedReports.length, 10);
  });
});
