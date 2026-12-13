import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { EventEmitter } from 'node:events';
import AlexaHttp2PushModule from '../build/alexa-http2push.js';

const AlexaHttp2Push = (AlexaHttp2PushModule as any).default as typeof AlexaHttp2PushModule.default;
const findJsonEnd = (AlexaHttp2PushModule as any).findJsonEnd as typeof AlexaHttp2PushModule.findJsonEnd;

/** Fake HTTP/2 session that records the connection and lets the test push data */
class FakeSession extends EventEmitter {
    url: string;
    headers: Record<string, any> | undefined;
    stream = Object.assign(new EventEmitter(), { end: (): void => undefined, destroy: (): void => undefined });
    socket = new EventEmitter();
    pings = 0;
    destroyed = false;
    answerPings = true;

    constructor(url: string) {
        super();
        this.url = url;
    }

    request(headers: Record<string, any>): EventEmitter {
        this.headers = headers;
        return this.stream;
    }

    ping(cb: () => void): void {
        this.pings++;
        this.answerPings && setImmediate(cb);
    }

    close(): void {
        this.emit('close');
    }

    destroy(): void {
        // like Node.js, the close events are emitted later
        this.destroyed = true;
        setImmediate(() => {
            this.stream.emit('close');
            this.emit('close');
        });
    }
}

/** A push message as sent by Amazon */
const pushChunk = (command: string, payload: Record<string, any>): Buffer =>
    Buffer.from(
        `Content-Type: application/json\r\n\r\n${JSON.stringify({
            directive: {
                payload: {
                    renderingUpdates: [
                        { resourceMetadata: JSON.stringify({ command, payload: JSON.stringify(payload) }) },
                    ],
                },
            },
        })}\r\n`,
    );

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

