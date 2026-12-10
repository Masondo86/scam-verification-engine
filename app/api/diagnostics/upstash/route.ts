import { Redis } from '@upstash/redis';
import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function jsonResponse(body: { error: string } | { ok: true }, status: number) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function validBearer(request: Request, expected: string | undefined) {
  const supplied = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!expected || !supplied) return false;

  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);

  return a.length === b.length && timingSafeEqual(a, b);
}

export async function GET(request: Request) {
  if (process.env.VERCEL !== '1' || process.env.VERCEL_ENV !== 'preview') {
    return jsonResponse({ error: 'Not found' }, 404);
  }

  const diagnosticSecret = process.env.UPSTASH_REDIS_DIAGNOSTIC_SECRET;
  if (!diagnosticSecret || diagnosticSecret.length < 32) {
    return jsonResponse({ error: 'Diagnostic unavailable' }, 503);
  }

  if (!validBearer(request, diagnosticSecret)) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    return jsonResponse({ error: 'Diagnostic unavailable' }, 503);
  }

  try {
    const redis = new Redis({ url, token });
    const result = await redis.ping();

    if (result !== 'PONG') {
      return jsonResponse({ error: 'Diagnostic unavailable' }, 503);
    }

    return NextResponse.json(
      { ok: true },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch {
    return jsonResponse({ error: 'Diagnostic unavailable' }, 503);
  }
}
