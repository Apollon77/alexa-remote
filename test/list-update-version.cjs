const assert = require('node:assert/strict');
const AlexaRemote = require('../alexa-remote');

const alexa = new AlexaRemote();
alexa._options = { amazonPage: 'example.test' };
const response = { itemInfoList: [{ id: 'item' }] };
const requests = [];

alexa.httpsGet = (url, callback, options) => {
    requests.push({ url: new URL(url), options });
    callback(null, response);
};

for (const version of ['v1+/=', '123']) {
    let calls = 0;
    alexa.updateListItem('list', 'item', { version, value: 'test item', completed: true }, (error, items) => {
        calls++;
        assert.equal(error, null);
        assert.deepEqual(items, response.itemInfoList);
    });
    assert.equal(calls, 1);
    const { url, options } = requests.at(-1);
    assert.deepEqual([...url.searchParams], [['version', version]]);
    assert.equal(url.pathname, '/alexashoppinglists/api/v2/lists/list/items/item');
    assert.equal(options.method, 'PUT');
    assert.deepEqual(JSON.parse(options.data), {
        itemAttributesToUpdate: [
            { type: 'itemName', value: 'test item' },
            { type: 'itemStatus', value: 'COMPLETE' },
        ],
        itemAttributesToRemove: [],
    });
}

const transportError = new Error('test transport error');
alexa.httpsGet = (url, callback) => callback(transportError);
let calls = 0;
alexa.updateListItem('list', 'item', { version: '123', value: 'test item' }, error => {
    calls++;
    assert.equal(error, transportError);
});
assert.equal(calls, 1);

alexa.httpsGet = () => assert.fail('invalid input must not send a request');
for (const options of [{ value: 'test item' }, { version: '123' }]) {
    let errors;
    assert.equal(alexa.updateListItem('list', 'item', options, result => { errors = result; }), false);
    assert.equal(errors.length, 1);
    assert.match(errors[0], options.version ? /new value/ : /current version/);
}
