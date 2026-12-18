'use strict';

const qs = require('qs');
const Commands = require('./commands');
const { healthFindings } = require('./health');
const { LOGIN_REJECTED_CODES, LOGIN_TWO_FACTOR_CODE, GIGYA_API_KEY, GIGYA_URL, deviceCookie } = require('./constants');

// completeVerification answers a wrong code with 400006; the challenge stays valid for another try
const TFA_WRONG_CODE = 400006;
const TFA_PENDING_MS = 10 * 60 * 1000;
const TFA_CODE = /^\d{4,10}$/;
const TFA_SENT_TEXT = 'A code was sent to %s. Enter it below and press Confirm code.';
const TFA_CONNECT_TEXT = 'Login confirmed. The adapter connects now.';
const TFA_SAVE_TEXT = 'Login confirmed. Save and close to start the adapter.';
const TFA_CONNECTED_TEXT = 'Login confirmed. The adapter is already connected.';
// Test login sends up to five requests in a row, and the button of the settings page waits 60 s
const SETTINGS_REQUEST_TIMEOUT_MS = 10 * 1000;

const LOGIN_OK_TEXT = 'Email and password are correct. Save and close to start the adapter.';

/**
 * The device ids gmid and ucid from the Set-Cookie headers of accounts.webSdkBootstrap.
 *
 * @param {unknown} setCookie
 * @returns {{ gmid?: string, ucid?: string }}
 */
function deviceIds(setCookie) {
  /** @type {{ gmid?: string, ucid?: string }} */
  const device = {};
  for (const line of Array.isArray(setCookie) ? setCookie : []) {
    const match = /^(gmid|ucid)=([^;\s]{1,500})/.exec(String(line));
    if (match) {
      device[/** @type {'gmid' | 'ucid'} */ (match[1])] = match[2];
    }
  }
  return device;
}

/** An answer of Gigya the code challenge cannot use; Test login reports it as "failed". */
class GigyaError extends Error {
  /**
   * @param {string} message method and Gigya code, never a token
   * @param {number} [gigyaCode]
   */
  constructor(message, gigyaCode = 0) {
    super(message);
    this.gigyaCode = gigyaCode;
  }
}

// Test login and Confirm code of the settings page, including the code challenge.
class SettingsLogin extends Commands {
  /** @param {Partial<import('@iobroker/adapter-core').AdapterOptions>} [options] */
  constructor(options) {
    super(options);
    /** A login test from the settings page is running; a second click waits for it. */
    this.loginTestRunning = false;
    /**
     * The code challenge Test login started; only in memory, and a timer drops it together with
     * the password after TFA_PENDING_MS
     *
     * @type {{ username: string, password: string, regToken: string, gigyaAssertion: string, phvToken: string, device: { gmid: string, ucid: string }, since: number, finalized?: boolean } | null}
     */
    this.pendingTfa = null;
  }

  /**
   * Translate a text of the settings page into the system language.
   *
   * json-config 10 alerts the text mapped to a success answer and then the raw answer again, and
   * admin 8 shows only the last of the two, so a success text has to arrive already translated.
   *
   * @param {string} text English text, the key in admin/i18n
   * @returns {Promise<string>}
   */
  async translate(text) {
    const config = await this.getForeignObjectAsync('system.config').catch(() => null);
    for (const language of [config?.common?.language, 'en']) {
      if (typeof language !== 'string' || !/^[a-z]{2}(-[a-z]{2})?$/.test(language)) {
        continue;
      }
      try {
        const translated = require('../admin/i18n/' + language + '.json')[text];
        if (typeof translated === 'string' && translated) {
          return translated;
        }
      } catch {
        // no file for this language
      }
    }
    return text;
  }

  /**
   * Answers the "Test login" and "Confirm code" buttons of the settings page. Only Gigya is asked,
   * with the values typed into the page, so a wrong email or password shows up before saving. The
   * running session is left alone by Test login. Confirm code stores a new session and reconnects when
   * the instance stopped because of the code. Neither secrets nor the answers of the server are logged.
   *
   * @param {ioBroker.Message} obj
   */
  async onMessage(obj) {
    // admin 8.4.0 and later asks this on every deep check of its page "Health"
    if (obj?.command === 'getHealth' && obj.callback) {
      const findings = healthFindings(
        {
          credentialsMissing: this.credentialsMissing,
          loginRejected: this.loginRejected,
          twoFactorRequired: this.twoFactorRequired,
          quotaPausedUntil: this.quotaPausedUntil,
        },
        Date.now(),
      );
      this.sendTo(obj.from, obj.command, findings, obj.callback);
      return;
    }
    if (!obj?.callback || (obj.command !== 'testLogin' && obj.command !== 'tfaConfirm')) {
      return;
    }
    const reply = (answer) => this.sendTo(obj.from, obj.command, answer, obj.callback);
    const message = obj.message && typeof obj.message === 'object' ? /** @type {Record<string, unknown>} */ (obj.message) : {};
    if (obj.command === 'tfaConfirm') {
      await this.runExclusive(reply, () => this.confirmTwoFactor(message));
      return;
    }
    const username = typeof message.username === 'string' ? message.username.trim() : '';
    const password = typeof message.password === 'string' ? message.password : '';
    if (!username || !password || username.length > 254 || password.length > 1024) {
      reply({ error: 'missing' });
      return;
    }
    await this.runExclusive(reply, () => this.testLogin(username, password));
  }

