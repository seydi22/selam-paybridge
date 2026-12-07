'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp, createMemoryStore, createCacheStore, encodeSelamPay } = require('../server');

const SUCCESS_XML = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:api="http://cps.huawei.com/cpsinterface/api_resultmgr" xmlns:res="http://cps.huawei.com/cpsinterface/result" xmlns:com="http://cps.huawei.com/cpsinterface/common">
  <soapenv:Body>
    <api:Result>
      <res:Header>
        <res:Version>1.0</res:Version>
        <res:OriginatorConversationID>ORIG-1</res:OriginatorConversationID>
        <res:ConversationID>CONV-9</res:ConversationID>
      </res:Header>
      <res:Body>
        <res:PreValidationConfirmationResult>
          <res:UMC_SessionID>UMC999</res:UMC_SessionID>
          <res:ResultCode>0</res:ResultCode>
          <res:ResultParameters>
            <res:ResultParameter>
              <com:Key>Amount</com:Key>
              <com:Value>5000</com:Value>
            </res:ResultParameter>
            <res:ResultParameter>
              <com:Key>ReceiptNumber</com:Key>
              <com:Value>RCP123</com:Value>
            </res:ResultParameter>
            <res:ResultParameter>
              <com:Key>MSISDN</com:Key>
              <com:Value>22670000000</com:Value>
            </res:ResultParameter>
            <res:ResultParameter>
              <com:Key>Status</com:Key>
              <com:Value>Completed</com:Value>
            </res:ResultParameter>
          </res:ResultParameters>
        </res:PreValidationConfirmationResult>
      </res:Body>
    </api:Result>
  </soapenv:Body>
</soapenv:Envelope>`;

function appWith(client, extra = {}) {
  return createApp({
    now: () => 1767232984000,
    defaultTel: '00000000',
    tokenSuffix: 'moovmoney',
    allowedIps: null,
    store: createMemoryStore(),
    selampayClient: client,
    ...extra,
  });
}

async function withServer(app, fn) {
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  try {
    await fn(server.address().port);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

async function postXml(port, xml, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/moov/callback`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/xml; charset=utf-8', ...headers },
    body: xml,
  });
  return { status: response.status, text: await response.text() };
}

test('encode le token et le JSON SelamPay en Base64', () => {
  const payload = {
    tel: '22670000000',
    time: '1767232984000',
    idTrans: 'RCP123',
    montant: 5000,
    operationId: 'UMC999',
    status: 0,
  };
  const encoded = encodeSelamPay(payload, 'moovmoney');
  assert.equal(
    Buffer.from(encoded.token, 'base64').toString('utf8'),
    '1767232984000moovmoney'
  );
  assert.deepEqual(JSON.parse(Buffer.from(encoded.data, 'base64').toString('utf8')), payload);
});

test('transforme le SOAP Huawei en appel SelamPay puis renvoie un ACK', async () => {
  const calls = [];
  const app = appWith(async (params) => {
    calls.push(params);
    return { status: 200, data: 'OK' };
  });

  await withServer(app, async (port) => {
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);

    const response = await postXml(port, SUCCESS_XML);
    assert.equal(response.status, 200);
    assert.match(response.text, /<res:ResultCode>0<\/res:ResultCode>/);
    assert.match(response.text, /<res:OriginatorConversationID>ORIG-1<\/res:OriginatorConversationID>/);
    assert.match(response.text, /<res:ConversationID>CONV-9<\/res:ConversationID>/);
  });

  assert.equal(calls.length, 1);
  const dataJson = JSON.parse(Buffer.from(calls[0].data, 'base64').toString('utf8'));
  assert.deepEqual(dataJson, {
    tel: '22670000000',
    time: '1767232984000',
    idTrans: 'RCP123',
    montant: 5000,
    operationId: 'UMC999',
    status: 0,
  });
});

