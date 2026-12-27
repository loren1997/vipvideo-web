import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import http from 'node:http';
import { catalogTransportIssue, createCatalogSourceRequest, createHomeSourceRequest, createPublicSubtitleRequest, createQuarkDriveRequest, createQuarkMediaRequest, createQuarkSubtitleRequest, createRequest, isPublicAddress, readBuffer, readText, validateUrl } from '../lib/network.mjs';

function response(body = '', statusCode = 200, headers = {}) {
  return Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers });
}

function transport(routes, calls) {
  return (url, options, callback) => {
    const outgoing = new EventEmitter();
    outgoing.destroy = error => queueMicrotask(() => outgoing.emit('error', error));
    outgoing.end = body => queueMicrotask(() => {
      options.lookup(url.hostname, { all: true }, (error, addresses) => {
        assert.equal(error, null);
        calls.push({ url: url.href, options, addresses, body });
        const incoming = routes[url.href]();
        outgoing.emit('response', incoming);
        callback(incoming);
      });
    });
    return outgoing;
  };
}

test('home sources, playlists and media recover only proxy Fake-IP answers and pin public addresses', async () => {
  const calls = [], queries = [];
  const api = 'https://feed.movies.net/api?token=fixture', live = 'http://feed.movies.net:8080/a.m3u8';
  const connect = transport({ [api]: () => response('list'), [live]: () => response('playlist') }, calls);
  let addresses = ['198.18.11.5', '198.19.1.1'];
  const read = createHomeSourceRequest({
    lookup: async () => addresses.map(address => ({ address, family: 4 })),
    dohRequest: async (url, settings) => {
      queries.push(url);
      assert.deepEqual(settings.headers, { accept: 'application/dns-json' });
      assert.equal(settings.followRedirects, false);
      return response(JSON.stringify({ Status: 0, Answer: ['127.0.0.1', '10.0.0.1', '198.18.0.1', '8.8.4.4'].map(data => ({ type: 1, data })) }));
    },
    httpsRequest: connect, httpRequest: connect,
  });
  assert.deepEqual(await Promise.all([read(api).then(readText), read(live).then(readText)]), ['list', 'playlist']);
  assert.deepEqual(queries, ['https://1.1.1.1/dns-query?name=feed.movies.net&type=A']);
  for (const call of calls) assert.deepEqual(call.addresses, [{ address: '8.8.4.4', family: 4 }]);
  addresses = ['198.18.0.1', '192.168.1.1'];
  await assert.rejects(read(api), { code: 'MEDIA_SOURCE_DNS_NONPUBLIC' });
  addresses = ['9.9.9.9'];
  await read(api);
  assert.deepEqual(calls.at(-1).addresses, [{ address: '9.9.9.9', family: 4 }]);
});

test('home fallback excludes local names, private DNS, POST and cross-origin redirects', async () => {
  const calls = [], queries = [], start = 'https://feed.movies.net/start';
  const read = createHomeSourceRequest({
    lookup: async h => [{ address: h === 'feed.movies.net' ? '8.8.8.8' : h === 'home.movies.net' ? '10.10.1.2' : '198.18.0.1', family: 4 }],
    dohRequest: async url => { queries.push(url); return response('{"Status":0,"Answer":[{"type":1,"data":"127.0.0.1"}]}'); },
    httpsRequest: transport({ [start]: () => response('', 302, { location: 'https://redirect.movies.net/' }) }, calls),
  });
  for (const address of ['https://tv.lan/', 'https://server/', 'https://tv.home.arpa/', 'https://nas.local/', 'https://home.movies.net/', start]) {
    await assert.rejects(read(address), { code: 'MEDIA_SOURCE_DNS_NONPUBLIC' });
  }
  await assert.rejects(read('https://post.movies.net/', { method: 'POST' }), { code: 'MEDIA_SOURCE_DNS_NONPUBLIC' });
  assert.equal(queries.length, 0);
  await assert.rejects(read('https://noanswer.movies.net/'), { code: 'CATALOG_DNS_PUBLIC_UNAVAILABLE' });
  assert.equal(queries.length, 1);
  assert.equal(calls.length, 1);
});

test('catalog DNS recovers from fake IPs with one bounded, credential-free request to the public resolver', async () => {
  const url = 'https://api.themoviedb.org/3/movie/1';
  let clock = 1000, addresses = [{ address: '198.18.1.1', family: 4 }];
  const resolutions = [], connections = [];
  const request = createCatalogSourceRequest({ now: () => clock, lookup: async () => addresses,
    dohRequest: async (uri, options) => {
      resolutions.push(uri);
      assert.equal(options.followRedirects, false);
      assert.equal(options.timeout, 2200);
      assert.deepEqual(options.headers, { accept: 'application/dns-json' });
      return response(JSON.stringify({ Status: 0, Answer: [
        { type: 5, data: 'cdn.example.', TTL: 60 },
        { type: 1, data: '192.168.66.33', TTL: 60 },
        { type: 1, data: '203.0.113.3', TTL: 60 },
        { type: 1, data: '8.8.4.4', TTL: 5 },
      ] }));
    }, httpsRequest: transport({ [url]: () => response('ok') }, connections) });
  const read = async () => readText(await request(url, { headers: { Authorization: 'Bearer fixture' } }));
  assert.deepEqual(await Promise.all([read(), read()]), ['ok', 'ok']);
  assert.deepEqual(resolutions, ['https://1.1.1.1/dns-query?name=api.themoviedb.org&type=A']);
  for (const attempt of connections) {
    assert.deepEqual(attempt.addresses, [{ address: '8.8.4.4', family: 4 }]);
    assert.equal(attempt.options.headers.Authorization, 'Bearer fixture');
  }
  await read(); assert.equal(resolutions.length, 1);
  clock += 5001;
  await read(); assert.equal(resolutions.length, 2);
  addresses = [{ address: '8.8.8.8', family: 4 }];
  await read(); assert.equal(resolutions.length, 2);
  assert.deepEqual(connections.at(-1).addresses, addresses);
});

test('catalog DNS never sends unexpected names to the resolver or connects to its private answers', async () => {
  let clock = 1000, checked = 0;
  const request = createCatalogSourceRequest({ now: () => clock,
    lookup: async () => [{ address: '198.18.1.1', family: 4 }],
    dohRequest: async () => { checked++; return response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '127.0.0.1' }] })); },
    httpsRequest: () => assert.fail('Catalog transport must not connect to unverified addresses'),
  });
  await assert.rejects(request('https://image.tmdb.org.example/private'), { status: 403 });
  assert.equal(checked, 0);
  const fail = () => assert.rejects(request('https://m.douban.com/'), error => {
    assert.equal(error.status, 403);
    assert.equal(error.code, 'CATALOG_DNS_PUBLIC_UNAVAILABLE');
    assert.match(catalogTransportIssue(error), /备用 DNS/);
    return true;
  });
  await fail(); await fail(); assert.equal(checked, 1);
  clock += 30_001;
  await fail(); assert.equal(checked, 2);
});

