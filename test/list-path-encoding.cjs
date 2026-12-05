const assert = require('node:assert/strict');
const AlexaRemote = require('../alexa-remote');

const alexa = new AlexaRemote();
alexa._options = { amazonPage: 'example.test' };
let request;
alexa.httpsGet = (url, callback, options) => {
    request = { url: new URL(url), method: options.method };
};

for (const [list, item] of [['list/+%2F=', 'item/+='], ['list', 'item']]) {
    const prefix = ['', 'alexashoppinglists', 'api', 'v2', 'lists', list, 'items'];
    const version = 'v1+/=';
    for (const [invoke, method, suffix] of [
        [() => alexa.getListV2(list, () => {}, 7), 'POST', ['fetch']],
        [() => alexa.getListItemsV2(list, { limit: 7 }), 'POST', ['fetch']],
        [() => alexa.addListItem(list, 'test item'), 'POST', []],
        [() => alexa.updateListItem(list, item, { version, value: 'test item' }), 'PUT', [item]],
        [() => alexa.deleteListItem(list, item, { version }), 'DELETE', [item]],
    ]) {
        invoke();
        assert.equal(request.method, method);
        assert.deepEqual(request.url.pathname.split('/').map(decodeURIComponent), [...prefix, ...suffix]);
        if (suffix[0] === 'fetch') assert.equal(request.url.searchParams.get('limit'), '7');
        if (method === 'DELETE') assert.equal(request.url.searchParams.get('version'), version);
    }
}
