'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { XMLParser } = require('fast-xml-parser');
const axios = require('axios');

const parser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  // Les identifiants (recu, session) ne doivent pas etre convertis en Number.
  parseTagValue: false,
  trimValues: true,
});

function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildSoapAck(originatorId = '', conversationId = '') {
  const origin = xmlEscape(originatorId);
  const conversation = xmlEscape(conversationId);
  return `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:api="http://cps.huawei.com/cpsinterface/api_resultmgr" xmlns:res="http://cps.huawei.com/cpsinterface/result">
  <soapenv:Body>
    <api:ResultResponse>
      <res:Header>
        <res:Version>1.0</res:Version>
        <res:OriginatorConversationID>${origin}</res:OriginatorConversationID>
        <res:ConversationID>${conversation}</res:ConversationID>
      </res:Header>
      <res:Body>
        <res:ResultCode>0</res:ResultCode>
        <res:ResultDesc>Notification processed successfully</res:ResultDesc>
      </res:Body>
    </api:ResultResponse>
  </soapenv:Body>
</soapenv:Envelope>`;
}

function normalizeIp(ip) {
  if (!ip) return '';
  const value = String(ip).trim();
  return value.startsWith('::ffff:') ? value.slice(7) : value;
}

function parseIpList(raw) {
  if (!raw) return null;
  const list = String(raw)
    .split(',')
    .map((item) => normalizeIp(item))
    .filter(Boolean);
  return list.length ? new Set(list) : null;
}

function toParamsMap(resultParameters) {
  let paramsArray = resultParameters?.ResultParameter || [];
  if (!Array.isArray(paramsArray)) {
    paramsArray = [paramsArray];
  }

  const paramsMap = {};
  for (const item of paramsArray) {
    if (item?.Key) {
      paramsMap[item.Key] = String(item.Value ?? '');
    }
  }
  return paramsMap;
}

function parseMontant(raw) {
  const n = parseInt(String(raw ?? '0').trim(), 10);
  return Number.isFinite(n) ? n : 0;
}

function mapResult(resultNode, { defaultTel, nowMs }) {
  const header = resultNode.Header || {};
  const body = resultNode.Body || {};
  const preVal = body.PreValidationConfirmationResult || {};
  const paramsMap = toParamsMap(preVal.ResultParameters || body.ResultParameters);

  const currentTimeMs = String(nowMs);
  const resultCode = String(preVal.ResultCode ?? body.ResultCode ?? '1');
  const isSuccess = resultCode === '0';
  const telFromXml = paramsMap.PhoneNumber || paramsMap.MSISDN || paramsMap.CustomerMSISDN || paramsMap.Initiator || '';

  const payload = {
    tel: telFromXml || defaultTel,
    time: currentTimeMs,
    idTrans: paramsMap.ReceiptNumber || header.ConversationID || '',
    montant: parseMontant(paramsMap.Amount),
    operationId: String(preVal.UMC_SessionID || body.UMC_SessionID || ''),
    status: isSuccess ? 0 : 1,
  };

  return {
    header,
    payload,
    usedDefaultTel: !telFromXml,
  };
}

function encodeSelamPay(payload, tokenSuffix) {
  const tokenRaw = `${payload.time}${tokenSuffix}`;
  const dataJson = JSON.stringify(payload);
  return {
    token: Buffer.from(tokenRaw, 'utf8').toString('base64'),
    data: Buffer.from(dataJson, 'utf8').toString('base64'),
    dataJson,
  };
}

function idempotencyKey(payload, header) {
  const parts = [payload.operationId, payload.idTrans, header.ConversationID || '']
    .map((part) => String(part || '').trim())
    .filter(Boolean);
  return parts.length ? parts.join('|') : null;
}

function createMemoryStore() {
  const keys = new Map();
  return {
    has(key) {
      return keys.has(key);
    },
    add(key, now = Date.now()) {
      keys.set(key, now);
    },
    claim(key, now = Date.now()) {
      if (keys.has(key)) return false;
      keys.set(key, now);
      return true;
    },
  };
}