test('Quark media DNS recovery is constrained to verified secure origins and distinguishes blocked DNS results from HTTP', async () => {
  const trusted = 'https://signed.cdn.example', official = 'https://video.quark.cn/feed';
  const resolutions = [], connections = [];
  const request = createQuarkMediaRequest({ lookup: async () => [{ address: '198.18.1.1', family: 4 }],
    dohRequest: async (url, { headers }) => {
      assert.deepEqual(headers, { accept: 'application/dns-json' });
      resolutions.push(url);
      return response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '8.8.4.4' }] }));
    },
    httpsRequest: transport({ [official]: () => response('', 302, { location: trusted + '/part' }), [trusted + '/part']: () => response('ok') }, connections),
  });
  const verifiedDnsOrigins = new Set([trusted]);
  assert.equal(await readText(await request(official, { verifiedDnsOrigins, headers: { cookie: 'fixture-only' } })), 'ok');
  assert.equal(connections[0].options.headers.cookie, 'fixture-only');
  assert.equal(connections[1].options.headers.cookie, undefined);
  for (const url of [trusted + ':8443/part', 'http://video.quark.cn/feed', 'https://video.quark.cn.attacker.example/feed']) {
    await assert.rejects(request(url, { verifiedDnsOrigins }), { status: 403, code: 'MEDIA_SOURCE_DNS_NONPUBLIC', stage: 'dns', transportStage: 'dns' });
  }
  assert.deepEqual(resolutions, ['https://1.1.1.1/dns-query?name=video.quark.cn&type=A', 'https://1.1.1.1/dns-query?name=signed.cdn.example&type=A']);
});

test('catalog DNS retries missing answers only for fixed providers and leaves other DNS failures intact', async () => {
  let code, resolutions = 0;
  const url = 'https://files.tmdb.org/p/exports/catalog.json.gz';
  const request = createCatalogSourceRequest({ lookup: async () => { throw Object.assign(new Error('DNS lookup failed'), { code }); },
    dohRequest: async () => {
      resolutions++;
      return response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '8.8.4.4', TTL: 0 }] }));
    }, httpsRequest: transport({ [url]: () => response('ok') }, []) });
  for (code of ['ENOTFOUND', 'EAI_AGAIN', 'ENODATA']) assert.equal(await readText(await request(url)), 'ok');
  assert.equal(resolutions, 3);
  code = 'ENOTFOUND';
  await assert.rejects(request('https://unknown.example/'), error => error.cause?.code === code);
  code = 'EACCES';
  await assert.rejects(request(url), error => error.cause?.code === code);
  assert.equal(resolutions, 3);
});

test('subtitle APIs and file hosts recover fake IPs without disclosing search terms, headers or download tickets to DNS', async () => {
  const urls = [
    'https://api.subdl.com/api/v2/subtitles/search?film_name=sample', 'https://dl.subdl.com/subtitle/1.zip',
    'https://api.assrt.net/v1/sub/search?q=sample', 'https://file0.assrt.net/download/123456/sample.srt?signature=fixture',
    'https://api.opensubtitles.com/api/v1/download', 'https://www.opensubtitles.com/download/fixture/subfile/sample.srt',
  ];
  const resolutions = [], connections = [];
  const request = createQuarkSubtitleRequest({
    lookup: async () => [{ address: '198.18.2.1', family: 4 }],
    dohRequest: async (uri, options) => {
      resolutions.push(uri);
      assert.deepEqual(options.headers, { accept: 'application/dns-json' });
      assert.equal(options.body, undefined);
      return response(JSON.stringify({ Status: 0, Answer: ['10.0.0.1', '8.8.4.4', '8.8.8.8'].map(data => ({ type: 1, data })) }));
    },
    httpsRequest: transport(Object.fromEntries(urls.map(url => [url, () => response('ok')])), connections),
  });
  for (const url of urls) {
    const post = url === urls[4];
    const settings = post ? { method: 'POST', headers: { 'api-key': 'fixture' }, body: '{"file_id":1}' } : {};
    assert.equal(await readText(await request(url, settings)), 'ok');
    assert.deepEqual(connections.at(-1).addresses.map(row => row.address), post ? ['8.8.4.4'] : ['8.8.4.4', '8.8.8.8']);
  }
  assert.deepEqual(resolutions, urls.map(url => 'https://1.1.1.1/dns-query?name=' + new URL(url).hostname + '&type=A'));
  assert.deepEqual(connections.map(row => row.url), urls);
  assert.equal(connections[4].options.headers['api-key'], 'fixture');
});

test('subtitle requests forbid redirects, unlisted hosts, nonstandard HTTPS and nonpublic DNS fallback', async () => {
  const connections = [], resolutions = [];
  const url = 'https://api.subdl.com/api/v2/subtitles/search';
  const request = createQuarkSubtitleRequest({
    lookup: async host => [{ address: host === 'api.subdl.com' ? '8.8.8.8' : '198.18.1.1', family: 4 }],
    dohRequest: async uri => {
      resolutions.push(uri);
      return response('{"Status":0,"Answer":[{"type":1,"data":"127.0.0.1"}]}');
    },
    httpsRequest: transport({ [url]: () => response('', 302, { location: 'https://dl.subdl.com/' }) }, connections),
  });
  for (const target of ['http://api.assrt.net/', 'https://api.subdl.com:8443/', 'https://file1.assrt.net/', 'https://www.opensubtitles.com.invalid/']) {
    await assert.rejects(request(target), { status: 400 });
  }
  await assert.rejects(request(url, { followRedirects: true }), /不允许重定向/);
  assert.equal(resolutions.length, 0);
  await assert.rejects(request('https://dl.subdl.com/'), { code: 'CATALOG_DNS_PUBLIC_UNAVAILABLE', status: 403 });
  assert.equal(resolutions.length, 1);
  assert.equal(connections.length, 1);
});

