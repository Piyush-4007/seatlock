// CloudFront Function (cloudfront-js-2.0), viewer-request, on every /api/* request.
//  1. Anything outside /api/* -> 404 at the edge.
//  2. /api/holds* and /api/orders* need a valid admission token (HMAC-SHA256, see
//     services/shared/src/tokens.ts). Bad or expired -> 401 at the edge, so an
//     unadmitted crowd never reaches API Gateway or Lambda.
//  3. Strip the /api prefix before forwarding to the regional API.
// The HMAC key lives in a CloudFront KeyValueStore (never in this code).
// The Lambda re-verifies every token; this is load shedding, not the only check.
import cf from 'cloudfront';
import crypto from 'crypto';

const kvs = cf.kvs();
const PROTECTED = /^\/api\/(holds|orders)(\/|$)/;
const READ_GRACE_S = 3600;

function deny(status, code, message) {
  return {
    statusCode: status,
    statusDescription: status === 401 ? 'Unauthorized' : 'Not Found',
    headers: {
      'content-type': { value: 'application/json' },
      'cache-control': { value: 'no-store' },
    },
    body: {
      encoding: 'text',
      data: JSON.stringify({ error: { code: code, message: message, edge: true } }),
    },
  };
}

async function validAdmission(token, graceS) {
  var p = token.split('.');
  if (p.length !== 6 || p[0] !== 'a') return false;
  var exp = parseInt(p[3], 10);
  if (!(exp + graceS >= Math.floor(Date.now() / 1000))) return false;
  var key;
  try {
    key = await kvs.get('admission-key');
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- optional catch binding not assumed in CFF runtime
  } catch (e) {
    return false; // fail closed if the key isn't provisioned
  }
  var sig = crypto.createHmac('sha256', key).update(p.slice(0, 5).join('.')).digest('hex');
  return sig === p[5];
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- CloudFront invokes `handler` by name
async function handler(event) {
  var req = event.request;
  var uri = req.uri;
  if (uri !== '/api' && uri.indexOf('/api/') !== 0)
    return deny(404, 'NOT_FOUND', 'Only /api/* is served here');

  if (PROTECTED.test(uri)) {
    var h = req.headers['x-admission-token'];
    var grace = req.method === 'GET' ? READ_GRACE_S : 0;
    if (!h || !(await validAdmission(h.value, grace))) {
      return deny(
        401,
        'ADMISSION_REQUIRED',
        'A valid x-admission-token from the waiting room is required',
      );
    }
  }

  req.uri = uri.length > 4 ? uri.slice(4) : '/';
  return req;
}