  /**
   * Run one settings-page action at a time and answer it. A Gigya answer the flow cannot use is
   * "failed"; anything else thrown (network, timeout) is "unreachable".
   *
   * @param {(answer: unknown) => void} reply
   * @param {() => Promise<{ result: string } | { error: string }>} action
   */
  async runExclusive(reply, action) {
    if (this.loginTestRunning) {
      reply({ error: 'busy' });
      return;
    }
    this.loginTestRunning = true;
    try {
      reply(await action());
    } catch (error) {
      this.log.info('Login test failed: ' + /** @type {Error} */ (error).message);
      reply({ error: error instanceof GigyaError ? 'failed' : 'unreachable' });
    } finally {
      this.loginTestRunning = false;
    }
  }

  /**
   * Try email and password from the settings page. When Gigya asks for a code, have it emailed.
   *
   * @param {string} username
   * @param {string} password
   * @returns {Promise<{ result: string } | { error: string }>}
   */
  async testLogin(username, password) {
    this.pendingTfa = null;
    const stored = await this.readSession(username);
    const res = await this.requestClient({
      method: 'post',
      url: GIGYA_URL + '/accounts.login',
      headers: { ...this.gigyaHeaders(), ...deviceCookie(stored) },
      data: qs.stringify({ apikey: GIGYA_API_KEY, format: 'json', httpStatusCodes: 'false', loginID: username, password }),
      timeout: SETTINGS_REQUEST_TIMEOUT_MS,
    });
    const data = res?.data ?? {};
    if (data.sessionInfo?.cookieValue) {
      return { result: await this.translate(LOGIN_OK_TEXT) };
    }
    if (Number(data.errorCode) === LOGIN_TWO_FACTOR_CODE) {
      return await this.startTwoFactor(username, password, data.regToken, stored);
    }
    if (LOGIN_REJECTED_CODES.includes(Number(data.errorCode))) {
      return { error: 'rejected' };
    }
    this.log.info('Login test failed: ' + data.errorCode + ' ' + data.errorMessage);
    return { error: 'failed' };
  }

  /**
   * GET one Gigya method of the code challenge, with the device ids as cookies.
   *
   * @param {string} method e.g. accounts.tfa.initTFA
   * @param {Record<string, string>} params
   * @param {{ gmid: string, ucid: string }} device
   * @param {string} [field] answer field that must be a non-empty string
   * @returns {Promise<Record<string, any>>}
   */
  async gigyaGet(method, params, device, field) {
    const res = await this.requestClient({
      method: 'get',
      url: GIGYA_URL + '/' + method,
      params: { APIKey: GIGYA_API_KEY, format: 'json', ...params },
      headers: { ...this.gigyaHeaders(), ...deviceCookie(device) },
      timeout: SETTINGS_REQUEST_TIMEOUT_MS,
    });
    const data = res?.data ?? {};
    const errorCode = Number(data.errorCode);
    if (errorCode) {
      throw new GigyaError(method + ': ' + errorCode + ' ' + data.errorMessage, errorCode);
    }
    if (field && (typeof data[field] !== 'string' || !data[field])) {
      throw new GigyaError(method + ': no ' + field);
    }
    return data;
  }