test('utilise le telephone par defaut et marque un echec si ResultCode est different de 0', async () => {
  const calls = [];
  const xml = SUCCESS_XML
    .replace('22670000000', '')
    .replace('<res:ResultCode>0</res:ResultCode>', '<res:ResultCode>2001</res:ResultCode>')
    .replace('<com:Key>MSISDN</com:Key>\n              <com:Value></com:Value>', '<com:Key>Note</com:Key>\n              <com:Value>absent</com:Value>');

  const app = appWith(async (params) => {
    calls.push(params);
    return { status: 200, data: 'OK' };
  });

  await withServer(app, async (port) => {
    const response = await postXml(port, xml);
    assert.equal(response.status, 200);
  });

  const dataJson = JSON.parse(Buffer.from(calls[0].data, 'base64').toString('utf8'));
  assert.equal(dataJson.tel, '00000000');
  assert.equal(dataJson.status, 1);
});

test('accepte un ResultParameter unique et les parametres poses sur Body', async () => {
  const calls = [];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">
  <soapenv:Body>
    <api:Result>
      <Header>
        <OriginatorConversationID>O&amp;1</OriginatorConversationID>
        <ConversationID>C1</ConversationID>
      </Header>
      <Body>
        <ResultCode>0</ResultCode>
        <UMC_SessionID>SESS-7</UMC_SessionID>
        <ResultParameters>
          <ResultParameter>
            <Key>Amount</Key>
            <Value>1500</Value>
          </ResultParameter>
        </ResultParameters>
      </Body>
    </api:Result>
  </soapenv:Body>
</soapenv:Envelope>`;

  const app = appWith(async (params) => {
    calls.push(params);
    return { status: 200, data: 'OK' };
  });

  await withServer(app, async (port) => {
    const response = await postXml(port, xml);
    assert.equal(response.status, 200);
    assert.match(response.text, /<res:OriginatorConversationID>O&amp;1<\/res:OriginatorConversationID>/);
  });

  const dataJson = JSON.parse(Buffer.from(calls[0].data, 'base64').toString('utf8'));
  assert.equal(dataJson.montant, 1500);
  assert.equal(dataJson.operationId, 'SESS-7');
  assert.equal(dataJson.idTrans, 'C1');
  assert.equal(dataJson.status, 0);
  assert.equal(dataJson.tel, '00000000');
});

test('rejette un corps qui nest pas une notification Result', async () => {
  let called = false;
  const app = appWith(async () => {
    called = true;
    return { status: 200, data: 'OK' };
  });

  await withServer(app, async (port) => {
    const invalid = await postXml(port, '<not-soap></not-soap>');
    const empty = await postXml(port, '   ');
    assert.equal(invalid.status, 400);
    assert.equal(empty.status, 400);
  });

  assert.equal(called, false);
});

test('filtre les IP qui ne sont pas celles de Huawei CPS', async () => {
  let called = false;
  const blocked = appWith(async () => {
    called = true;
    return { status: 200, data: 'OK' };
  }, { allowedIps: new Set(['10.1.1.1']) });

  await withServer(blocked, async (port) => {
    const response = await postXml(port, SUCCESS_XML, {
      'x-forwarded-for': '10.1.1.1',
    });
    assert.equal(response.status, 403);
  });
  assert.equal(called, false);

  const allowed = appWith(async () => {
    called = true;
    return { status: 200, data: 'OK' };
  }, { allowedIps: new Set(['10.1.1.1']), trustProxy: true });

  await withServer(allowed, async (port) => {
    const response = await postXml(port, SUCCESS_XML, {
      'x-forwarded-for': '10.1.1.1',
    });
    assert.equal(response.status, 200);
  });
  assert.equal(called, true);
});

test('n appelle SelamPay qu une fois meme si le premier appel echoue', async () => {
  let calls = 0;
  const app = appWith(async () => {
    calls += 1;
    throw new Error('timeout of 60000ms exceeded');
  });

  await withServer(app, async (port) => {
    const first = await postXml(port, SUCCESS_XML);
    const second = await postXml(port, SUCCESS_XML);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.match(first.text, /<res:ResultCode>0<\/res:ResultCode>/);
  });

  assert.equal(calls, 1);
});

const HUAWEI_SAMPLE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">
    <soapenv:Body>
        <api:Result xmlns:api="http://cps.huawei.com/synccpsinterface/api_requestmgr" xmlns:res="http://cps.huawei.com/synccpsinterface/result" xmlns:com="http://cps.huawei.com/synccpsinterface/common">
            <res:Header>
                <res:Version>1.0</res:Version>
                <res:OriginatorConversationID>S_X20191129170311</res:OriginatorConversationID>
                <res:ConversationID>AG_20261126_701bdf4d30dYE000CJUI</res:ConversationID>
            </res:Header>
            <res:Body>
                <res:ResultType>0</res:ResultType>
                <res:ResultCode>0</res:ResultCode>
                <res:ResultDesc>Process service request successfully.</res:ResultDesc>
                <res:PreValidationConfirmationResult>
                    <res:UMC_SessionID>10487081967700138470</res:UMC_SessionID>
                    <res:ResultCode>0</res:ResultCode>
                    <res:ResultMsg>You confirm initiate transaction!</res:ResultMsg>
                    <res:ResultParameters>
                        <res:ResultParameter>
                            <com:Key>Amount</com:Key>
                            <com:Value>100</com:Value>
                        </res:ResultParameter>
                        <res:ResultParameter>
                            <com:Key>ReceiptNumber</com:Key>
                            <com:Value>000015349165</com:Value>
                        </res:ResultParameter>
                        <res:ResultParameter>
                            <com:Key>PhoneNumber</com:Key>
                            <com:Value>22224082004</com:Value>
                        </res:ResultParameter>
                        <res:ResultParameter>
                            <com:Key>Status</com:Key>
                            <com:Value>Completed</com:Value>
                        </res:ResultParameter>
                    </res:ResultParameters>
                </res:PreValidationConfirmationResult>
            </res:Body>
        </api:Result>
    </soapenv:Body>
</soapenv:Envelope>`;

test('accepte l echantillon SOAP Huawei avec PhoneNumber', async () => {
  const calls = [];
  const app = appWith(async (params) => {
    calls.push(params);
    return { status: 200, data: 'OK' };
  });

  await withServer(app, async (port) => {
    const response = await postXml(port, HUAWEI_SAMPLE_XML);
    assert.equal(response.status, 200);
    assert.match(response.text, /<res:ResultCode>0<\/res:ResultCode>/);
    assert.match(response.text, /<res:OriginatorConversationID>S_X20191129170311<\/res:OriginatorConversationID>/);
    assert.match(response.text, /<res:ConversationID>AG_20261126_701bdf4d30dYE000CJUI<\/res:ConversationID>/);
  });

  const dataJson = JSON.parse(Buffer.from(calls[0].data, 'base64').toString('utf8'));
  assert.deepEqual(dataJson, {
    tel: '22224082004',
    time: '1767232984000',
    idTrans: '000015349165',
    montant: 100,
    operationId: '10487081967700138470',
    status: 0,
  });
});

test('un succes 200 nest pas renvoye depuis une autre instance', async () => {
  const shared = new Map();
  const cache = {
    async get(key) {
      return shared.has(key) ? shared.get(key) : null;
    },
    async set(key, value) {
      shared.set(key, value);
    },
  };
  let calls = 0;
  const client = async () => {
    calls += 1;
    return { status: 200, data: { status: 0 } };
  };
  const first = appWith(client, { store: createCacheStore(cache) });
  const second = appWith(client, { store: createCacheStore(cache) });

  await withServer(first, async (port) => {
    const response = await postXml(port, SUCCESS_XML);
    assert.equal(response.status, 200);
  });
  await withServer(second, async (port) => {
    const response = await postXml(port, SUCCESS_XML);
    assert.equal(response.status, 200);
  });

  assert.equal(calls, 1);
  assert.equal(shared.get('UMC999|RCP123|CONV-9').status, 'ok');
});

test('ne rappelle pas SelamPay si la transaction a deja ete transmise', async () => {
  let calls = 0;
  const app = appWith(async () => {
    calls += 1;
    return { status: 200, data: 'OK' };
  });

  await withServer(app, async (port) => {
    const first = await postXml(port, SUCCESS_XML);
    const second = await postXml(port, SUCCESS_XML);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
  });

  assert.equal(calls, 1);
});