test('anonymous subtitle requests recover only fixed hosts and discard caller credentials, methods and bodies', async () => {
  const urls = [
    'https://v3-cinemeta.strem.io/meta/movie/tt1234567.json',
    'https://opensubtitles-v3.strem.io/subtitles/movie/tt1234567.json',
    'https://subs5.strem.io/fixture.srt',
  ];
  const connections = [], resolutions = [], timeouts = [];
  const request = createPublicSubtitleRequest({
    lookup: async () => [{ address: '198.18.1.1', family: 4 }],
    dohRequest: async (uri, options) => {
      resolutions.push(uri);
      assert.deepEqual(options.headers, { accept: 'application/dns-json' });
      assert.equal(options.body, undefined);
      return response('{"Status":0,"Answer":[{"type":1,"data":"10.0.0.1"},{"type":1,"data":"8.8.4.4"}]}');
    },
    httpsRequest: transport(Object.fromEntries(urls.map(url => [url, () => Object.assign(response('ok'), {
      setTimeout: ms => timeouts.push(ms),
    })])), connections),
  });
  const signal = new AbortController().signal;
  for (const url of urls) {
    const result = await request(url, {
      signal, timeout: 2876, method: 'POST', body: 'private',
      headers: { Authorization: 'private', Cookie: 'private', 'api-key': 'private', 'user-agent': 'private', accept: 'private' },
    });
    assert.equal(await readText(result), 'ok');
    const { options, addresses, body } = connections.at(-1);
    assert.deepEqual(addresses, [{ address: '8.8.4.4', family: 4 }]);
    assert.equal(options.signal, signal);
    assert.equal(options.method, 'GET');
    assert.equal(body, undefined);
    assert.deepEqual(options.headers, {
      'accept-encoding': 'identity', 'user-agent': 'VipVideo v1.0',
      accept: url === urls[2] ? 'text/plain, application/x-subrip, application/octet-stream' : 'application/json',
    });
  }
  assert.deepEqual(timeouts, [2876, 2876, 2876]);
  assert.deepEqual(resolutions, urls.map(url => 'https://1.1.1.1/dns-query?name=' + new URL(url).hostname + '&type=A'));
});

test('anonymous subtitle requests isolate keyed providers, refuse redirects and fail closed on reserved DNS answers', async () => {
  const connections = [], resolutions = [];
  const url = 'https://v3-cinemeta.strem.io/';
  const request = createPublicSubtitleRequest({
    lookup: async host => [{ address: host === 'v3-cinemeta.strem.io' ? '8.8.8.8' : '198.18.1.1', family: 4 }],
    dohRequest: async uri => {
      resolutions.push(uri);
      return response('{"Status":0,"Answer":[{"type":1,"data":"127.0.0.1"}]}');
    },
    httpsRequest: transport({ [url]: () => response('', 302, { location: 'https://subs5.strem.io/' }) }, connections),
  });
  for (const target of ['http://v3-cinemeta.strem.io/', 'https://subs5.strem.io:8443/', 'https://subs4.strem.io/',
    'https://opensubtitles-v3.strem.io.invalid/', 'https://api.opensubtitles.com/', 'https://user@subs5.strem.io/']) {
    await assert.rejects(request(target), { status: 400 });
  }
  const keyed = createQuarkSubtitleRequest({ lookup: async () => assert.fail('anonymous host reached keyed transport') });
  await assert.rejects(keyed(url), { status: 400 });
  await assert.rejects(request(url, { followRedirects: true }), /不允许重定向/);
  assert.equal(resolutions.length, 0);
  await assert.rejects(request('https://subs5.strem.io/'), { code: 'CATALOG_DNS_PUBLIC_UNAVAILABLE', status: 403 });
  assert.equal(resolutions.length, 1);
  assert.equal(connections.length, 1);
});

test('Quark Drive reads recover a public API address without sending credentials to DNS or following redirects', async () => {
  const list = 'https://drive.quark.cn/1/clouddrive/file/sort?pdir_fid=private-folder';
  const save = 'https://drive-h.quark.cn/1/clouddrive/share/sharepage/save';
  const cookie = '__kp=fixture-only';
  const resolutions = [], connections = [];
  let redirect = false;
  const request = createQuarkDriveRequest({
    lookup: async () => [{ address: '198.18.1.1', family: 4 }],
    dohRequest: async (uri, options) => {
      resolutions.push(uri);
      assert.deepEqual(options.headers, { accept: 'application/dns-json' });
      assert.equal(options.body, undefined);
      return response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '10.1.0.9' }, { type: 1, data: '8.8.4.4' }, { type: 1, data: '8.8.8.8' }] }));
    },
    httpsRequest: transport({
      [list]: () => redirect ? response('', 302, { location: 'https://elsewhere.example/' }) : response('ok'),
      [save]: () => response('ok'),
    }, connections),
  });
  assert.equal(await readText(await request(list, { headers: { cookie } })), 'ok');
  assert.deepEqual(connections[0].addresses, [{ address: '8.8.4.4', family: 4 }, { address: '8.8.8.8', family: 4 }]);
  assert.equal(connections[0].options.headers.cookie, cookie);
  redirect = true;
  await assert.rejects(request(list, { headers: { cookie }, followRedirects: true }), /不允许重定向/);
  for (const target of ['http://drive.quark.cn/1/clouddrive/file/sort', 'https://drive.quark.cn.example/1/clouddrive/file/sort', 'https://drive.quark.cn/other', 'https://drive.quark.cn:8000/1/clouddrive/file/sort']) {
    await assert.rejects(request(target, { headers: { cookie } }), { status: 400 });
  }
  await readText(await request(save, { method: 'POST', body: '{}', headers: { cookie } }));
  assert.deepEqual(connections.at(-1).addresses, [{ address: '8.8.4.4', family: 4 }]);
  assert.equal(connections.length, 3);
  assert.deepEqual(resolutions, ['https://1.1.1.1/dns-query?name=drive.quark.cn&type=A', 'https://1.1.1.1/dns-query?name=drive-h.quark.cn&type=A']);
});

test('Quark recovers a temporary DNS failure before sending a single authenticated API POST', async () => {
  const target = 'https://drive.quark.cn/1/clouddrive/file/v2/play';
  const connections = [], queries = [];
  const request = createQuarkDriveRequest({
    lookup: async () => [{ address: '198.18.1.1', family: 4 }],
    dohRequest: async (url, options) => {
      queries.push({ url, headers: options.headers, body: options.body });
      if (queries.length === 1) throw Object.assign(new Error('DNS timeout'), { code: 'MEDIA_SOURCE_TIMEOUT' });
      return response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '127.0.0.1' }, { type: 1, data: '8.8.4.4' }] }));
    },
    httpsRequest: transport({ [target]: () => response('ok') }, connections),
  });
  const options = { method: 'POST', headers: { cookie: 'test-only' }, body: '{"fid":"fixture"}' };
  assert.equal(await readText(await request(target, options)), 'ok');
  assert.equal(connections.length, 1);
  assert.deepEqual(connections[0].addresses, [{ address: '8.8.4.4', family: 4 }]);
  assert.equal(connections[0].body, options.body);
  assert.deepEqual(queries, Array(2).fill({ url: 'https://1.1.1.1/dns-query?name=drive.quark.cn&type=A',
    headers: { accept: 'application/dns-json' }, body: undefined }));
});

