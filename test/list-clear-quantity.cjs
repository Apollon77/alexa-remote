const assert = require('node:assert/strict');
const AlexaRemote = require('../alexa-remote');

const alexa = new AlexaRemote();
alexa._options = { amazonPage: 'example.test' };
let request;
alexa.httpsGet = (url, callback, options) => {
    request = options;
};

for (const [options, quantity] of [
    [{ quantity: null, note: null }, null],
    [{}, undefined],
    [{ quantity: undefined }, undefined],
    [{ quantity: 2 }, 2],
    [{ quantity: 0 }, 0],
]) {
    alexa.updateListItem('list', 'item', { version: '1', value: 'test item', ...options });
    assert.equal(request.method, 'PUT');
    const updates = [{ type: 'itemName', value: 'test item' }];
    if (typeof quantity === 'number') updates.push({ type: 'quantity', value: quantity });
    assert.deepEqual(JSON.parse(request.data), {
        itemAttributesToUpdate: updates,
        itemAttributesToRemove: quantity === null ? [{ type: 'quantity' }] : [],
    });
}
