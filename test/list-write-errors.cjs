const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const https = require('https');
const AlexaRemote = require('../alexa-remote');

const alexa = new AlexaRemote();
alexa._options = { amazonPage: 'example.test', apiUserAgentPostfix: '' };
alexa.lastAuthCheck = Date.now();

const originalRequest = https.request;
const originalSetTimeout = global.setTimeout;

function run(invoke, replies, methods) {
    const requests = [];
    const retries = [];
    const results = [];
    global.setTimeout = callback => retries.push(callback);
    https.request = (options, respond) => {
        const reply = replies[requests.length] || { statusCode: 500 };
        requests.push(options.method);
        const request = new EventEmitter();
        request.write = () => {};
        request.end = () => {
            const response = Object.assign(new EventEmitter(), { headers: {} }, reply);
            respond(response);
            if (reply.body) response.emit('data', Buffer.from(reply.body));
            response.emit('end');
        };
        return request;
    };

    invoke((error, result) => results.push({ error, result }));
    while (retries.length) retries.shift()();
    assert.deepEqual(requests, methods);
    assert.equal(results.length, 1);
    return results[0];
}

const add = callback => alexa.addListItem('list', 'item', callback);
const update = callback => alexa.updateListItem('list', 'item', { version: '1', value: 'item' }, callback);
const remove = callback => alexa.deleteListItem('list', 'item', { version: '1' }, callback);
const fetchItems = callback => alexa.getListItemsV2('list', {}, callback);

try {
    for (const [invoke, method, statusCode, body, retryAfter] of [
        [add, 'POST', 503, '{"message":"Unavailable"}'],
        [add, 'POST', 429, '{"message":"ThrottlingException"}', '30'],
        [remove, 'DELETE', 429, '{"message":"Limited"}', '60'],
        [remove, 'DELETE', 429, ''],
        [update, 'PUT', 409, '{"message":"Conflict"}'],
        [update, 'PUT', 412, ''],
        [remove, 'DELETE', 409, ''],
        [remove, 'DELETE', 412, '{"message":"Stale version"}'],
        [add, 'POST', 401, ''],
    ]) {
        const headers = retryAfter ? { 'retry-after': retryAfter } : {};
        const { error, result } = run(invoke, [{ statusCode, body, headers }], [method]);
        assert.ok(error instanceof Error);
        assert.equal(error.statusCode, statusCode);
        assert.equal(error.retryAfter, retryAfter);
        assert.equal(result, null);
    }

    assert.deepEqual(run(remove, [{ statusCode: 204 }], ['DELETE']), {
        error: null, result: { success: true },
    });
    assert.deepEqual(run(add, [{ statusCode: 201, body: '{"itemInfoList":[{"value":"Too many requests"}]}' }], ['POST']), {
        error: null, result: [{ value: 'Too many requests' }],
    });
    assert.deepEqual(run(fetchItems, [{ statusCode: 503 }, { statusCode: 200, body: '{"itemInfoList":[]}' }], ['POST', 'POST']), {
        error: null, result: [],
    });
    assert.deepEqual(run(callback => alexa.getEndpoints(callback), [
        { statusCode: 429, body: 'Too many requests' },
        { statusCode: 200, body: '{}' },
    ], ['GET', 'GET']), { error: null, result: {} });
} finally {
    https.request = originalRequest;
    global.setTimeout = originalSetTimeout;
}