test('Quark media coalesces DNS failures but allows a new lookup on the 700 ms player retry', async () => {
  const target = 'https://media.pds.quark.cn/file?signature=fixture';
  let clock = 1000, queries = 0;
  const connections = [];
  const request = createQuarkMediaRequest({ now: () => clock, lookup: async () => [],
    dohRequest: async () => {
      queries++;
      if (queries === 1) return response('', 503);
      if (queries === 2) return response('{"Status":2}');
      return response(JSON.stringify({ Status: 0, Answer: [{ type: 1, data: '8.8.8.8' }] }));
    }, httpsRequest: transport({ [target]: () => response('ok') }, connections),
  });
  const fail = () => assert.rejects(request(target), { code: 'CATALOG_DNS_PUBLIC_UNAVAILABLE', stage: 'dns' });
  await Promise.all([fail(), fail()]);
  await fail();
  assert.equal(queries, 2); assert.equal(connections.length, 0);
  clock += 700;
  assert.equal(await readText(await request(target)), 'ok');
  assert.equal(queries, 3); assert.equal(connections.length, 1);
});

test('Quark DNS recovery respects cancellation, short budgets, rate limits and nonpublic answers', async () => {
  for (const mode of ['aborted', 'short', 'denied', 'limited', 'private', 'nxdomain']) {
    let queries = 0;
    const controller = new AbortController();
    const request = createQuarkDriveRequest({ lookup: async () => [],
      dohRequest: async () => {
        queries++;
        if (mode === 'aborted') controller.abort();
        if (mode === 'private') return response('{"Status":0,"Answer":[{"type":1,"data":"10.0.0.1"}]}');
        if (mode === 'nxdomain') return response('{"Status":3}');
        return response('', mode === 'denied' ? 403 : mode === 'limited' ? 429 : 503);
      }, httpsRequest: () => assert.fail('no unverified address may reach the transport'),
    });
    await assert.rejects(request('https://drive.quark.cn/1/clouddrive/file/sort',
      { timeout: mode === 'short' ? 1000 : 8000, signal: controller.signal }));
    assert.equal(queries, 1, mode);
  }
});

test('address fallback uses at most two distinct public candidates and isolates changed DNS sets', async () => {
  let records = [{ address: '127.0.0.1', family: 4 }, { address: '8.8.8.8', family: 4 }, { address: '8.8.8.8', family: 4 }, { address: '1.1.1.1', family: 4 }, { address: '9.9.9.9', family: 4 }];
  const calls = [], url = 'https://cdn.example/video', request = createRequest({ lookup: async () => records, httpsRequest: transport({ [url]: () => response('ok') }, calls) });
  await readText(await request(url, { addressFallback: true }));
  assert.deepEqual(calls[0].addresses, [{ address: '8.8.8.8', family: 4 }, { address: '1.1.1.1', family: 4 }]);
  const pinned = await Promise.all([false, true].map(all => new Promise(resolve => {
    let returned = false;
    calls[0].options.lookup('cdn.example', { all }, (...args) => resolve({ returned, args }));
    returned = true;
  })));
  assert.deepEqual(pinned, [
    { returned: true, args: [null, '8.8.8.8', 4] },
    { returned: true, args: [null, calls[0].addresses] },
  ]);
  assert.equal(calls[0].options.autoSelectFamily, true);
  const firstKey = calls[0].options.agent.getName(calls[0].options);
  records = [{ address: '8.8.8.8', family: 4 }, { address: '9.9.9.9', family: 4 }];
  await readText(await request(url, { addressFallback: true }));
  assert.notEqual(calls[1].options.agent.getName(calls[1].options), firstKey);
  assert.match(calls[1].options.validatedAddress, /4\/8\.8\.8\.8,4\/9\.9\.9\.9/);
  for (const options of [{}, { method: 'POST', body: 'x', addressFallback: true }]) {
    await readText(await request(url, options));
    assert.deepEqual(calls.at(-1).addresses, [records[0]]); assert.equal(calls.at(-1).options.autoSelectFamily, false);
  }
  const before = calls.length; records = [{ address: '127.0.0.1', family: 4 }, { address: '10.0.0.1', family: 4 }];
  await assert.rejects(request(url, { addressFallback: true }), { status: 403 }); assert.equal(calls.length, before);
});

test('native address fallback sends one HTTP request and never retries an already connected slow response', { timeout: 5000 }, async t => {
  let hits = 0;
  const server = http.createServer((_req, res) => { hits++; setTimeout(() => res.end('ok'), 60); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  for (const fallback of [true, false]) {
    let attempts, nativeRequest, agent; const before = hits;
    const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }, { address: '1.1.1.1', family: 4 }],
      httpRequest: (url, options, callback) => {
        agent = options.agent;
        // Only the injected transport maps the validated public fixture addresses to owned loopback endpoints.
        nativeRequest = http.request({ ...options, hostname: url.hostname, port: server.address().port, autoSelectFamilyAttemptTimeout: 10,
          lookup: (host, lookupOptions, done) => options.lookup(host, lookupOptions, (error, addresses) => {
            assert.equal(error, null); assert.equal(addresses.length, 2);
            const local = fallback ? [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]
              : [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
            process.nextTick(done, null, local);
          }),
        }, incoming => { attempts = nativeRequest.socket.autoSelectFamilyAttemptedAddresses.length; callback(incoming); });
        return nativeRequest;
      },
    });
    try {
      assert.equal(await readText(await request('http://cdn.example/video', { addressFallback: true, timeout: 2000 })), 'ok');
      assert.equal(hits - before, 1); assert.equal(attempts, fallback ? 2 : 1);
    } finally { agent?.destroy(); }
  }
});

test('fixed-origin POST sends a bounded body and never follows redirects with credentials', async () => {
  const calls = [];
  const routes = { 'https://cloud.example/api': () => response('ok'), 'https://cloud.example/redirect': () => response('', 302, { location: 'https://other.example/capture' }) };
  const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpsRequest: transport(routes, calls) });
  const incoming = await request('https://cloud.example/api', { method: 'POST', body: '{"fid":"safe"}', followRedirects: false, headers: { Cookie: 'session=test' } });
  assert.equal(await readText(incoming), 'ok'); assert.equal(calls[0].body, '{"fid":"safe"}');
  await assert.rejects(request('https://cloud.example/redirect', { method: 'POST', body: '{}', headers: { Cookie: 'session=test' } }), /不允许重定向/);
  assert.equal(calls.length, 2);
  for (const options of [{ method: 'GET', body: 'bad' }, { method: 'POST', body: {} }, { method: 'POST', body: 'x'.repeat(65537) }]) await assert.rejects(request('https://cloud.example/api', options), { status: 400 });
});

test('cross-origin redirects strip sensitive headers and explicit redirect refusal reaches no new host', async () => {
  const calls = [];
  const routes = { 'https://cloud.example/start': () => response('', 302, { location: 'https://cdn.example/file' }), 'https://cdn.example/file': () => response('data') };
  const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpsRequest: transport(routes, calls) });
  const incoming = await request('https://cloud.example/start', { headers: { cOOkie: 'secret', Authorization: 'secret', 'Proxy-Authorization': 'secret', Range: 'bytes=0-10' } });
  assert.equal(await readText(incoming), 'data');
  assert.equal(calls[1].options.headers.cOOkie, undefined); assert.equal(calls[1].options.headers.Authorization, undefined);
  assert.equal(calls[1].options.headers['Proxy-Authorization'], undefined); assert.equal(calls[1].options.headers.Range, 'bytes=0-10');
  await assert.rejects(request('https://cloud.example/start', { followRedirects: false }), /不允许重定向/);
  assert.equal(calls.length, 3);
});

