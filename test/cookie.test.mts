import { describe, it, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { AlexaRemote } from 'alexa-remote2';
import { AlexaRemoteClass, FakeAmazon, call, initOptions } from './helpers.mts';

const DAY = 24 * 60 * 60 * 1000;

type Result = Record<string, any>;
type CookieCallback = (err: any, res: Result | null) => void;

/** Cookie data as delivered by alexa-cookie2 */
const cookieData = (name: string): Result => ({
    localCookie: `session-id=${name}; csrf=CSRF-${name};`,
    refreshToken: `REFRESH-${name}`,
    tokenDate: Date.now(),
    dataVersion: 2,
    deviceAppName: 'TestApp',
    macDms: { device_private_key: `KEY-${name}`, adp_token: `ADP-${name}` },
});

/** Replacement for alexa-cookie2 with controllable answers */
class FakeCookie {
    logins = 0;
    refreshes: { options: Result; callback: CookieCallback }[] = [];
    onLogin: (callback: CookieCallback) => void = callback => callback(null, cookieData('LOGIN'));
    onRefresh: (options: Result, callback: CookieCallback) => void = () => undefined;

    generateAlexaCookie(_email: unknown, _password: unknown, _options: Result, callback: CookieCallback): void {
        this.logins++;
        this.onLogin(callback);
    }
    refreshAlexaCookie(options: Result, callback: CookieCallback): void {
        this.refreshes.push({ options, callback });
        this.onRefresh(options, callback);
    }
    getDeviceAppName(): string {
        return 'TestApp';
    }
    stopProxyServer(): void {
        // nothing to stop
    }
}

/** Waits until all pending answers of the fake server are processed */
const settle = async (): Promise<void> => {
    for (let i = 0; i < 100; i++) {
        await new Promise(resolve => setImmediate(resolve));
    }
};

describe('cookie handling', () => {
    let fake: FakeAmazon;
    let cookie: FakeCookie;
    let alexa: AlexaRemote;

    beforeEach(() => {
        fake = new FakeAmazon();
        fake.install();
        cookie = new FakeCookie();
        alexa = new AlexaRemoteClass();
        alexa.alexaCookie = cookie as any;
    });

    afterEach(() => {
        mock.timers.reset();
        alexa.stop();
        fake.uninstall();
    });

    /** Options with registration data that is old enough for a refresh */
    const outdated = (): Result => ({
        cookie: { ...cookieData('OLD'), tokenDate: Date.now() - 2 * DAY },
        cookieRefreshInterval: 0,
    });

    it('uses the registration data for access tokens when the cookie is a string', async () => {
        assert.ifError((await call(cb => alexa.init(initOptions(), cb))).err);
        assert.equal(alexa.cookieData.refreshToken, 'REFRESH');
    });

    it('continues with the existing cookie when the refresh fails with a network error', async () => {
        cookie.onRefresh = (_options, callback) => callback(Object.assign(new Error('x'), { code: 'ENOTFOUND' }), null);
        assert.ifError((await call(cb => alexa.init(outdated(), cb))).err);
        assert.equal(cookie.logins, 0);
        assert.equal(alexa.csrf, 'CSRF-OLD');
    });

    it('starts a login when Amazon rejects the refresh token and uses the new macDms', async () => {
        cookie.onRefresh = (_options, callback) => callback(new Error('rejected'), null);
        assert.ifError((await call(cb => alexa.init(outdated(), cb))).err);
        assert.equal(cookie.logins, 1);
        assert.equal(alexa.macDms?.adp_token, 'ADP-LOGIN');
        assert.equal(alexa.cookieData.refreshToken, 'REFRESH-LOGIN');
    });

    it('starts a login when the cookie is still invalid after a refresh', async () => {
        fake.on(/\/api\/customer-status/, { status: 401 });
        cookie.onRefresh = (_options, callback) => callback(null, cookieData('NEW'));
        assert.ifError((await call(cb => alexa.init(outdated(), cb))).err);
        assert.equal(cookie.refreshes.length, 1);
        assert.equal(cookie.logins, 1);
    });

    it('reports an error when a login returns no macDms', async () => {
        cookie.onLogin = callback => callback(null, { ...cookieData('LOGIN'), macDms: undefined });
        const { err } = await call(cb => alexa.init({ cookieRefreshInterval: 0 }, cb));
        assert.equal(err.message, 'Login returned no macDms');
        assert.equal(cookie.logins, 1);
    });

    it('shares a running refresh and does not change the registration data on a failure', async () => {
        const options = outdated();
        options.formerRegistrationData = options.cookie;
        alexa._options = options;
        const before = structuredClone(options.formerRegistrationData);
        const results = [1, 2].map(
            () =>
                new Promise<any[]>(resolve =>
                    alexa.refreshCookie((err, res, login) => resolve([err?.message, res, login])),
                ),
        );
        assert.equal(cookie.refreshes.length, 1);
        const { options: passed, callback } = cookie.refreshes[0];
        passed.formerRegistrationData.accessToken = 'ACCESS';
        passed.formerRegistrationData.refreshToken = 'BROKEN';
        callback(new Error('failed later'), null);
        // Amazon accepted the refresh token, so no login is required
        assert.deepEqual(await Promise.all(results), [
            ['failed later', null, false],
            ['failed later', null, false],
        ]);
        assert.deepEqual(options.formerRegistrationData, before);
    });

    it('stops waiting for a refresh after 60 seconds and ignores the late answer', () => {
        mock.timers.enable({ apis: ['setTimeout'] });
        alexa._options = { formerRegistrationData: cookieData('OLD') as any };
        const results = new Array<any[]>();
        alexa.refreshCookie((err, _res, login) => results.push([(err as any)?.code, login]));
        mock.timers.tick(59999);
        assert.equal(results.length, 0);
        mock.timers.tick(1);
        cookie.refreshes[0].callback(null, cookieData('LATE'));
        assert.deepEqual(results, [['ETIMEDOUT', false]]);
        // the next call starts a new refresh
        alexa.refreshCookie(() => undefined);
        assert.equal(cookie.refreshes.length, 2);
    });

    it('requires a login when there is no registration data', async () => {
        alexa._options = {};
        const login = await new Promise(resolve => alexa.refreshCookie((_err, _res, login) => resolve(login)));
        assert.equal(login, true);
    });

    it('does not send a request again after a later timed refresh', async () => {
        mock.timers.enable({ apis: ['setTimeout'] });
        const events = new Array<string>();
        alexa.init({ cookie: cookieData('A'), cookieRefreshInterval: DAY }, err => events.push(`init ${err}`));
        await settle();
        // the cookie expires, the request repeats the initialization
        alexa.lastAuthCheck = 0;
        let expired = true;
        fake.on(/\/api\/customer-status/, () => {
            const status = expired ? 401 : 200;
            expired = false;
            return { status, body: {} };
        });
        fake.on(/\/api\/household/, { body: { ok: 1 } });
        alexa.getHousehold(() => events.push('request'));
        await settle();
        assert.deepEqual(events, ['init undefined', 'request']);

        mock.timers.tick(DAY);
        await settle();
        assert.deepEqual(events, ['init undefined', 'request', 'init undefined']);
        assert.equal(fake.find(/\/api\/household/).length, 1);
    });

    it('answers a request only once when a login reports the proxy URL first', async () => {
        fake.on(/\/api\/customer-status/, { status: 401 });
        alexa._options = { cookieRefreshInterval: 0 };
        cookie.onLogin = callback => {
            callback(new Error('Please open http://127.0.0.1/'), null);
            callback(null, cookieData('LOGIN'));
        };
        const results = new Array<string | undefined>();
        alexa.getHousehold(err => results.push(err?.message));
        await settle();
        assert.deepEqual(results, ['Cookie invalid, Renew unsuccessful']);
        assert.equal(fake.find(/\/api\/household/).length, 0);
    });

    it('reports an error when no access token is available', async () => {
        alexa._options = { amazonPage: 'amazon.de' };
        const { err: noData } = await call(cb => alexa.updateApiBearerToken(cb));
        assert.equal(noData.message, 'No registration data available to request an access token');

        alexa.cookieData = cookieData('A');
        fake.on(/\/auth\/token/, { body: { error: 'x' } });
        const { err: noToken } = await call(cb => alexa.updateApiBearerToken(cb));
        assert.equal(noToken.message, 'No access token received');
    });

    it('uses the new cookie after a successful refresh', async () => {
        cookie.onRefresh = (_options, callback) => callback(null, cookieData('NEW'));
        assert.ifError((await call(cb => alexa.init(outdated(), cb))).err);
        assert.equal(alexa.csrf, 'CSRF-NEW');
        assert.equal(alexa.cookieData.refreshToken, 'REFRESH-NEW');
        assert.equal(cookie.logins, 0);
    });

    it('accepts a cookie string on a new instance', async () => {
        assert.equal((await call(cb => alexa.init('a=b; csrf=STRING;', cb))).err, undefined);
        // no registration data exists, so a login provided it
        assert.equal(cookie.logins, 1);
        assert.equal(alexa._options.amazonPage, 'amazon.de');
    });

    it('stops all timers with stop()', async () => {
        mock.timers.enable({ apis: ['setTimeout'] });
        const options = { cookie: cookieData('A'), cookieRefreshInterval: DAY, autoQueryActivityOnTrigger: true };
        alexa.init(options);
        await settle();
        alexa.simulateActivity('S1', 'C1');
        alexa.stop();
        const before = fake.requests.length;
        mock.timers.tick(2 * DAY);
        await settle();
        assert.equal(fake.requests.length, before);
    });

    it('does not repeat a voice history query that is answered after stop()', async () => {
        mock.timers.enable({ apis: ['setTimeout'] });
        alexa.init({ cookie: cookieData('A'), cookieRefreshInterval: 0, autoQueryActivityOnTrigger: true });
        await settle();
        fake.on(/customer-history-records/, { body: { customerHistoryRecords: [] } });
        alexa.simulateActivity('S1', 'C1');
        mock.timers.tick(4000);
        assert.equal(alexa.activityUpdateRunning, true);
        alexa.stop();
        await settle();
        assert.equal(alexa.activityUpdateRunning, false);
        assert.equal(alexa.activityUpdateTimeout, null);
    });
});
