import * as http2 from 'node:http2';
import { EventEmitter } from 'node:events';
import type { AlexaRemoteOptions } from './types';

/**
 * Delivers an access token for the push connection.
 * With `force` a new token has to be requested, because Amazon refused the current one.
 */
export type UpdateAccessTokenFunction = (
    callback: (err: Error | null | undefined, token?: string | null) => void,
    force?: boolean,
) => void;

type Directive = { directive?: { payload?: { renderingUpdates?: ({ resourceMetadata?: string } | null)[] } } } | null;

// An incomplete message that gets larger than this is discarded
const MAX_MESSAGE_SIZE = 1024 * 1024;

/**
 * Finds the end of the JSON object that starts at `start`. Braces inside of strings are ignored.
 * A multipart boundary ("\r\n--") also ends the object. JSON strings can not contain raw line breaks, so the
 * object is broken in this case and the following messages are not lost.
 *
 * @param buffer received data
 * @param start index of the opening brace
 * @returns index after the object, -1 when the object is not complete yet
 */
export function findJsonEnd(buffer: Buffer, start: number): number {
    let depth = 0;
    let inString = false;
    for (let i = start; i < buffer.length; i++) {
        const char = String.fromCharCode(buffer[i]);
        if (char === '\r' && buffer.toString('latin1', i, i + 4) === '\r\n--') {
            return i;
        }
        if (inString) {
            if (char === '\\' && buffer[i + 1] !== 0x0d) {
                i++; // skip the escaped character, but not a boundary
            } else if (char === '"') {
                inString = false;
            }
        } else if (char === '"') {
            inString = true;
        } else if (char === '{') {
            depth++;
        } else if (char === '}') {
            depth--;
            if (depth === 0) {
                return i + 1;
            }
        }
    }
    return -1;
}

export default class AlexaHttp2Push extends EventEmitter {
    private readonly _options: AlexaRemoteOptions;
    /** True after disconnect() was called: no reconnects anymore */
    stop: boolean;
    client: http2.ClientHttp2Session | null;
    /** Long living request stream that delivers the push messages */
    stream: http2.ClientHttp2Stream | null;
    private pingPongInterval: NodeJS.Timeout | null;
    /** Number of failed connection attempts in a row */
    private errorRetryCounter: number;
    private reconnectTimeout: NodeJS.Timeout | null;
    private pongTimeout: NodeJS.Timeout | null;
    private initTimeout: NodeJS.Timeout | null;
    private connectionActive: boolean;
    private access_token: string | null;
    private readonly update_access_token: UpdateAccessTokenFunction;

    /**
     * Creates the HTTP/2 push connection handler. Call `connect()` to establish the connection.
     *
     * @param options options of the AlexaRemote instance (logger, amazonPage, pushDispatchHost)
     * @param update_access_token delivers the access token for each connection attempt
     */
    constructor(options: AlexaRemoteOptions, update_access_token: UpdateAccessTokenFunction) {
        super();

        this._options = options;
        this.stop = false;
        this.client = null;
        this.stream = null;
        this.pingPongInterval = null;
        this.errorRetryCounter = 0;
        this.reconnectTimeout = null;
        this.pongTimeout = null;
        this.initTimeout = null;
        this.connectionActive = false;
        this.access_token = null;
        this.update_access_token = update_access_token;
    }

    /**
     * Returns whether the push connection is established and alive.
     */
    isConnected(): boolean {
        return this.connectionActive;
    }