test('rejects private, documentation, multicast and mapped private addresses', () => {
  for (const ip of ['0.1.2.3', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.1.1', '172.31.1.1', '192.168.0.1', '192.0.0.8', '192.0.2.1', '192.88.99.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fc00::1', 'ff02::1', '2001:db8::1', '2001::1', '2002:7f00:1::', '3fff::1', '::ffff:127.0.0.1', '::ffff:c0a8:1', 'invalid']) assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ['1.1.1.1', '8.8.8.8', '172.32.0.1', '2001:4860:4860::8888', '2606:4700:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPublicAddress(ip), true, ip);
});

test('URL validation rejects credentials, unsafe protocols and obfuscated private literals', () => {
  for (const url of ['file:///etc/passwd', 'ftp://video.example/file', 'https://user:secret@video.example/', 'not-a-url']) assert.throws(() => validateUrl(url), { status: 400 });
  for (const url of ['http://localhost/', 'http://video.localhost/', 'http://2130706433/', 'http://0x7f000001/', 'http://[::ffff:127.0.0.1]/']) assert.throws(() => validateUrl(url), { status: 403 });
  assert.equal(validateUrl('https://media.example/movie.m3u8?token=a%2Fb&x=1#part').href, 'https://media.example/movie.m3u8?token=a%2Fb&x=1');
});

test('pins the validated DNS address and validates every redirect', async () => {
  const calls = [];
  const routes = {
    'https://source.example/api': () => response('', 302, { location: 'https://cdn.example/list?key=1' }),
    'https://cdn.example/list?key=1': () => response('ok'),
  };
  const lookupCalls = [];
  const safeRequest = createRequest({ lookup: async hostname => { lookupCalls.push(hostname); return [{ address: '2606:4700:4700::1111', family: 6 }, { address: '8.8.8.8', family: 4 }]; }, httpsRequest: transport(routes, calls) });
  const result = await safeRequest('https://source.example/api');
  assert.deepEqual(lookupCalls, ['source.example', 'cdn.example']);
  assert.deepEqual(calls[0].addresses, [{ address: '8.8.8.8', family: 4 }]);
  assert.equal(calls[0].options.agent.keepAlive, true);
  assert.equal(result.finalUrl, 'https://cdn.example/list?key=1');
  assert.equal(await readText(result), 'ok');
});

test('reuses bounded media connections only for the same validated address while rechecking DNS', async t => {
  let connections = 0, lookups = 0, requests = 0;
  const server = http.createServer((_req, res) => { requests++; res.end('part'); });
  server.on('connection', () => connections++);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const agents = new Set(), addresses = ['8.8.8.8', '8.8.8.8', '1.1.1.1', '10.0.0.1'];
  const request = createRequest({ lookup: async () => [{ address: addresses[lookups++], family: 4 }],
    httpRequest: (url, options, callback) => {
      agents.add(options.agent);
      return http.request({ ...options, hostname: '127.0.0.1', port: server.address().port, path: url.pathname }, callback);
    } });
  t.after(async () => { for (const agent of agents) agent?.destroy?.(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  for (let index = 0; index < 3; index++) assert.equal(await readText(await request('http://cdn.example/part.ts')), 'part');
  await assert.rejects(request('http://cdn.example/part.ts'), { status: 403 });
  assert.equal(lookups, 4, 'Every media request still validates current DNS records');
  assert.equal(requests, 3, 'A later private DNS answer must not reuse an existing public socket');
  assert.equal(connections, 2, 'The first two segments reuse a connection; a different validated IP uses a new one');
  assert.equal(agents.size, 1);
  const [agent] = agents;
  assert.equal(agent.keepAlive, true);
  assert.ok(agent.maxSockets <= 8 && agent.maxTotalSockets <= 32 && agent.maxFreeSockets <= 2);
});

test('aborting while waiting for response headers releases the outgoing media connection', async t => {
  let received, closed;
  const entered = new Promise(resolve => { received = resolve; }), disconnected = new Promise(resolve => { closed = resolve; });
  const server = http.createServer(req => { req.on('close', closed); received(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const agents = new Set();
  const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpRequest: (url, options, callback) => {
    agents.add(options.agent);
    return http.request({ ...options, hostname: '127.0.0.1', port: server.address().port, path: url.pathname }, callback);
  } });
  t.after(async () => { for (const agent of agents) agent?.destroy?.(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const controller = new AbortController(), pending = request('http://cdn.example/slow.ts', { signal: controller.signal, timeout: 200 });
  await entered; controller.abort();
  await assert.rejects(pending, error => error.cause?.code === 'ABORT_ERR');
  await disconnected;
});

test('mixed DNS pins only a public answer and never connects to reserved answers or private redirect targets', async () => {
  const mixedCalls = [];
  const mixed = createRequest({ lookup: async () => [{ address: '10.0.0.1', family: 4 }, { address: '2001:db8::1', family: 6 }, { address: '8.8.8.8', family: 4 }], httpsRequest: transport({ 'https://source.example/': () => response('ok') }, mixedCalls) });
  assert.equal(await readText(await mixed('https://source.example/')), 'ok');
  assert.deepEqual(mixedCalls[0].addresses, [{ address: '8.8.8.8', family: 4 }]);
  assert.equal(mixedCalls[0].options.validatedAddress, '8.8.8.8');
  let count = 0;
  const privateOnly = createRequest({ lookup: async () => [{ address: '198.18.0.1', family: 4 }, { address: '::ffff:127.0.0.1', family: 6 }], httpsRequest: () => { count++; } });
  await assert.rejects(privateOnly('https://source.example/'), { status: 403 });
  assert.equal(count, 0);
  const calls = [];
  const redirect = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpsRequest: transport({ 'https://source.example/': () => response('', 302, { location: 'http://127.0.0.1/admin' }) }, calls) });
  await assert.rejects(redirect('https://source.example/'), { status: 403 });
  assert.equal(calls.length, 1);
});

test('limits redirect loops and reports DNS timeout', async () => {
  const calls = [];
  const looping = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpsRequest: transport({ 'https://source.example/': () => response('', 302, { location: '/' }) }, calls) });
  await assert.rejects(looping('https://source.example/'), /重定向次数过多/);
  assert.equal(calls.length, 4);
  const hanging = createRequest({ lookup: () => new Promise(() => {}) });
  await assert.rejects(hanging('https://source.example/', { timeout: 10 }), { status: 502, code: 'MEDIA_SOURCE_TIMEOUT', stage: 'dns', message: '影视源请求超时' });
});

test('media timeouts distinguish waiting for headers from an idle body and close the socket', { timeout: 2000 }, async t => {
  const sockets = new Set(), agents = new Set(); let hits = 0;
  const server = http.createServer((req, res) => {
    hits++;
    if (req.url === '/body') { res.writeHead(206, { 'Content-Length': '2', 'Content-Range': 'bytes 0-1/20' }); res.flushHeaders(); }
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpRequest: (url, options, callback) => {
    agents.add(options.agent);
    return http.request({ ...options, hostname: '127.0.0.1', port: server.address().port, path: url.pathname }, callback);
  } });
  t.after(async () => {
    const closed = [...sockets].map(socket => new Promise(resolve => socket.once('close', resolve)));
    for (const agent of agents) agent.destroy(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve)); await Promise.all(closed); assert.equal(sockets.size, 0);
  });
  await assert.rejects(request('http://cdn.example/headers', { timeout: 80 }),
    { status: 502, code: 'MEDIA_SOURCE_TIMEOUT', stage: 'headers', message: '影视源请求超时' });
  const incoming = await request('http://cdn.example/body', { timeout: 80 });
  assert.equal(incoming.statusCode, 206);
  await assert.rejects(readText(incoming),
    { status: 502, code: 'MEDIA_SOURCE_TIMEOUT', stage: 'body', message: '影视源读取超时' });
  assert.equal(incoming.destroyed, true); assert.equal(hits, 2, 'timeouts must not automatically replay media requests');
});

test('bounded byte reads preserve non-UTF8 subtitle encodings through compression', async () => {
  const bytes = Buffer.from([0xff, 0xfe, 0x2d, 0x4e]);
  const encoded = Object.assign(Readable.from([gzipSync(bytes)]), { headers: { 'content-encoding': 'gzip' } });
  assert.deepEqual(await readBuffer(encoded), bytes);
  const tooLarge = Object.assign(Readable.from([gzipSync(bytes)]), { headers: { 'content-encoding': 'gzip' } });
  await assert.rejects(readBuffer(tooLarge, bytes.length - 1), /响应过大/);
  assert.equal(tooLarge.destroyed, true);
});

test('limits decoded response size and reads gzip JSON', async () => {
  const encoded = Object.assign(Readable.from([gzipSync('{"list":[]}')]), { headers: { 'content-encoding': 'gzip' } });
  assert.equal(await readText(encoded), '{"list":[]}');
  await assert.rejects(readText(response('oversized'), 4), /响应过大/);
  const compressed = Object.assign(Readable.from([gzipSync('a'.repeat(1000))]), { headers: { 'content-encoding': 'gzip' } });
  await assert.rejects(readText(compressed, 100), /响应过大/);
});

function resetTransport(steps, calls) {
  return (url, options, callback) => {
    const step = steps[calls.length]; assert.ok(step, 'unexpected network attempt');
    const outgoing = new EventEmitter(); outgoing.reusedSocket = step.reused === true;
    outgoing.destroy = error => { if (outgoing.destroyed) return; outgoing.destroyed = true; queueMicrotask(() => outgoing.emit('error', error)); };
    const abort = () => outgoing.destroy(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }));
    const cleanup = () => options.signal?.removeEventListener('abort', abort);
    options.signal?.addEventListener('abort', abort, { once: true });
    outgoing.once('error', cleanup); outgoing.once('response', cleanup);
    outgoing.end = () => queueMicrotask(() => {
      if (step.socket) outgoing.emit('socket', step.socket);
      step.before?.();
      if (outgoing.destroyed || step.stall) return;
      if (step.error) return outgoing.emit('error', Object.assign(new Error('fixture reset'), { code: step.error }));
      const incoming = step.incoming || response('ok', step.status || 200, step.headers);
      outgoing.emit('response', incoming); callback(incoming);
    });
    calls.push({ url: url.href, options, outgoing }); return outgoing;
  };
}

test('header timeout diagnostics distinguish queued, TCP, TLS and connected waits without exposing addresses', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stage of ['queued', 'connect', 'tls', 'headers']) {
    const socket = stage === 'queued' ? undefined : Object.assign(new EventEmitter(), {
      connecting: true, encrypted: true, authorized: false,
      autoSelectFamilyAttemptedAddresses: stage === 'tls' ? ['private-first', 'private-second'] : ['private-first'],
    });
    const calls = [], request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }, { address: '1.1.1.1', family: 4 }],
      httpsRequest: resetTransport([{ stall: true, socket, before: () => {
        if (stage === 'tls' || stage === 'headers') { socket.connecting = false; socket.emit('connect'); }
        if (stage === 'headers') { socket.authorized = true; socket.emit('secureConnect'); }
      } }], calls) });
    const pending = request('https://cdn.example/video?token=private-secret', { addressFallback: true, timeout: 1000 });
    await new Promise(resolve => setImmediate(resolve)); t.mock.timers.tick(1000);
    await assert.rejects(pending, error => {
      assert.equal(error.code, 'MEDIA_SOURCE_TIMEOUT'); assert.equal(error.stage, 'headers'); assert.equal(error.transportStage, stage);
      assert.equal(error.connectionAttempts, stage === 'queued' ? 0 : stage === 'tls' ? 2 : 1);
      assert.doesNotMatch(JSON.stringify(error), /private|secret|cdn|8\.8|1\.1/); return true;
    });
    assert.equal(calls.length, 1); assert.equal(socket?.listenerCount('connect') || 0, 0); assert.equal(socket?.listenerCount('secureConnect') || 0, 0);
  }
});

