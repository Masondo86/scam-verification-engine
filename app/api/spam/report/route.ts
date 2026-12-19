import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { getRateLimitKey, rateLimit } from '@/app/lib/ratelimit';

export const dynamic = 'force-dynamic';
const MAX_BODY_BYTES = 10_000;

function hashIp(ip: string): string {
  return crypto.createHash('sha256').update(ip).digest('hex');
}

function isPreviewEnvironment(): boolean {
  return process.env.VERCEL === '1' && process.env.VERCEL_ENV === 'preview';
}

function getDiagnosticRequestId(req: Request): string {
  const vercelId = req.headers.get('x-vercel-id');
  return vercelId && /^[A-Za-z0-9._:-]{1,128}$/.test(vercelId)
    ? vercelId
    : crypto.randomUUID();
}

function logPreviewDiagnostic(
  enabled: boolean,
  requestId: string,
  event: string,
  details: Record<string, string | boolean | number> = {}
): void {
  if (!enabled) return;
  console.info('[Spam Report Diagnostic]', {
    request_id: requestId,
    event,
    ...details,
  });
}

function getSafeRpcErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object' || !('code' in error)) return 'unclassified';
  const code = error.code;
  return typeof code === 'string' && /^[A-Z0-9_-]{1,16}$/.test(code)
    ? code
    : 'unclassified';
}

function getSafeRpcErrorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('status' in error)) return undefined;
  const status = error.status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
    ? status
    : undefined;
}