describe('AlexaHttp2Push', () => {
    const originalConnect = http2.connect;
    let session: FakeSession;
    let push: InstanceType<typeof AlexaHttp2Push>;

    beforeEach(() => {
        (http2 as any).connect = (url: string, listener: () => void): FakeSession => {
            session = new FakeSession(url);
            setImmediate(listener);
            return session;
        };
    });

    afterEach(() => {
        push?.disconnect();
        mock.timers.reset();
        (http2 as any).connect = originalConnect;
    });

    const connect = async (options: Record<string, any> = {}): Promise<void> => {
        push = new AlexaHttp2Push(options, cb => cb(null, 'TOKEN'));
        push.connect();
        await tick();
    };

    it('connects to the EU endpoint with the access token', async () => {
        await connect({ amazonPage: 'amazon.de' });
        assert.equal(session.url, 'https://bob-dispatch-prod-eu.amazon.com');
        assert.equal(session.headers![':path'], '/v20160207/directives');
        assert.equal(session.headers!.authorization, 'Bearer TOKEN');
    });

    it('selects the endpoint by Amazon page', async () => {
        await connect({ amazonPage: 'amazon.com' });
        assert.equal(session.url, 'https://bob-dispatch-prod-na.amazon.com');
        push.disconnect();
        await connect({ amazonPage: 'amazon.co.jp' });
        assert.equal(session.url, 'https://bob-dispatch-prod-fe.amazon.com');
        push.disconnect();
        await connect({ amazonPage: 'amazon.de', pushDispatchHost: 'push.example.com' });
        assert.equal(session.url, 'https://push.example.com');
    });

    it('emits connect after the first boundary and the answered ping', async () => {
        await connect();
        let connected = false;
        push.on('connect', () => (connected = true));
        assert.equal(push.isConnected(), false);
        session.stream.emit('data', Buffer.from('------abcdef\r\n'));
        await tick();
        assert.equal(connected, true);
        assert.equal(push.isConnected(), true);
        assert.equal(session.pings, 1);
    });

    it('emits push messages as commands', async () => {
        await connect();
        const received: [string, any][] = [];
        push.on('command', (command, payload) => received.push([command, payload]));
        session.stream.emit('data', pushChunk('PUSH_VOLUME_CHANGE', { volumeSetting: 30, isMuted: false }));
        assert.deepEqual(received, [['PUSH_VOLUME_CHANGE', { volumeSetting: 30, isMuted: false }]]);
    });

    it('reports unparsable push messages', async () => {
        await connect();
        let unexpected: string | undefined;
        push.on('unexpected-response', msg => (unexpected = msg));
        session.stream.emit('data', Buffer.from('Content-Type: application/json\r\n\r\n{invalid}'));
        assert.match(unexpected!, /Could not parse json/);
    });

    it('reassembles messages split across several chunks', async () => {
        await connect();
        const received: [string, any][] = [];
        push.on('command', (command, payload) => received.push([command, payload]));
        // payload with braces and escaped quotes inside strings and a multibyte character
        const payload = { text: 'a {b} "c" ü €', quality: { badge: { url: 'https://x/HD.png' } } };
        const chunk = Buffer.concat([
            Buffer.from('------boundary\r\n'),
            pushChunk('PUSH_AUDIO_PLAYER_STATE', payload),
            Buffer.from('------boundary\r\n'),
        ]);
        // split at every position, also inside multibyte characters
        for (const size of [1, 7, 50]) {
            for (let i = 0; i < chunk.length; i += size) {
                session.stream.emit('data', chunk.subarray(i, i + size));
            }
        }
        assert.equal(received.length, 3);
        for (const [command, data] of received) {
            assert.equal(command, 'PUSH_AUDIO_PLAYER_STATE');
            assert.deepEqual(data, payload);
        }
    });

    it('processes several messages in one chunk', async () => {
        await connect();
        const received: string[] = [];
        push.on('command', command => received.push(command));
        session.stream.emit(
            'data',
            Buffer.concat([
                Buffer.from('------boundary\r\n'),
                pushChunk('PUSH_VOLUME_CHANGE', { volumeSetting: 1 }),
                Buffer.from('------boundary\r\n'),
                pushChunk('PUSH_EQUALIZER_STATE_CHANGE', { bass: 1 }),
                Buffer.from('------boundary\r\n'),
            ]),
        );
        assert.deepEqual(received, ['PUSH_VOLUME_CHANGE', 'PUSH_EQUALIZER_STATE_CHANGE']);
    });

    it('starts only one keep alive timer for several boundaries', async () => {
        await connect();
        session.stream.emit('data', Buffer.from('------abcdef\r\n'));
        session.stream.emit('data', Buffer.from('------abcdef\r\n'));
        await tick();
        assert.equal(session.pings, 1);
    });

    it('does not lose the following messages after a broken message', async () => {
        await connect();
        const received: string[] = [];
        let unexpected: string | undefined;
        push.on('command', command => received.push(command));
        push.on('unexpected-response', msg => (unexpected = msg));
        session.stream.emit('data', Buffer.from('Content-Type: application/json\r\n\r\n{"directive":{"payload"\r\n'));
        session.stream.emit('data', Buffer.from('------boundary\r\n'));
        session.stream.emit('data', pushChunk('PUSH_VOLUME_CHANGE', { volumeSetting: 1 }));
        assert.match(unexpected!, /Could not parse json/);
        assert.deepEqual(received, ['PUSH_VOLUME_CHANGE']);
    });

    it('skips updates without resource metadata', async () => {
        await connect();
        const received: string[] = [];
        push.on('command', command => received.push(command));
        const message = {
            directive: {
                payload: {
                    renderingUpdates: [
                        {},
                        { resourceMetadata: JSON.stringify({ command: 'PUSH_VOLUME_CHANGE', payload: '{}' }) },
                    ],
                },
            },
        };
        session.stream.emit(
            'data',
            Buffer.from(`Content-Type: application/json\r\n\r\n${JSON.stringify(message)}\r\n`),
        );
        assert.deepEqual(received, ['PUSH_VOLUME_CHANGE']);
    });

    it('finds the end of JSON objects', () => {
        const find = (text: string): number => findJsonEnd(Buffer.from(text), text.indexOf('{'));
        assert.equal(find('xx{"a":{"b":1}}yy'), 15);
        assert.equal(find('{"a":"}"}'), 9);
        assert.equal(find('{"a":"\\"}"}'), 11);
        assert.equal(find('{"a":{'), -1);
        // the next boundary ends a broken message
        assert.equal(find('{"a":\r\n--b'), 5);
    });

    it('forces a new access token if Amazon refuses the token with 403', async () => {
        const requests: (boolean | undefined)[] = [];
        let token = 'OLD';
        push = new AlexaHttp2Push({}, (cb, force) => {
            requests.push(force);
            if (force) {
                token = 'NEW';
            }
            cb(null, token);
        });
        push.connect();
        await tick();
        assert.deepEqual(requests, [undefined]);
        assert.equal(session.headers!.authorization, 'Bearer OLD');

        session.stream.emit('response', { ':status': 403 });
        assert.deepEqual(requests, [undefined, true]);

        // the immediate reconnect uses the new token
        await new Promise(resolve => setTimeout(resolve, 1100));
        assert.equal(session.headers!.authorization, 'Bearer NEW');
    });

    it('emits disconnect with retry information when the connection is closed', async () => {
        await connect();
        let event: any[] | undefined;
        push.on('disconnect', (...args) => (event = args));
        session.emit('close');
        assert.equal(event![0], true);
        assert.match(event![1], /Retry Connection in 1s/);
        assert.equal(push.isConnected(), false);
    });

    it('does not reconnect after disconnect()', async () => {
        await connect();
        let disconnectEvents = 0;
        push.on('disconnect', () => disconnectEvents++);
        const last = session;
        push.disconnect();
        await tick();
        await tick();
        assert.equal(disconnectEvents, 0);
        await new Promise(resolve => setTimeout(resolve, 1100));
        assert.equal(session, last);
    });

    it('retries when no access token is available', async () => {
        mock.timers.enable({ apis: ['setTimeout'] });
        let error: Error | null = new Error('no token');
        let attempts = 0;
        push = new AlexaHttp2Push({}, cb => {
            attempts++;
            cb(error, 'TOKEN');
        });
        const events = new Array<any[]>();
        push.on('disconnect', (...args) => events.push(args));
        push.connect();
        assert.deepEqual(events, [[true, 'Retry Connection in 1s (No access token: no token)']]);
        error = null;
        mock.timers.tick(1000);
        assert.equal(attempts, 2);
        await tick();
        assert.equal(session.headers!.authorization, 'Bearer TOKEN');
    });

    it('closes the connection and reconnects when a ping is not answered', async () => {
        mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
        await connect();
        session.stream.emit('data', Buffer.from('------abcdef\r\n'));
        await tick();
        const events = new Array<any[]>();
        push.on('disconnect', (...args) => events.push(args));
        const lost = session;
        lost.answerPings = false;
        mock.timers.tick(180000);
        assert.equal(lost.pings, 2);
        mock.timers.tick(30000);
        assert.deepEqual(events, [[true, 'Retry Connection in 1s (Timeout: No Pong received after 30s)']]);
        assert.equal(lost.destroyed, true);
        assert.equal(push.isConnected(), false);
        mock.timers.tick(1000);
        assert.notEqual(session, lost);
    });

    it('reconnects when the connection is not initialized within 30 seconds', async () => {
        mock.timers.enable({ apis: ['setTimeout'] });
        await connect();
        let event: any[] | undefined;
        push.on('disconnect', (...args) => (event = args));
        mock.timers.tick(30000);
        assert.match(event![1], /Initialization not done within 30s/);
    });

    it('reconnects after an error of the TLS socket', async () => {
        await connect();
        let event: any[] | undefined;
        push.on('disconnect', (...args) => (event = args));
        session.socket.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
        assert.match(event![1], /\(ECONNRESET: reset\)/);
    });

    it('does not connect when the token arrives after disconnect()', () => {
        let deliver: (() => void) | undefined;
        const before = session;
        push = new AlexaHttp2Push({}, cb => (deliver = () => cb(null, 'TOKEN')));
        push.connect();
        push.disconnect();
        deliver!();
        assert.equal(push.client, null);
        assert.equal(session, before);
    });

    it('does not reconnect when a disconnect listener calls disconnect()', async () => {
        mock.timers.enable({ apis: ['setTimeout'] });
        await connect();
        const first = session;
        push.on('disconnect', () => push.disconnect());
        session.emit('close');
        mock.timers.tick(60000);
        assert.equal(session, first);
    });

    it('destroys the connection on disconnect()', async () => {
        await connect();
        push.disconnect();
        assert.equal(session.destroyed, true);
        assert.equal(push.client, null);
    });

    it('processes the next message after a listener threw an error', async () => {
        await connect();
        const received = new Array<string>();
        push.on('command', command => {
            received.push(command);
            throw new Error('listener');
        });
        session.stream.emit('data', Buffer.concat([pushChunk('A', {}), pushChunk('B', {})]));
        assert.deepEqual(received, ['A', 'B']);
    });

    it('discards an incomplete message that is larger than 1 MiB', async () => {
        await connect();
        let unexpected: string | undefined;
        const received = new Array<string>();
        push.on('unexpected-response', msg => (unexpected = msg));
        push.on('command', command => received.push(command));
        session.stream.emit('data', Buffer.from(`{"a":"${'x'.repeat(1024 * 1024)}`));
        assert.match(unexpected!, /Message too large/);
        session.stream.emit('data', pushChunk('A', {}));
        assert.deepEqual(received, ['A']);
    });

    it('does not throw on connection errors without an error listener', async () => {
        await connect();
        session.emit('error', new Error('broken'));
        assert.equal(push.isConnected(), false);
    });

    it('reports a lost connection only once', async () => {
        await connect();
        let events = 0;
        push.on('disconnect', () => events++);
        session.stream.emit('error', new Error('broken'));
        session.emit('error', new Error('broken'));
        await tick();
        await tick();
        assert.equal(events, 1);
    });

    it('keeps the connection when pings are answered', async () => {
        mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
        await connect();
        let connects = 0;
        let disconnects = 0;
        push.on('connect', () => connects++);
        push.on('disconnect', () => disconnects++);
        session.stream.emit('data', Buffer.from('------abcdef\r\n'));
        await tick();
        for (let i = 0; i < 3; i++) {
            mock.timers.tick(180000);
            await tick();
            mock.timers.tick(30000);
        }
        assert.equal(session.pings, 4);
        assert.equal(connects, 1);
        assert.equal(disconnects, 0);
        assert.equal(push.isConnected(), true);
    });

    it('increases the retry delay up to 60 seconds and gives up after 101 retries', () => {
        mock.timers.enable({ apis: ['setTimeout'] });
        push = new AlexaHttp2Push({}, cb => cb(new Error('no token')));
        const events = new Array<any[]>();
        push.on('disconnect', (...args) => events.push(args));
        push.connect();
        for (let i = 0; i < 110; i++) {
            mock.timers.tick(60000);
        }
        const delays = events.map(([, message]) => Number(/in (\d+)s/.exec(message)?.[1]));
        assert.deepEqual(delays.slice(0, 4), [1, 10, 15, 20]);
        assert.equal(Math.max(...delays.slice(0, -1)), 60);
        assert.equal(events.length, 102);
        assert.deepEqual(events[101], [false, 'Too many failed retries. Check cookie and data']);
    });

    it('reconnects when Amazon answers with an error status', async () => {
        await connect();
        let event: any[] | undefined;
        push.on('disconnect', (...args) => (event = args));
        session.stream.emit('response', { ':status': 200 });
        assert.equal(event, undefined);
        session.stream.emit('response', { ':status': 500 });
        assert.match(event![1], /\(500: undefined\)/);
    });
});
