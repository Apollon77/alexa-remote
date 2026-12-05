const assert = require('node:assert/strict');
const AlexaRemote = require('../alexa-remote');

const alexa = new AlexaRemote();
alexa._options = { amazonPage: 'example.test' };
const version = 'v1+/=';
let request;
alexa.httpsGet = (url, callback, options) => {
    request = { url: new URL(url), options };
};

alexa.updateListItem('list', 'item', { version, value: 'test item' });
assert.deepEqual([...request.url.searchParams], [['version', version]]);
assert.equal(request.options.method, 'PUT');