test('slow sequential ranges share a single fresh retry and the original header deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const settings = { headers: { range: 'bytes=8388608-16777215' }, timeout: 20_000, addressFallback: true, retrySlowRange: true };
  for (const stall of [false, true]) {
    const calls = [];
    const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }, { address: '1.1.1.1', family: 4 }],
      httpsRequest: resetTransport([{ stall: true }, { stall, status: 206 }], calls) });
    const pending = request('https://cdn.example/video', settings);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(4999);
    assert.equal(calls.length, 1);
    t.mock.timers.tick(1);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].outgoing.destroyed, true);
    assert.equal(calls[1].options.agent.keepAlive, false);
    assert.equal(calls[1].options.validatedAddress, '1.1.1.1');
    assert.equal(calls[1].options.headers.range, settings.headers.range);
    if (stall) {
      t.mock.timers.tick(14999);
      assert.ok(!calls[1].outgoing.destroyed);
      t.mock.timers.tick(1);
      await assert.rejects(pending, { code: 'MEDIA_SOURCE_TIMEOUT' });
    } else assert.equal((await pending).statusCode, 206);
    assert.equal(calls.length, 2);
  }
});

test('an active range can recover once from a fresh socket reset or invalid headers before delivering bytes', async () => {
  const options = { headers: { range: 'bytes=8-9' }, timeout: 20_000, retrySlowRange: true, addressFallback: true };
  const valid = { status: 206, headers: { 'content-range': 'bytes 8-9/100', 'content-length': '2' } };
  for (const first of [
    { error: 'ECONNRESET' }, { error: 'EPIPE' },
    { incoming: response('not the requested bytes', 200) },
    { incoming: response('xx', 206, { 'content-range': 'bytes 0-1/100' }) },
    { incoming: response('xx', 206, { 'content-range': 'bytes 8-9/100', 'content-length': '3' }) },
  ]) {
    const calls = [];
    const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }],
      httpsRequest: resetTransport([first, valid], calls) });
    const incoming = await request('https://cdn.example/video', options);
    assert.equal(incoming.statusCode, 206);
    assert.equal(await readText(incoming), 'ok');
    assert.equal(calls.length, 2);
    if (first.incoming) assert.equal(first.incoming.destroyed, true);
    assert.equal(calls[1].options.agent.keepAlive, false);
    assert.equal(calls[1].options.headers.range, options.headers.range);
    assert.equal(calls[1].options.validatedAddress, '8.8.8.8');
  }
});

