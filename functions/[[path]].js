/**
 * Cloudflare Pages Function: 为 *.pages.dev 上的 MP3 听力音频提供标准 RFC 9110
 * HTTP 206 Partial Content 与 Accept-Ranges: bytes 支持，解决 Chrome/Edge/Safari
 * 因 *.pages.dev 默认返回整包 200 OK 导致 <audio> 进度条无法拖动(seek)的问题。
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, If-Range, Content-Type',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges'
};

function parseRangeHeader(rangeHeader, totalSize) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return null;
  const spec = rangeHeader.slice(6).split(',')[0].trim();
  const dashIdx = spec.indexOf('-');
  if (dashIdx === -1) return null;

  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  let start;
  let end;

  if (startStr === '') {
    // 形如 bytes=-500（最后 N 字节）
    const suffixLen = parseInt(endStr, 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return null;
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = parseInt(startStr, 10);
    end = endStr === '' ? totalSize - 1 : parseInt(endStr, 10);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    if (end >= totalSize) end = totalSize - 1;
  }

  if (start < 0 || start >= totalSize || start > end) {
    return { invalid: true };
  }
  return { start, end };
}

function sliceReadableStream(bodyStream, start, end) {
  const reader = bodyStream.getReader();
  let offset = 0;

  return new ReadableStream({
    async pull(controller) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        const chunkLen = value.byteLength;
        const chunkStart = offset;
        const chunkEnd = offset + chunkLen - 1;
        offset += chunkLen;

        if (chunkEnd < start) {
          continue;
        }
        const sliceFrom = Math.max(0, start - chunkStart);
        const sliceTo = Math.min(chunkLen, end - chunkStart + 1);
        if (sliceTo > sliceFrom) {
          controller.enqueue(value.subarray(sliceFrom, sliceTo));
        }
        if (chunkEnd >= end) {
          try { await reader.cancel(); } catch (_) {}
          controller.close();
          return;
        }
      }
    },
    async cancel() {
      try { await reader.cancel(); } catch (_) {}
    }
  });
}

export async function onRequest(context) {
  const { request, env } = context;
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url);
  if (!url.pathname.toLowerCase().endsWith('.mp3')) {
    return env.ASSETS.fetch(request);
  }

  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: CORS_HEADERS });
  }

  // 向底层静态资源池请求完整无压缩音频流（去除 Range 头以避免底层环境差异）
  const assetReq = new Request(url.toString(), {
    method: 'GET',
    headers: { 'Accept-Encoding': 'identity' }
  });
  const assetResp = await env.ASSETS.fetch(assetReq);
  const assetType = (assetResp.headers.get('Content-Type') || '').toLowerCase();
  if (!assetResp.ok || assetType.includes('text/html')) {
    try { await assetResp.body?.cancel(); } catch (_) {}
    return new Response('Audio Not Found', { status: 404, headers: CORS_HEADERS });
  }

  const lenHeader = assetResp.headers.get('Content-Length');
  let totalSize = lenHeader ? parseInt(lenHeader, 10) : NaN;
  let fullBuf = null;

  if (!Number.isFinite(totalSize) || totalSize <= 0) {
    fullBuf = await assetResp.arrayBuffer();
    totalSize = fullBuf.byteLength;
  }

  const baseHeaders = {
    ...CORS_HEADERS,
    'Content-Type': 'audio/mpeg',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=31536000, immutable, no-transform'
  };
  const etag = assetResp.headers.get('ETag');
  if (etag) baseHeaders['ETag'] = etag;

  const rangeHeader = request.headers.get('Range');
  if (!rangeHeader) {
    baseHeaders['Content-Length'] = String(totalSize);
    if (method === 'HEAD') {
      try { await assetResp.body?.cancel(); } catch (_) {}
      return new Response(null, { status: 200, headers: baseHeaders });
    }
    return new Response(fullBuf || assetResp.body, { status: 200, headers: baseHeaders });
  }

  const parsed = parseRangeHeader(rangeHeader, totalSize);
  if (!parsed) {
    baseHeaders['Content-Length'] = String(totalSize);
    return new Response(method === 'HEAD' ? null : (fullBuf || assetResp.body), {
      status: 200,
      headers: baseHeaders
    });
  }

  if (parsed.invalid) {
    try { await assetResp.body?.cancel(); } catch (_) {}
    return new Response(null, {
      status: 416,
      headers: {
        ...CORS_HEADERS,
        'Content-Range': `bytes */${totalSize}`
      }
    });
  }

  const { start, end } = parsed;
  const chunkSize = end - start + 1;
  const rangeHeaders = {
    ...baseHeaders,
    'Content-Range': `bytes ${start}-${end}/${totalSize}`,
    'Content-Length': String(chunkSize)
  };

  if (method === 'HEAD') {
    try { await assetResp.body?.cancel(); } catch (_) {}
    return new Response(null, { status: 206, headers: rangeHeaders });
  }

  if (fullBuf) {
    return new Response(fullBuf.slice(start, end + 1), {
      status: 206,
      headers: rangeHeaders
    });
  }

  const slicedStream = sliceReadableStream(assetResp.body, start, end);
  return new Response(slicedStream, {
    status: 206,
    headers: rangeHeaders
  });
}