    /**
     * Connects to the push endpoint of the region. The connection is kept alive with a ping every 3 minutes.
     * A lost connection is restored automatically with an increasing delay.
     *
     * Emitted events: `connect`, `disconnect` (retry, message), `error`, `command` (command, payload)
     * and `unexpected-response` (message).
     */
    connect(): void {
        this.update_access_token((err, token) => {
            if (this.stop) {
                // The push was disconnected while the token request was in
                // flight (e.g. a re-init called disconnect()). Do not open a
                // connection that nothing is listening to anymore.
                return;
            }
            this.access_token = token ?? null;

            let host = 'bob-dispatch-prod-eu.amazon.com';
            if (this._options.pushDispatchHost) {
                host = this._options.pushDispatchHost;
            } else if (this._options.amazonPage === 'amazon.com') {
                host = 'bob-dispatch-prod-na.amazon.com';
            } else if (this._options.amazonPage === 'amazon.ca') {
                host = 'bob-dispatch-prod-na.amazon.com';
            } else if (this._options.amazonPage === 'amazon.com.mx') {
                host = 'bob-dispatch-prod-na.amazon.com';
            } else if (this._options.amazonPage === 'amazon.com.br') {
                host = 'bob-dispatch-prod-na.amazon.com';
            } else if (this._options.amazonPage === 'amazon.co.jp') {
                host = 'bob-dispatch-prod-fe.amazon.com';
            } else if (this._options.amazonPage === 'amazon.com.au') {
                host = 'bob-dispatch-prod-fe.amazon.com';
            } else if (this._options.amazonPage === 'amazon.com.in') {
                host = 'bob-dispatch-prod-fe.amazon.com';
            } else if (this._options.amazonPage === 'amazon.co.nz') {
                host = 'bob-dispatch-prod-fe.amazon.com';
            }
            this._options.logger?.(`Alexa-Remote HTTP2-PUSH: Use host ${host}`);

            const http2Options: http2.OutgoingHttpHeaders = {
                ':method': 'GET',
                ':path': '/v20160207/directives',
                ':authority': host,
                ':scheme': 'https',
                authorization: `Bearer ${this.access_token}`,
                'accept-encoding': 'gzip',
                'user-agent': 'okhttp/4.3.2-SNAPSHOT',
            };

            let closed = false;
            const onHttp2Close = (code?: number | string, reason?: string, immediateReconnect?: boolean): void => {
                if (closed) {
                    return;
                }
                closed = true;
                this.closeConnection();
                this._options.logger?.(`Alexa-Remote HTTP2-PUSH: Close: ${code}: ${reason}`);
                if (this.stop) {
                    return;
                }
                if (this.errorRetryCounter > 100) {
                    this.emit('disconnect', false, 'Too many failed retries. Check cookie and data');
                    return;
                }

                this.errorRetryCounter++;

                const retryDelay =
                    immediateReconnect || this.errorRetryCounter === 1 ? 1 : Math.min(60, this.errorRetryCounter * 5);
                this._options.logger?.(`Alexa-Remote HTTP2-PUSH: Retry Connection in ${retryDelay}s`);
                // Listeners may call disconnect(), which has to find the timer to cancel it
                this.reconnectTimeout && clearTimeout(this.reconnectTimeout);
                this.reconnectTimeout = setTimeout(() => {
                    this.reconnectTimeout = null;
                    this.connect();
                }, retryDelay * 1000);
                if (code !== undefined || reason !== undefined) {
                    this.emit('disconnect', true, `Retry Connection in ${retryDelay}s (${code}: ${reason})`);
                } else {
                    this.emit('disconnect', true, `Retry Connection in ${retryDelay}s`);
                }
            };

            const onPingResponse = (err: Error | null, resetErrorCount: boolean): void => {
                if (err) {
                    return;
                } // the close event or a timeout ends the connection
                if (this.pongTimeout) {
                    clearTimeout(this.pongTimeout);
                    this.pongTimeout = null;
                }
                this.connectionActive = true;
                if (resetErrorCount) {
                    this.errorRetryCounter = 0;
                }
                if (this.initTimeout) {
                    clearTimeout(this.initTimeout);
                    this.initTimeout = null;
                    this._options.logger?.('Alexa-Remote HTTP2-PUSH: Initialization completed');
                    this.emit('connect');
                }
            };

            if (err) {
                onHttp2Close('No access token', err.message);
                return;
            }

            try {
                this.client = http2.connect(`https://${host}`, () => {
                    if (!this.client) {
                        return;
                    }
                    try {
                        this.stream = this.client.request(http2Options);
                    } catch (error: any) {
                        this._options.logger?.(`Alexa-Remote HTTP2-PUSH: Error on Request ${error.message}`);
                        if (this.listenerCount('error')) {
                            this.emit('error', error);
                        }
                        return;
                    }

                    this.stream.on('response', headers => {
                        if (headers[':status'] === 403) {
                            this._options.logger?.('Alexa-Remote HTTP2-PUSH: Error 403 .... refresh token');
                            this.update_access_token(() => {
                                onHttp2Close(headers[':status'], undefined, this.errorRetryCounter < 3);
                            }, true);
                        } else if (headers[':status'] !== 200) {
                            onHttp2Close(headers[':status']);
                        }
                    });

                    let initialized = false;
                    let buffer: Buffer = Buffer.alloc(0);
                    this.stream.on('data', (chunk: Buffer) => {
                        if (!initialized && chunk.toString('latin1', 0, 6) === '------') {
                            initialized = true;
                            this.client?.ping(err => onPingResponse(err, false));

                            this.pingPongInterval = setInterval(() => {
                                if (!this.stream || !this.client) {
                                    return;
                                }
                                this._options.logger?.('Alexa-Remote HTTP2-PUSH: Send Ping');
                                this.pongTimeout = setTimeout(() => {
                                    this.pongTimeout = null;
                                    onHttp2Close('Timeout', 'No Pong received after 30s');
                                }, 30000);

                                try {
                                    this.client.ping(err => onPingResponse(err, true));
                                } catch (error: any) {
                                    this._options.logger?.(`Alexa-Remote HTTP2-PUSH: Error on Ping ${error.message}`);
                                }
                            }, 180000);
                        }

                        buffer = Buffer.concat([buffer, chunk]);
                        let start;
                        while (!this.stop && (start = buffer.indexOf('{')) !== -1) {
                            const end = findJsonEnd(buffer, start);
                            if (end === -1) {
                                if (buffer.length > MAX_MESSAGE_SIZE) {
                                    this.emitSafely(
                                        'unexpected-response',
                                        `Message too large, discarded: ${buffer.toString('utf8', start, start + 200)}...`,
                                    );
                                    break;
                                }
                                return;
                            }
                            const message = buffer.toString('utf8', start, end);
                            buffer = buffer.subarray(end);
                            this.handleMessage(message);
                        }
                        buffer = Buffer.alloc(0);
                    });

                    this.stream.on('close', () => onHttp2Close());

                    this.stream.on('error', (error: NodeJS.ErrnoException) => {
                        this._options.logger?.(`Alexa-Remote HTTP2-PUSH: Stream-Error: ${error}`);
                        if (this.listenerCount('error')) {
                            this.emit('error', error);
                        }
                        onHttp2Close(error.code, error.message);
                    });
                });

                this.client.on('close', () => onHttp2Close());

                this.client.on('error', (error: NodeJS.ErrnoException) => {
                    this._options.logger?.(`Alexa-Remote HTTP2-PUSH: Client-Error: ${error}`);
                    if (this.listenerCount('error')) {
                        this.emit('error', error);
                    }
                    onHttp2Close(error.code, error.message);
                });

                // Session and stream errors are handled above, but an error
                // emitted on the underlying TLS socket while the handshake is
                // still in progress never reaches the session handlers: Node
                // emits it on the socket itself, and by the time that delayed
                // emission runs, the session teardown has already detached its
                // internal socket listener. With no listener left, the error
                // throws and kills the whole process ("Client network socket
                // disconnected before secure TLS connection was established").
                // Route socket errors into the normal close/retry path.
                this.client.socket?.on('error', (error: NodeJS.ErrnoException) => {
                    this._options.logger?.(`Alexa-Remote HTTP2-PUSH: Socket-Error: ${error}`);
                    onHttp2Close(error.code, error.message);
                });
            } catch (err: any) {
                this._options.logger?.(`Alexa-Remote HTTP2-PUSH: Error on Init ${err.message}`);
                this._options.logger?.(err.stack);
                if (this.listenerCount('error')) {
                    this.emit('error', err);
                }
                return;
            }
            this.initTimeout && clearTimeout(this.initTimeout);

            this.initTimeout = setTimeout(() => {
                onHttp2Close('Timeout', 'Initialization not done within 30s');
            }, 30000);
        });
    }