export async function POST(req: Request) {
  const diagnosticsEnabled = isPreviewEnvironment();
  const diagnosticRequestId = diagnosticsEnabled ? getDiagnosticRequestId(req) : '';
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const trimmedSupabaseUrl = supabaseUrl?.trim() ?? '';
  let parsedSupabaseUrl: URL | null = null;
  try {
    if (trimmedSupabaseUrl) parsedSupabaseUrl = new URL(trimmedSupabaseUrl);
  } catch {
    // Record only whether parsing succeeded; never log the URL itself.
  }
  logPreviewDiagnostic(diagnosticsEnabled, diagnosticRequestId, 'supabase_config', {
    supabase_url_present: typeof supabaseUrl === 'string' && supabaseUrl.length > 0,
    service_role_key_present: typeof supabaseKey === 'string' && supabaseKey.length > 0,
    preview_project_match:
      parsedSupabaseUrl?.hostname.toLowerCase() === 'ffnxnuvcpvdnnmyvkyaa.supabase.co',
  });

  if (!supabaseUrl || !supabaseKey) {
    console.error('[Spam Report] Missing Supabase credentials');
    return NextResponse.json({ error: 'Server configuration error' }, { status: 500 });
  }

  const supabaseAdmin = (() => {
    try {
      const client = createClient(supabaseUrl, supabaseKey);
      logPreviewDiagnostic(diagnosticsEnabled, diagnosticRequestId, 'supabase_client_init_success');
      return client;
    } catch (error) {
      logPreviewDiagnostic(diagnosticsEnabled, diagnosticRequestId, 'supabase_client_init_failure');
      throw error;
    }
  })();

  let processingStage = 'request_body';
  try {
    const contentLength = Number(req.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
    }
    const chunks: Uint8Array[] = [];
    let bodyBytes = 0;
    if (req.body) {
      const reader = req.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bodyBytes += value.byteLength;
        if (bodyBytes > MAX_BODY_BYTES) {
          await reader.cancel();
          return NextResponse.json({ error: 'Request body too large' }, { status: 413 });
        }
        chunks.push(value);
      }
    }
    const bodyBuffer = new Uint8Array(bodyBytes);
    let bodyOffset = 0;
    for (const chunk of chunks) {
      bodyBuffer.set(chunk, bodyOffset);
      bodyOffset += chunk.byteLength;
    }
    const body = new TextDecoder().decode(bodyBuffer);
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      return NextResponse.json({ error: 'Type and content are required' }, { status: 400 });
    }
    if (!payload || typeof payload !== 'object') {
      return NextResponse.json({ error: 'Type and content are required' }, { status: 400 });
    }
    const { type, content } = payload as { type?: unknown; content?: unknown };

    // Validate input
    if (!type || !content || typeof type !== 'string' || typeof content !== 'string' || content.trim().length === 0) {
      return NextResponse.json({ error: 'Type and content are required' }, { status: 400 });
    }

    const allowedTypes = ['message', 'url', 'phone', 'loan'];
    if (!allowedTypes.includes(type)) {
      return NextResponse.json({ error: 'Invalid report type' }, { status: 400 });
    }

    // Optional: Validate phone number format (if type === 'phone')
    if (type === 'phone') {
      const phoneRegex = /^(\+27|0)[6-8][0-9]{8}$/;
      if (!phoneRegex.test(content.replace(/\s+/g, ''))) {
        return NextResponse.json({ error: 'Invalid South African phone number format' }, { status: 400 });
      }
    }

    processingStage = 'rate_limiter';
    const sharedLimit = await rateLimit.limit(getRateLimitKey('spam-report', req), 10, '1 d');
    if (sharedLimit.unavailable) {
      logPreviewDiagnostic(diagnosticsEnabled, diagnosticRequestId, 'rate_limiter_unavailable');
      return NextResponse.json({ error: 'Rate limiting is temporarily unavailable' }, { status: 503 });
    }
    if (!sharedLimit.success) {
      logPreviewDiagnostic(diagnosticsEnabled, diagnosticRequestId, 'rate_limiter_limited');
      return NextResponse.json({ error: 'You have reached the daily limit for reports. Please try again tomorrow.' }, { status: 429 });
    }
    logPreviewDiagnostic(diagnosticsEnabled, diagnosticRequestId, 'rate_limiter_passed');

    // Get client IP
    const ip = process.env.VERCEL === '1'
      ? req.headers.get('x-vercel-forwarded-for')?.split(',')[0].trim() || ''
      : '';
    const ipHash = hashIp(ip);

    // The RPC serializes check-and-insert per IP in one database transaction.
    processingStage = 'rpc_invocation';
    logPreviewDiagnostic(diagnosticsEnabled, diagnosticRequestId, 'rpc_invocation_started');
    const { data: outcome, error: reportError } = await supabaseAdmin.rpc('submit_user_report', {
      p_type: type,
      p_content: content,
      p_ip_hash: ipHash,
    });

    if (reportError) {
      if (diagnosticsEnabled) {
        const status = getSafeRpcErrorStatus(reportError);
        logPreviewDiagnostic(diagnosticsEnabled, diagnosticRequestId, 'rpc_error', {
          classification: 'rpc_error_response',
          code: getSafeRpcErrorCode(reportError),
          ...(status === undefined ? {} : { status }),
        });
      } else {
        console.error('Report submission error:', reportError);
      }
      return NextResponse.json({ error: 'Unable to submit report safely' }, { status: 503 });
    }
    if (outcome === 'duplicate') {
      logPreviewDiagnostic(diagnosticsEnabled, diagnosticRequestId, 'rpc_duplicate');
      return NextResponse.json(
        { error: 'You have already reported this item in the last 24 hours. Thank you for helping.' },
        { status: 429 }
      );
    }
    if (outcome === 'daily_limit') {
      logPreviewDiagnostic(diagnosticsEnabled, diagnosticRequestId, 'rpc_daily_limit');
      return NextResponse.json(
        { error: 'You have reached the daily limit for reports. Please try again tomorrow.' },
        { status: 429 }
      );
    }
    if (outcome !== 'accepted') {
      if (diagnosticsEnabled) {
        logPreviewDiagnostic(diagnosticsEnabled, diagnosticRequestId, 'rpc_unexpected_outcome');
      } else {
        console.error('Unexpected report submission outcome:', outcome);
      }
      return NextResponse.json({ error: 'Unable to submit report safely' }, { status: 503 });
    }

    logPreviewDiagnostic(diagnosticsEnabled, diagnosticRequestId, 'rpc_accepted');
    return NextResponse.json({ success: true, message: 'Thank you for reporting.' });
  } catch (err) {
    if (diagnosticsEnabled) {
      logPreviewDiagnostic(diagnosticsEnabled, diagnosticRequestId, 'processing_exception', {
        stage: processingStage,
      });
    } else {
      console.error('Unexpected error:', err);
    }
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