function createFileStore(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let state = { keys: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed.keys === 'object' && parsed.keys) {
      state = parsed;
    }
  } catch {
    state = { keys: {} };
  }

  const ttlMs = 7 * 24 * 60 * 60 * 1000;

  function save() {
    const tempPath = `${filePath}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify(state));
    fs.renameSync(tempPath, filePath);
  }

  return {
    has(key) {
      return Object.prototype.hasOwnProperty.call(state.keys, key);
    },
    add(key, now = Date.now()) {
      for (const [storedKey, ts] of Object.entries(state.keys)) {
        if (now - ts > ttlMs) delete state.keys[storedKey];
      }
      state.keys[key] = now;
      save();
    },
    claim(key, now = Date.now()) {
      if (Object.prototype.hasOwnProperty.call(state.keys, key)) return false;
      this.add(key, now);
      return true;
    },
  };
}

const NOTIFIED_TTL_SECONDS = 7 * 24 * 60 * 60;

function createCacheStore(cache) {
  const local = createMemoryStore();
  return {
    async claim(key, now = Date.now()) {
      if (local.has(key)) return false;
      const token = crypto.randomBytes(8).toString('hex');
      try {
        const existing = await cache.get(key);
        if (existing) {
          local.add(key, now);
          return false;
        }
        await cache.set(key, { token, status: 'sent', at: now }, { ttl: NOTIFIED_TTL_SECONDS });
        const seen = await cache.get(key);
        if (seen && seen.token !== token) {
          local.add(key, now);
          return false;
        }
        local.add(key, now);
        return true;
      } catch (error) {
        console.error('[STORE ERROR]:', error.message);
        return local.claim(key, now);
      }
    },
    async confirm(key, now = Date.now()) {
      local.add(key, now);
      try {
        const current = await cache.get(key);
        await cache.set(key, {
          token: current && current.token,
          status: 'ok',
          at: now,
        }, { ttl: NOTIFIED_TTL_SECONDS });
      } catch (error) {
        console.error('[STORE ERROR]:', error.message);
      }
    },
  };
}

function createRuntimeCacheStore() {
  let cache;
  function runtime() {
    if (!cache) {
      const { getCache } = require('@vercel/functions');
      cache = getCache({ namespace: 'moov-selampay-bridge' });
    }
    return cache;
  }
  return createCacheStore({
    get: (key) => runtime().get(key),
    set: (key, value, options) => runtime().set(key, value, options),
  });
}

function defaultIdempotencyFile() {
  if (process.env.VERCEL) {
    return '/tmp/moov-selampay-processed-ids.json';
  }
  return path.join(process.cwd(), 'data', 'processed-ids.json');
}

function getClientIp(req, trustProxy) {
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) {
      return normalizeIp(String(forwarded).split(',')[0]);
    }
  }
  return normalizeIp(req.socket?.remoteAddress || '');
}

function createApp(options = {}) {
  const selampayUrl = options.selampayUrl || process.env.SELAMPAY_URL || 'https://sptest.selampay.com/smvconfirm';
  const defaultTel = options.defaultTel || process.env.DEFAULT_TEL || '00000000';
  const timeoutMs = Number(options.timeoutMs || process.env.SELAMPAY_TIMEOUT_MS || 60000);
  const tokenSuffix = options.tokenSuffix || process.env.TOKEN_SUFFIX || 'moovmoney';
  const trustProxy = options.trustProxy ?? (process.env.TRUST_PROXY === '1' || process.env.VERCEL === '1');
  const allowedIps = Object.prototype.hasOwnProperty.call(options, 'allowedIps')
    ? (options.allowedIps instanceof Set || options.allowedIps == null
      ? options.allowedIps
      : parseIpList(options.allowedIps))
    : parseIpList(process.env.MOOV_ALLOWED_IPS);
  const now = options.now || Date.now;
  const store = options.store || (
    process.env.VERCEL
      ? createRuntimeCacheStore()
      : createFileStore(options.idempotencyFile || defaultIdempotencyFile())
  );

  const selampayClient = options.selampayClient || (async ({ token, data }) => {
    const response = await axios.get(selampayUrl, {
      params: { token, data },
      timeout: timeoutMs,
    });
    return { status: response.status, data: response.data };
  });

  const app = express();
  app.disable('x-powered-by');
  if (trustProxy) app.set('trust proxy', 1);

  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  const xmlBody = express.text({ type: () => true, limit: '1mb' });

  app.post('/moov/callback', xmlBody, async (req, res) => {
    const clientIp = getClientIp(req, trustProxy);
    if (allowedIps && !allowedIps.has(clientIp)) {
      console.warn('[FORBIDDEN]', clientIp);
      return res.status(403).send('Forbidden');
    }

    const rawXml = typeof req.body === 'string' ? req.body : '';
    if (!rawXml.trim()) {
      return res.status(400).send('Invalid SOAP Payload');
    }

    console.log('[INCOMING SOAP]:', rawXml);

    let parsed;
    try {
      parsed = parser.parse(rawXml);
    } catch (error) {
      console.error('[XML PARSE ERROR]:', error.message);
      return res.status(400).send('Invalid SOAP Payload');
    }

    const resultNode = parsed?.Envelope?.Body?.Result;
    if (!resultNode) {
      return res.status(400).send('Invalid SOAP Payload');
    }

    const mapped = mapResult(resultNode, { defaultTel, nowMs: now() });
    const encoded = encodeSelamPay(mapped.payload, tokenSuffix);
    if (mapped.usedDefaultTel) {
      console.warn('[TEL PAR DEFAUT]', defaultTel);
    }

    const ack = () => {
      res.set('Content-Type', 'text/xml; charset=utf-8');
      return res.status(200).send(buildSoapAck(
        mapped.header.OriginatorConversationID,
        mapped.header.ConversationID
      ));
    };

    const key = idempotencyKey(mapped.payload, mapped.header);
    if (key && !(await store.claim(key, now()))) {
      console.log('[DUPLICATE]', key);
      return ack();
    }

    console.log('[OUTGOING SELAMPAY JSON]:', encoded.dataJson);

    let response;
    try {
      response = await selampayClient({
        token: encoded.token,
        data: encoded.data,
      });
      console.log('[SELAMPAY RESPONSE]:', response.status, response.data);
    } catch (error) {
      console.error('[BRIDGE ERROR]:', error?.response?.data || error.message);
    }

    if (key && response && response.status === 200 && typeof store.confirm === 'function') {
      await store.confirm(key, now());
    }

    return ack();
  });

  return app;
}

const app = createApp();

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => {
    console.log(`Middleware Moov -> SelamPay actif sur le port ${port}`);
  });
}

app.createApp = createApp;
app.createMemoryStore = createMemoryStore;
app.createCacheStore = createCacheStore;
app.mapResult = mapResult;
app.encodeSelamPay = encodeSelamPay;
app.buildSoapAck = buildSoapAck;
app.xmlEscape = xmlEscape;

module.exports = app;