    /** Emits an event from the stream handler, where an error thrown by a listener would end the process. */
    private emitSafely(event: string, ...args: unknown[]): void {
        try {
            this.emit(event, ...args);
        } catch (err: any) {
            this._options.logger?.(`Alexa-Remote HTTP2-PUSH: Error in listener for ${event}: ${err.stack}`);
        }
    }

    /** Emits a `command` event for each `directive.payload.renderingUpdates[].resourceMetadata` of a push message. */
    private handleMessage(message: string): void {
        let data: Directive;
        try {
            data = JSON.parse(message);
        } catch (err: any) {
            this.emitSafely('unexpected-response', `Could not parse json: ${message}: ${err.message}`);
            return;
        }
        const renderingUpdates = data?.directive?.payload?.renderingUpdates;
        if (!Array.isArray(renderingUpdates)) {
            this._options.logger?.(
                `Alexa-Remote HTTP2-PUSH: Unexpected Response: Could not find renderingUpdates in json: ${message}`,
            );
            return;
        }
        renderingUpdates.forEach(update => {
            if (!update?.resourceMetadata) {
                this._options.logger?.(
                    `Alexa-Remote HTTP2-PUSH: Unexpected Response: Could not find resourceMetadata in renderingUpdates: ${message}`,
                );
                return;
            }
            let command: string;
            let payload: unknown;
            try {
                const dataContent = JSON.parse(update.resourceMetadata);
                command = dataContent.command;
                payload = JSON.parse(dataContent.payload);
            } catch (err: any) {
                this.emitSafely('unexpected-response', `Could not parse json: ${message}: ${err.message}`);
                return;
            }

            this._options.logger?.(`Alexa-Remote HTTP2-PUSH: Command ${command}: ${JSON.stringify(payload, null, 4)}`);
            this.errorRetryCounter = 0;
            this.emitSafely('command', command, payload);
        });
    }

    /**
     * Closes the push connection and stops all reconnect attempts.
     */
    disconnect(): void {
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }
        this.stop = true;
        this.closeConnection();
    }

    /**
     * Ends the connection immediately and stops its timers. A graceful `close()` of the http2 session waits for the
     * push stream, which stays open, so it would never finish.
     */
    private closeConnection(): void {
        this.initTimeout && clearTimeout(this.initTimeout);
        this.initTimeout = null;
        this.pingPongInterval && clearInterval(this.pingPongInterval);
        this.pingPongInterval = null;
        this.pongTimeout && clearTimeout(this.pongTimeout);
        this.pongTimeout = null;
        this.connectionActive = false;

        const { client, stream } = this;
        this.client = null;
        this.stream = null;
        stream?.destroy();
        client?.destroy();
    }
}