test('range recovery shares one retry across resets and malformed replies, leaving final validation to the bridge', async () => {
  const settings = { headers: { range: 'bytes=8-9' }, timeout: 20_000, retrySlowRange: true, addressFallback: true };
  for (const steps of [
    [{ error: 'ECONNRESET' }, { status: 200 }], [{ status: 200 }, { status: 200 }],
    [{ status: 416 }], [{ status: 206, headers: { 'content-range': 'bytes 8-9/10' } }],
    [{ error: 'CERT_HAS_EXPIRED' }],
  ]) {
    const calls = [];
    const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }, { address: '1.1.1.1', family: 4 }],
      httpsRequest: resetTransport(steps, calls) });
    const pending = request('https://cdn.example/video', settings);
    if (steps[0].error === 'CERT_HAS_EXPIRED') await assert.rejects(pending, { transportCode: 'CERT_HAS_EXPIRED' });
    else {
      const incoming = await pending;
      assert.equal(incoming.statusCode, steps.at(-1).status);
      incoming.destroy();
    }
    assert.equal(calls.length, steps.length);
    if (steps.length === 2) assert.equal(calls[1].options.validatedAddress, '1.1.1.1');
  }
});

test('slow range recovery never retries an HTTP rejection, cancellation or a non-range request', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  for (const mode of ['denied', 'cancelled', 'ordinary']) {
    const calls = [], controller = new AbortController();
    const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }],
      httpsRequest: resetTransport([{ stall: mode !== 'denied', status: 403 }], calls) });
    const pending = request('https://cdn.example/video', { signal: controller.signal, timeout: 20_000, addressFallback: true,
      retrySlowRange: true, headers: mode === 'ordinary' ? {} : { range: 'bytes=10-20' } });
    await new Promise(resolve => setImmediate(resolve));
    if (mode === 'denied') assert.equal((await pending).statusCode, 403);
    else {
      if (mode === 'ordinary') t.mock.timers.tick(6000);
      assert.ok(!calls[0].outgoing.destroyed);
      controller.abort();
      await assert.rejects(pending, error => error.cause?.code === 'ABORT_ERR');
    }
    assert.equal(calls.length, 1);
  }
});

test('reused GET and HEAD resets retry once on a fresh bounded agent with the same pinned address and Range', async () => {
  for (const method of ['GET', 'HEAD']) {
    const calls = []; let lookups = 0;
    const request = createRequest({ lookup: async () => { lookups++; return [{ address: '8.8.8.8', family: 4 }]; },
      httpsRequest: resetTransport([{ reused: true, error: 'ECONNRESET' }, {}], calls) });
    assert.equal(await readText(await request('https://cdn.example/video.mp4', { method, headers: { Range: 'bytes=100-199', Cookie: 'fixture=only' } })), 'ok');
    assert.equal(calls.length, 2); assert.equal(lookups, 1);
    const [first, retry] = calls.map(call => call.options);
    assert.equal(retry.method, method); assert.equal(retry.validatedAddress, first.validatedAddress);
    assert.equal(retry.headers.Range, first.headers.Range); assert.equal(retry.headers.Cookie, first.headers.Cookie);
    assert.notEqual(retry.agent, first.agent); assert.equal(retry.agent.keepAlive, false);
    assert.equal(retry.agent.maxSockets, 6); assert.equal(retry.agent.maxTotalSockets, 24);
    assert.equal(retry.headers.connection, 'close');
    for (const options of [first, retry]) options.lookup('cdn.example', {}, (error, address) => { assert.equal(error, null); assert.equal(address, '8.8.8.8'); });
  }
});

test('stale-socket recovery never retries POST, new sockets, unrelated errors or upstream HTTP statuses', async () => {
  for (const step of [
    { reused: true, error: 'ECONNRESET', method: 'POST' }, { error: 'ECONNRESET' },
    ...['EPIPE', 'ETIMEDOUT', 'ABORT_ERR', 'CERT_HAS_EXPIRED'].map(error => ({ reused: true, error })),
    { reused: true, status: 429 }, { reused: true, status: 502 },
  ]) {
    const calls = [], request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpsRequest: resetTransport([step], calls) });
    const pending = request('https://cdn.example/video.mp4', { method: step.method || 'GET' });
    if (step.error) await assert.rejects(pending, error => error.cause?.code === step.error);
    else { const incoming = await pending; assert.equal(incoming.statusCode, step.status); incoming.destroy(); }
    assert.equal(calls.length, 1);
  }
});

test('opt-in range requests retry a fresh TLS reset on a different verified address of the same origin', async () => {
  const first = { address: '8.8.8.8', family: 4 }, alternate = { address: '1.1.1.1', family: 4 };
  const target = 'https://cdn.example/video.mkv?token=private-token', headers = { range: 'bytes=0-99', cookie: 'private-cookie' };
  for (const retryError of [undefined, 'ETIMEDOUT']) {
    const calls = [], socket = Object.assign(new EventEmitter(), { encrypted: true, remoteAddress: first.address });
    const request = createRequest({ lookup: async () => [first, { address: '127.0.0.1', family: 4 }, alternate],
      httpsRequest: resetTransport([{ socket, error: 'ECONNRESET' }, { socket, error: retryError }], calls) });
    const pending = request(target, { headers, addressFallback: true });
    if (retryError) {
      await assert.rejects(pending, error => {
        assert.equal(error.cause?.code, retryError);
        assert.equal(error.transportCode, retryError);
        assert.equal(error.stage, 'headers');
        assert.equal(error.transportStage, 'tls');
        assert.equal(error.connectionAttempts, 2);
        assert.doesNotMatch(JSON.stringify(error), /private|cdn|8\.8|1\.1/);
        return true;
      });
    } else assert.equal(await readText(await pending), 'ok');
    assert.equal(calls.length, 2);
    const [initial, retry] = calls;
    assert.equal(initial.options.validatedAddress, '4/8.8.8.8,4/1.1.1.1');
    assert.equal(retry.options.validatedAddress, alternate.address);
    assert.equal(retry.options.autoSelectFamily, false);
    assert.equal(retry.options.headers.range, headers.range);
    assert.equal(retry.options.headers.cookie, headers.cookie);
    assert.equal(retry.url, initial.url);
  }
});

