const http2 = require('http2');
const EventEmitter = require('events');

// An incomplete message that gets larger than this is discarded
const MAX_MESSAGE_SIZE = 1024 * 1024;

/**
 * Finds the end of the JSON object that starts at `start`. Braces inside of strings are ignored.
 * A multipart boundary ("\r\n--") also ends the object. JSON strings can not contain raw line breaks, so the
 * object is broken in this case and the following messages are not lost.
 *
 * @param {Buffer} buffer received data
 * @param {number} start index of the opening brace
 * @returns {number} index after the object, -1 when the object is not complete yet
 */
function findJsonEnd(buffer, start) {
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

class AlexaHttp2Push extends EventEmitter {

    constructor(options, update_access_token) {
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
        this.inClosing = false;
    }

    isConnected() {
        return this.connectionActive;
    }

    connect() {
        this.inClosing = false;
        this.update_access_token((err, token) => {
            if (this.stop) {
                // The push was disconnected while the token request was in
                // flight (e.g. a re-init called disconnect()). Do not open a
                // connection that nothing is listening to anymore.
                return;
            }
            this.access_token = token;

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
            this._options.logger && this._options.logger(`Alexa-Remote HTTP2-PUSH: Use host ${host}`);


            const http2Options = {
                ':method': 'GET',
                ':path': '/v20160207/directives',
                ':authority': host,
                ':scheme': 'https',
                'authorization': `Bearer ${this.access_token}`,
                'accept-encoding': 'gzip',
                'user-agent': 'okhttp/4.3.2-SNAPSHOT',
            };

            const onHttp2Close = (code, reason, immediateReconnect) => {
                if (this.inClosing) return;
                this.inClosing = true;
                if (reason) {
                    reason = reason.toString();
                }
                try {
                    this.stream && this.stream.destroy();
                } catch (err) {
                    // ignore
                }
                try {
                    this.client && this.client.destroy();
                } catch (err) {
                    // ignore
                }
                this.client = null;
                this.stream = null;
                this.connectionActive = false;
                this._options.logger && this._options.logger(`Alexa-Remote HTTP2-PUSH: Close: ${code}: ${reason}`);
                if (this.initTimeout) {
                    clearTimeout(this.initTimeout);
                    this.initTimeout = null;
                }
                if (this.pingPongInterval) {
                    clearInterval(this.pingPongInterval);
                    this.pingPongInterval = null;
                }
                if (this.pongTimeout) {
                    clearTimeout(this.pongTimeout);
                    this.pongTimeout = null;
                }
                if (this.stop) {
                    return;
                }
                if (this.errorRetryCounter > 100) {
                    this.emit('disconnect', false, 'Too many failed retries. Check cookie and data');
                    return;
                }

                this.errorRetryCounter++;

                const retryDelay = (immediateReconnect || this.errorRetryCounter === 1) ? 1 : Math.min(60, this.errorRetryCounter * 5);
                this._options.logger && this._options.logger(`Alexa-Remote HTTP2-PUSH: Retry Connection in ${retryDelay}s`);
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

            const onPingResponse = (resetErrorCount) => {
                if (this.initTimeout) {
                    clearTimeout(this.initTimeout);
                    this.initTimeout = null;
                    this._options.logger && this._options.logger('Alexa-Remote HTTP2-PUSH: Initialization completed');
                    this.emit('connect');
                }
                if (this.pongTimeout) {
                    clearTimeout(this.pongTimeout);
                    this.pongTimeout = null;
                }
                this.connectionActive = true;
                if (resetErrorCount) {
                    this.errorRetryCounter = 0;
                }
            };

            if (err) {
                onHttp2Close('No access token', err.message);
                return;
            }

            try {
                this.client = http2.connect(`https://${http2Options[':authority']}`,  () => {
                    if (!this.client) {
                        return;
                    }
                    try {
                        this.stream = this.client.request(http2Options);
                    } catch (error) {
                        this._options.logger && this._options.logger(`Alexa-Remote HTTP2-PUSH: Error on Request ${error.message}`);
                        if (this.listenerCount('error')) {
                            this.emit('error', error);
                        }
                        return;
                    }

                    this.stream.on('response', async (headers) => {
                        if (headers[':status'] === 403) {
                            this._options.logger && this._options.logger('Alexa-Remote HTTP2-PUSH: Error 403 .... refresh token');
                            this.update_access_token((err, token) => {
                                if (!err) {
                                    this.access_token = token;
                                }
                                onHttp2Close(headers[':status'], undefined, this.errorRetryCounter < 3);
                            });
                        } else if (headers[':status'] !== 200) {
                            onHttp2Close(headers[':status']);
                        }
                    });

                    let initialized = false;
                    let buffer = Buffer.alloc(0);
                    this.stream.on('data', (chunk) => {
                        if (this.stop) {
                            this.stream && this.stream.end();
                            this.client && this.client.close();
                            return;
                        }
                        if (!initialized && chunk.toString('latin1', 0, 6) === '------') {
                            initialized = true;
                            this.client.ping(() => onPingResponse(false));

                            this.pingPongInterval = setInterval(() => {
                                if (!this.stream || !this.client) {
                                    return;
                                }
                                this._options.logger && this._options.logger('Alexa-Remote HTTP2-PUSH: Send Ping');
                                // console.log('SEND: ' + msg.toString('hex'));
                                try {
                                    this.client.ping(() => onPingResponse(true));
                                } catch (error) {
                                    this._options.logger && this._options.logger(`Alexa-Remote HTTP2-PUSH: Error on Ping ${error.message}`);
                                }

                                this.pongTimeout = setTimeout(() => {
                                    this.pongTimeout = null;
                                    this._options.logger && this._options.logger('Alexa-Remote HTTP2-PUSH: No Pong received after 30s');
                                    this.stream && this.stream.end();
                                    this.client && this.client.close();
                                    this.connectionActive = false;
                                }, 30000);
                            }, 180000);
                        }

                        buffer = Buffer.concat([buffer, chunk]);
                        let start;
                        while (!this.stop && (start = buffer.indexOf('{')) !== -1) {
                            const end = findJsonEnd(buffer, start);
                            if (end === -1) {
                                if (buffer.length > MAX_MESSAGE_SIZE) {
                                    this.emitSafely('unexpected-response', `Message too large, discarded: ${buffer.toString('utf8', start, start + 200)}...`);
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

                    this.stream.on('close', onHttp2Close);

                    this.stream.on('error', (error) => {
                        this._options.logger && this._options.logger(`Alexa-Remote HTTP2-PUSH: Stream-Error: ${error}`);
                        if (this.listenerCount('error')) {
                            this.emit('error', error);
                        }
                        this.stream && this.stream.end();
                        this.client && this.client.close();
                    });
                });

                this.client.on('close', onHttp2Close);

                this.client.on('error', (error) => {
                    this._options.logger && this._options.logger(`Alexa-Remote HTTP2-PUSH: Client-Error: ${error}`);
                    if (this.listenerCount('error')) {
                        this.emit('error', error);
                    }
                    this.stream && this.stream.end();
                    this.client && this.client.close();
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
                this.client.socket && this.client.socket.on('error', (error) => {
                    this._options.logger && this._options.logger(`Alexa-Remote HTTP2-PUSH: Socket-Error: ${error}`);
                    onHttp2Close(error.code, error.message);
                });
            }
            catch (err) {
                this._options.logger && this._options.logger(`Alexa-Remote HTTP2-PUSH: Error on Init ${err.message}`);
                this._options.logger && this._options.logger(err.stack);
                if (this.listenerCount('error')) {
                    this.emit('error', err);
                }
                return;
            }
            this.initTimeout && clearTimeout(this.initTimeout);

            this.initTimeout = setTimeout(() => {
                this._options.logger && this._options.logger('Alexa-Remote HTTP2-PUSH: Initialization not done within 30s');
                try {
                    this.stream && this.stream.end();
                    this.client && this.client.close();
                } catch (err) {
                    // just make sure
                }
                if (this.stream || !this.reconnectTimeout) { // it seems no close was emitted so far?!
                    onHttp2Close();
                }
            }, 30000);
        });
    }

    /** Emits an event from the stream handler, where an error thrown by a listener would end the process. */
    emitSafely(event, ...args) {
        try {
            this.emit(event, ...args);
        } catch (err) {
            this._options.logger && this._options.logger(`Alexa-Remote HTTP2-PUSH: Error in listener for ${event}: ${err.stack}`);
        }
    }

    handleMessage(message) {
        let data;
        try {
            data = JSON.parse(message);
        } catch (err) {
            this.emitSafely('unexpected-response', `Could not parse json: ${message}: ${err.message}`);
            return;
        }
        if (!data.directive || !data.directive.payload || !Array.isArray(data.directive.payload.renderingUpdates)) {
            this._options.logger && this._options.logger(`Alexa-Remote HTTP2-PUSH: Unexpected Response: Could not find renderingUpdates in json: ${message}`);
            return;
        }
        data.directive.payload.renderingUpdates.forEach(update => {
            if (!update || !update.resourceMetadata) {
                this._options.logger && this._options.logger(`Alexa-Remote HTTP2-PUSH: Unexpected Response: Could not find resourceMetadata in renderingUpdates: ${message}`);
                return;
            }
            let command;
            let payload;
            try {
                const dataContent = JSON.parse(update.resourceMetadata);
                command = dataContent.command;
                payload = JSON.parse(dataContent.payload);
            } catch (err) {
                this.emitSafely('unexpected-response', `Could not parse json: ${message}: ${err.message}`);
                return;
            }

            this._options.logger && this._options.logger(`Alexa-Remote HTTP2-PUSH: Command ${command}: ${JSON.stringify(payload, null, 4)}`);
            this.errorRetryCounter = 0;
            this.emitSafely('command', command, payload);
        });
    }

    disconnect() {
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout);
            this.reconnectTimeout = null;
        }
        if (this.pollingTimeout) {
            clearTimeout(this.pollingTimeout);
            this.pollingTimeout = null;
        }
        if (this.initTimeout) {
            clearTimeout(this.initTimeout);
            this.initTimeout = null;
        }
        this.stop = true;
        if (!this.client && !this.stream) {
            return;
        }
        try {
            this.stream && this.stream.end();
            this.client && this.client.close();
        } catch (e) {
            this.connectionActive && this._options.logger && this._options.logger(`Alexa-Remote HTTP2-PUSH: Disconnect error: ${e.message}`);
        }
    }
}

module.exports = AlexaHttp2Push;