  /**
   * Start the code challenge after Test login got 403101 and have Gigya email the code. What
   * Confirm code needs stays in memory for TFA_PENDING_MS.
   *
   * @param {string} username
   * @param {string} password
   * @param {unknown} regToken
   * @param {{ gmid?: string, ucid?: string } | null} stored device ids of an earlier challenge
   * @returns {Promise<{ result: string } | { error: string }>}
   */
  async startTwoFactor(username, password, regToken, stored) {
    if (typeof regToken !== 'string' || !regToken) {
      throw new GigyaError('accounts.login: 403101 without regToken', LOGIN_TWO_FACTOR_CODE);
    }
    let device = stored?.gmid && stored.ucid ? { gmid: stored.gmid, ucid: stored.ucid } : null;
    if (!device) {
      const res = await this.requestClient({
        method: 'get',
        url: GIGYA_URL + '/accounts.webSdkBootstrap',
        params: { APIKey: GIGYA_API_KEY },
        headers: this.gigyaHeaders(),
        timeout: SETTINGS_REQUEST_TIMEOUT_MS,
      });
      const ids = deviceIds(res?.headers?.['set-cookie']);
      if (!ids.gmid || !ids.ucid) {
        throw new GigyaError('accounts.webSdkBootstrap: no device ids');
      }
      device = { gmid: ids.gmid, ucid: ids.ucid };
    }
    const { gigyaAssertion } = await this.gigyaGet(
      'accounts.tfa.initTFA',
      { regToken, provider: 'gigyaEmail', mode: 'verify', ...device },
      device,
      'gigyaAssertion',
    );
    const { emails } = await this.gigyaGet('accounts.tfa.email.getEmails', { gigyaAssertion }, device);
    // Known limit: with several addresses for the code, the first one is used
    const email = Array.isArray(emails) ? emails.find((entry) => typeof entry?.id === 'string' && entry.id) : undefined;
    if (!email) {
      return { error: 'noEmail' };
    }
    const { phvToken } = await this.gigyaGet(
      'accounts.tfa.email.sendVerificationCode',
      { gigyaAssertion, emailID: email.id, lang: this.locale.slice(0, 2) },
      device,
      'phvToken',
    );
    const pending = { username, password, regToken, gigyaAssertion, phvToken, device, since: Date.now() };
    this.pendingTfa = pending;
    // the password must not outlive the challenge; a timer of an older challenge leaves a newer one alone
    this.setTimeout(() => {
      if (this.pendingTfa === pending) {
        this.pendingTfa = null;
      }
    }, TFA_PENDING_MS);
    const address = typeof email.obfuscated === 'string' ? email.obfuscated.slice(0, 100) : '?';
    return { result: (await this.translate(TFA_SENT_TEXT)).replace('%s', () => address) };
  }

  /**
   * Confirm the emailed code. Gigya then remembers the device, and the login token is stored. For
   * the configured email an instance that is not connected connects now with that token.
   *
   * @param {Record<string, unknown>} message
   * @returns {Promise<{ result: string } | { error: string }>}
   */
  async confirmTwoFactor(message) {
    const code = typeof message.code === 'string' ? message.code.trim() : '';
    if (!TFA_CODE.test(code)) {
      return { error: 'invalidCode' };
    }
    const pending = this.pendingTfa;
    if (!pending || Date.now() - pending.since > TFA_PENDING_MS) {
      this.pendingTfa = null;
      return { error: 'noPending' };
    }
    const { device, gigyaAssertion } = pending;
    // After the code was accepted only the login is left; a retry must not use the spent phvToken again
    if (!pending.finalized) {
      let providerAssertion;
      try {
        ({ providerAssertion } = await this.gigyaGet(
          'accounts.tfa.email.completeVerification',
          { gigyaAssertion, phvToken: pending.phvToken, code },
          device,
          'providerAssertion',
        ));
      } catch (error) {
        if (error instanceof GigyaError && error.gigyaCode === TFA_WRONG_CODE) {
          return { error: 'wrongCode' };
        }
        throw error;
      }
      // tempDevice=false: Gigya remembers this device and does not ask again for about 30 days
      await this.gigyaGet(
        'accounts.tfa.finalizeTFA',
        { gigyaAssertion, providerAssertion, regToken: pending.regToken, tempDevice: 'false' },
        device,
      );
      pending.finalized = true;
    }
    const res = await this.requestClient({
      method: 'post',
      url: GIGYA_URL + '/accounts.login',
      headers: { ...this.gigyaHeaders(), ...deviceCookie(device) },
      data: qs.stringify({
        apikey: GIGYA_API_KEY,
        format: 'json',
        httpStatusCodes: 'false',
        loginID: pending.username,
        password: pending.password,
      }),
      timeout: SETTINGS_REQUEST_TIMEOUT_MS,
    });
    const loginToken = res?.data?.sessionInfo?.cookieValue;
    if (typeof loginToken !== 'string' || !loginToken) {
      const errorCode = Number(res?.data?.errorCode);
      throw new GigyaError('accounts.login after the code: ' + errorCode + ' ' + res?.data?.errorMessage, errorCode);
    }
    this.pendingTfa = null;
    // Known limit: there is one session slot. A code confirmed for another email replaces the stored
    // session and device ids of the configured account, so until that email is saved, the next
    // password login of the configured account (after a restart) asks for a code again.
    await this.writeSession({ username: pending.username, loginToken, ...device });
    // without a password onReady() stopped before connecting, so only saving the settings starts the adapter
    const configured = Boolean(this.config.password) && pending.username.toLowerCase() === String(this.config.username ?? '').toLowerCase();
    if (!configured) {
      return { result: await this.translate(TFA_SAVE_TEXT) };
    }
    // a running session stays; the stored token serves the next login
    if ((await this.getStateAsync('info.connection'))?.val === true) {
      return { result: await this.translate(TFA_CONNECTED_TEXT) };
    }
    this.twoFactorRequired = false;
    this.loginRejected = false;
    this.reconnect(0);
    return { result: await this.translate(TFA_CONNECT_TEXT) };
  }
}

module.exports = SettingsLogin;