test('validated alternates do not retry HTTP rejection or a certificate error', async () => {
  for (const step of [{ status: 403 }, { error: 'ERR_TLS_CERT_ALTNAME_INVALID' }]) {
    const calls = [];
    const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }, { address: '1.1.1.1', family: 4 }],
      httpsRequest: resetTransport([step], calls) });
    const pending = request('https://cdn.example/video', { addressFallback: true });
    if (step.error) await assert.rejects(pending, { transportCode: step.error });
    else {
      const incoming = await pending;
      assert.equal(incoming.statusCode, 403);
      incoming.destroy();
    }
    assert.equal(calls.length, 1);
  }
});

test('a fresh reset gets no second retry and redirects do not renew the recovery allowance or credentials', async () => {
  for (const redirect of [false, true]) {
    const calls = [], steps = [{ reused: true, error: 'ECONNRESET' }, redirect
      ? { status: 302, headers: { location: 'https://other.example/video.mp4' } } : { error: 'ECONNRESET' }];
    if (redirect) steps.push({ reused: true, error: 'ECONNRESET' });
    const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpsRequest: resetTransport(steps, calls) });
    await assert.rejects(request('https://cdn.example/video.mp4', { headers: { Cookie: 'fixture=only', Authorization: 'fixture' } }), error => error.cause?.code === 'ECONNRESET');
    assert.equal(calls.length, redirect ? 3 : 2);
    if (redirect) { assert.equal(calls[2].options.headers.Cookie, undefined); assert.equal(calls[2].options.headers.Authorization, undefined); }
  }
});

test('stale-socket retry respects cancellation, the original deadline and aborts a pending fresh connection', async () => {
  for (const expired of [false, true]) {
    const calls = [], controller = new AbortController(), originalNow = Date.now; let clock = originalNow();
    const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpsRequest: resetTransport([
      { reused: true, error: 'ECONNRESET', before: () => { if (expired) clock += 101; else controller.abort(); } },
    ], calls) });
    try {
      Date.now = () => clock;
      await assert.rejects(request('https://cdn.example/video.mp4', { signal: controller.signal, timeout: 100 }));
      assert.equal(calls.length, 1);
    } finally { Date.now = originalNow; }
  }
  const calls = [], controller = new AbortController();
  const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpsRequest: resetTransport([
    { reused: true, error: 'ECONNRESET' }, { stall: true, before: () => controller.abort() },
  ], calls) });
  await assert.rejects(request('https://cdn.example/video.mp4', { signal: controller.signal }), error => error.cause?.code === 'ABORT_ERR');
  assert.equal(calls.length, 2); assert.equal(calls[1].outgoing.destroyed, true);
});

test('a reset after response headers is reported as a body failure without replaying the request', async () => {
  const calls = [], incoming = Object.assign(Readable.from((async function* () { yield 'part'; throw Object.assign(new Error('reset body'), { code: 'ECONNRESET' }); })()), { statusCode: 200, headers: {} });
  const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpsRequest: resetTransport([{ reused: true, incoming }], calls) });
  await assert.rejects(readText(await request('https://cdn.example/video.mp4')), error => error.cause?.code === 'ECONNRESET');
  assert.equal(calls.length, 1);
});

test('an owned HTTP server resetting a reused Range GET recovers on one new connection without Cookie', async t => {
  const sockets = new Set(), agents = new Set(), calls = []; let hits = 0;
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.cookie, undefined); assert.equal(req.headers.range, 'bytes=0-1');
    if (++hits === 2) return req.socket.destroy();
    res.writeHead(206, { 'Content-Length': '2', 'Content-Range': 'bytes 0-1/200' }); res.end('ok');
  });
  server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  t.after(async () => {
    const closed = [...sockets].map(socket => new Promise(resolve => socket.once('close', resolve)));
    for (const agent of agents) agent.destroy(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve)); await Promise.all(closed); assert.equal(sockets.size, 0);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpRequest: (url, options, callback) => {
    agents.add(options.agent);
    const outgoing = http.request({ ...options, hostname: '127.0.0.1', port: server.address().port, path: url.pathname }, callback);
    calls.push(outgoing); return outgoing;
  } });
  for (let index = 0; index < 2; index++) {
    const incoming = await request('http://cdn.example/video.mp4', { headers: { range: 'bytes=0-1' }, timeout: 1000 });
    assert.equal(incoming.statusCode, 206); assert.equal(await readText(incoming), 'ok');
  }
  assert.deepEqual(calls.map(call => call.reusedSocket), [false, true, false]); assert.equal(hits, 3);
});

test('the shared fresh retry pool queues its seventh connection and does not reuse completed retry sockets', async t => {
  const agents = new Set(), sockets = new Set(), outgoing = [], pending = [], held = [], controller = new AbortController();
  let entered, hits = 0, released = false, connections = 0;
  const sixEntered = new Promise(resolve => { entered = resolve; });
  const reply = res => { res.writeHead(200, { 'Content-Length': '2' }); res.end('ok'); };
  const server = http.createServer((req, res) => {
    assert.equal(req.headers.cookie, undefined); assert.equal(req.headers.connection, 'close');
    if (++hits === 6) entered();
    if (released) reply(res); else held.push(res);
  });
  server.on('connection', socket => { connections++; sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  t.after(async () => {
    controller.abort(); await Promise.allSettled(pending);
    const closed = [...sockets].map(socket => new Promise(resolve => socket.once('close', resolve)));
    for (const agent of agents) agent.destroy(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve)); await Promise.all(closed); assert.equal(sockets.size, 0);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const request = createRequest({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpRequest: (url, options, callback) => {
    if (options.agent.keepAlive) return resetTransport([{ reused: true, error: 'ECONNRESET' }], [])(url, options, callback);
    agents.add(options.agent);
    const req = http.request({ ...options, hostname: '127.0.0.1', port: server.address().port, path: url.pathname }, callback); outgoing.push(req); return req;
  } });
  for (let index = 0; index < 7; index++) pending.push(request('http://cdn.example/video.mp4', { timeout: 1000, signal: controller.signal }).then(readText));
  await sixEntered;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(hits, 6); assert.equal(connections, 6); assert.equal(agents.size, 1);
  released = true; for (const res of held) reply(res);
  assert.deepEqual(await Promise.all(pending), Array(7).fill('ok'));
  assert.equal(connections, 7); assert.ok(outgoing.every(req => req.reusedSocket === false));
});
