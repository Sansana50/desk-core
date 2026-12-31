'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { deriveWakeServiceUrl, smartWakePc } = require('../src/pc-wake');

test('deriveWakeServiceUrl derives sibling :8898 endpoint or honors explicit URL', () => {
  assert.equal(
    deriveWakeServiceUrl({ baseUrl: 'http://192.168.1.100:8899' }),
    'http://192.168.1.100:8898/api/wake-service'
  );
  assert.equal(
    deriveWakeServiceUrl({ baseUrl: 'http://192.168.1.100:8899', wakeServiceUrl: 'http://192.168.1.100:9900' }),
    'http://192.168.1.100:9900/api/wake-service'
  );
});

test('smartWakePc stage 0: returns already-online without sending WOL when Desk Hub is actually up', async () => {
  let wolCalled = false;
  let polled = false;
  const r = await smartWakePc({
    pcNode: { name: 'My-PC', baseUrl: 'http://192.168.1.100:8899', mac: 'AA:BB:CC:DD:EE:FF' },
    fetchImpl: async (url) => {
      if (url.endsWith('/api/health')) {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      throw new Error('should not call wake guard');
    },
    pollPcNodeOnce: async () => { polled = true; },
    sendWakeOnLan: async () => { wolCalled = true; return { mac: 'AA:BB:CC:DD:EE:FF', sent: 4 }; },
    tcpProbe: async () => 'timeout',
    icmpProbe: async () => false
  });
  assert.equal(r.ok, true);
  assert.equal(r.stage, 'already-online');
  assert.equal(r.wolSent, false);
  assert.equal(polled, true);
  assert.equal(wolCalled, false);
});

test('smartWakePc stage 1: wakes Desk Hub service via PC wake-guard without sending WOL', async () => {
  let wolCalled = false;
  let polled = false;
  const r = await smartWakePc({
    pcNode: { name: 'My-PC', baseUrl: 'http://192.168.1.100:8899', mac: 'AA:BB:CC:DD:EE:FF', token: 'tok123' },
    getPcHeaders: () => ({ 'X-DeskHub-Token': 'tok123' }),
    fetchImpl: async (url, opts) => {
      if (url.endsWith('/api/health')) {
        const err = new Error('connect ECONNREFUSED');
        err.cause = { code: 'ECONNREFUSED' };
        throw err;
      }
      if (url.endsWith(':8898/api/wake-service')) {
        assert.equal(opts.headers['X-DeskHub-Token'], 'tok123');
        return { ok: true, status: 200, json: async () => ({ ok: true, started: true, alreadyRunning: false }) };
      }
      throw new Error('unexpected url: ' + url);
    },
    pollPcNodeOnce: async () => { polled = true; },
    sendWakeOnLan: async () => { wolCalled = true; return { mac: 'AA:BB:CC:DD:EE:FF', sent: 4 }; },
    tcpProbe: async () => 'timeout',
    icmpProbe: async () => false
  });
  assert.equal(r.ok, true);
  assert.equal(r.stage, 'service-woken');
  assert.equal(r.serviceWoken, true);
  assert.equal(r.wolSent, false);
  assert.equal(polled, true);
  assert.equal(wolCalled, false);
});

test('smartWakePc stage 1 auth mismatch: reports host online without mis-firing WOL', async () => {
  let wolCalled = false;
  const r = await smartWakePc({
    pcNode: { name: 'My-PC', baseUrl: 'http://192.168.1.100:8899', mac: 'AA:BB:CC:DD:EE:FF' },
    fetchImpl: async (url) => {
      if (url.endsWith('/api/health')) throw new Error('down');
      if (url.endsWith(':8898/api/wake-service')) {
        return { ok: false, status: 401, json: async () => ({ ok: false, authError: true }) };
      }
      throw new Error('unexpected');
    },
    sendWakeOnLan: async () => { wolCalled = true; return { mac: 'AA:BB:CC:DD:EE:FF', sent: 4 }; }
  });
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'service-auth-error');
  assert.equal(r.hostOnline, true);
  assert.equal(r.wolSent, false);
  assert.equal(wolCalled, false);
});

test('smartWakePc stage 2: refuses blind WOL when host is confirmed online (TCP RST or ping) and offers forceWol', async () => {
  let wolCalled = false;
  const r = await smartWakePc({
    pcNode: { name: 'My-PC', baseUrl: 'http://192.168.1.100:8899', mac: 'AA:BB:CC:DD:EE:FF' },
    fetchImpl: async () => { throw new Error('timeout'); },
    tcpProbe: async () => 'refused',
    icmpProbe: async () => false,
    sendWakeOnLan: async () => { wolCalled = true; return { mac: 'AA:BB:CC:DD:EE:FF', sent: 4 }; }
  });
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'host-online-service-down');
  assert.equal(r.hostOnline, true);
  assert.equal(r.canForceWol, true);
  assert.equal(r.wolSent, false);
  assert.equal(wolCalled, false);
});

test('smartWakePc stage 3: sends WOL magic packet only when host is confirmed offline (or forceWol=true)', async () => {
  let wolCalls = 0;
  let markedWaking = false;
  const r1 = await smartWakePc({
    pcNode: { name: 'My-PC', baseUrl: 'http://192.168.1.100:8899', mac: 'AA:BB:CC:DD:EE:FF', broadcast: '192.168.1.255' },
    fetchImpl: async () => { throw new Error('ETIMEDOUT'); },
    tcpProbe: async () => 'timeout',
    icmpProbe: async () => false,
    markWaking: () => { markedWaking = true; },
    sendWakeOnLan: async (mac, opts) => {
      wolCalls += 1;
      assert.equal(mac, 'AA:BB:CC:DD:EE:FF');
      assert.equal(opts.broadcast, '192.168.1.255');
      return { mac, sent: 4 };
    }
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.stage, 'wol-sent');
  assert.equal(r1.wolSent, true);
  assert.equal(markedWaking, true);
  assert.equal(wolCalls, 1);

  const r2 = await smartWakePc({
    pcNode: { name: 'My-PC', baseUrl: 'http://192.168.1.100:8899', mac: 'AA:BB:CC:DD:EE:FF' },
    forceWol: true,
    fetchImpl: async () => { throw new Error('should not fetch when forceWol=true'); },
    sendWakeOnLan: async (mac) => { wolCalls += 1; return { mac, sent: 4 }; }
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.forced, true);
  assert.equal(wolCalls, 2);
});
