'use strict';

const utils = require('@iobroker/adapter-core');
const axios = require('axios');
const qs = require('qs');
const { LOGIN_REJECTED_CODES, LOGIN_TWO_FACTOR_CODE, TWO_FACTOR_TEXT, GIGYA_API_KEY, GIGYA_URL, deviceCookie } = require('./constants');

const KAMEREON_KEY_URL = 'https://raw.githubusercontent.com/hacf-fr/renault-api/main/src/renault_api/const.py';
// Kamereon key of the My Renault app; renault-api and db-EV/ZoePHP update theirs by hand after Renault changes it.
const BUNDLED_KAMEREON_KEY = 'YjkKtHmGfaceeuExUDKGxrLZGGvtVS0J';
const KAMEREON_KEY = /^[A-Za-z0-9]{20,64}$/;
const KAMEREON_KEY_LINE = /^KAMEREON_APIKEY = "([A-Za-z0-9]{20,64})"\r?$/m;

// Gigya answers these when it is busy or the account is locked for a while: 403048 rate limit, 403120 temporarily locked out
const GIGYA_TEMPORARY_CODES = [403048, 403120];

// Login at Gigya and the Renault account service. Bottom of the adapter class chain:
// Session > Vehicles > Polling > Commands > SettingsLogin > Renault (main.js); each adds one concern.
class Session extends utils.Adapter {
  /** @param {Partial<import('@iobroker/adapter-core').AdapterOptions>} [options] */
  constructor(options) {
    super({
      ...options,
      name: 'renault',
    });
    // Without a timeout a request the cloud never answers stalls every later poll.
    this.requestClient = axios.create({ timeout: 30 * 1000 });
    this.userAgent = 'okhttp/5.3.0';
    /** @type {string} */
    this.brand = 'renault';
    /** @type {string[]} */
    this.accountTypes = [];
    this.credentialsMissing = false;
    this.loginRejected = false;
    this.twoFactorRequired = false;
    this.apiKeyUpdate = BUNDLED_KAMEREON_KEY;
    this.country = 'de';
    this.locale = 'de-DE';
    /** Gigya key, set again by onReady */
    this.apiKey = GIGYA_API_KEY;
    /** @type {'MYRENAULT' | 'MYALPINE'} set by onReady from the brand */
    this.product = 'MYRENAULT';
  }

  /** APK rI2.smali (WiredHeaderAppVersionInterceptor): build={brand}-android-{version};trId={uuid} on wired Kamereon host */
  buildTraceId() {
    const uuid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
    const brand = this.brand;
    const version = brand === 'alpine' ? '6.10.1' : '6.11.2';
    return 'build=' + brand + '-android-' + version + ';trId=' + uuid;
  }

  /**
   * The Kamereon key comes from the settings, else from renault-api (repairs the adapter without a
   * release after Renault changes the key), else from this file. The key itself is never logged.
   *
   * @returns {Promise<string>}
   */
  async resolveKamereonKey() {
    const configured = String(this.config.apiKeyUpdate ?? '').trim();
    if (KAMEREON_KEY.test(configured)) {
      this.log.debug('Kamereon API key: adapter settings');
      return configured;
    }
    if (configured) {
      this.log.warn('The API key in the adapter settings is not valid (20 to 64 letters and digits), it is ignored');
    }
    try {
      const res = await this.requestClient({ method: 'get', url: KAMEREON_KEY_URL, responseType: 'text' });
      const match = typeof res.data === 'string' ? KAMEREON_KEY_LINE.exec(res.data) : null;
      if (match) {
        this.log.debug('Kamereon API key: renault-api lookup');
        return match[1];
      }
      this.log.debug('Kamereon API key lookup found no valid key');
    } catch (error) {
      this.log.debug('Kamereon API key lookup failed: ' + error);
    }
    this.log.debug('Kamereon API key: bundled');
    return BUNDLED_KAMEREON_KEY;
  }

  /** Headers of every Gigya request, as the app sends them. */
  gigyaHeaders() {
    return {
      'User-Agent': this.userAgent,
      Accept: '*/*',
      'Accept-Language': this.locale.toLowerCase(),
      'Cache-Control': 'no-cache',
      'Content-Type': 'application/x-www-form-urlencoded',
    };
  }

  /**
   * Ask Gigya for an id token with a login token.
   *
   * @param {string} loginToken
   */
  requestJwt(loginToken) {
    return this.requestClient({
      method: 'post',
      url: GIGYA_URL + '/accounts.getJWT',
      headers: this.gigyaHeaders(),
      data: qs.stringify({
        format: 'json',
        login_token: loginToken,
        sdk: 'js_latest',
        fields: 'data.personId,data.gigyaDataCenter',
        apikey: this.apiKey,
        expiration: '3600',
      }),
    });
  }

  /**
   * The login session an earlier run stored for this email. A missing, foreign or broken value
   * returns null and only means a password login.
   *
   * @param {string} username
   * @returns {Promise<{ loginToken?: string, gmid?: string, ucid?: string } | null>}
   */
  async readSession(username) {
    try {
      const state = await this.getStateAsync('info.session');
      if (typeof state?.val !== 'string' || !state.val) {
        return null;
      }
      const stored = JSON.parse(this.decrypt(state.val));
      if (typeof stored?.username !== 'string' || stored.username.toLowerCase() !== username.toLowerCase()) {
        return null;
      }
      /** @param {unknown} value */
      const text = (value) => (typeof value === 'string' && value ? value : undefined);
      return { loginToken: text(stored.loginToken), gmid: text(stored.gmid), ucid: text(stored.ucid) };
    } catch {
      return null;
    }
  }

  /**
   * Store the login session encrypted with the system secret, so a restart needs no password login.
   *
   * @param {{ username: string, loginToken?: string, gmid?: string, ucid?: string }} session
   */
  async writeSession(session) {
    await this.setState('info.session', this.encrypt(JSON.stringify(session)), true);
  }

  /**
   * Get an id token with the login token of an earlier run, without the password.
   *
   * @param {{ loginToken?: string, gmid?: string, ucid?: string }} stored
   * @returns {Promise<'ok' | 'invalid' | 'failed'>} invalid: Gigya rejected the token and the
   *   password login follows; failed: no answer or a Gigya server error, the token is kept and
   *   connectAndPoll() backs off
   */
  async resumeSession(stored) {
    let data;
    try {
      data = (await this.requestJwt(/** @type {string} */ (stored.loginToken))).data;
    } catch (error) {
      this.log.warn('Login with the stored session failed: ' + /** @type {Error} */ (error).message);
      return 'failed';
    }
    if (data?.id_token) {
      this.session_data = { cookieValue: stored.loginToken };
      this.session = data;
      this.log.debug('Logged in with the stored session, without the password');
      return 'ok';
    }
    const errorCode = data?.errorCode;
    // Only a Gigya error code that rejects the token drops it; any other answer keeps it
    if (!(Number.isInteger(errorCode) && errorCode > 0 && errorCode < 500000) || GIGYA_TEMPORARY_CODES.includes(errorCode)) {
      this.log.warn('Login with the stored session failed' + (errorCode ? ': Gigya error ' + errorCode : ''));
      return 'failed';
    }
    this.log.info('The stored session is no longer valid (error ' + errorCode + '), logging in with the password');
    await this.writeSession({ username: this.config.username, gmid: stored.gmid, ucid: stored.ucid });
    return 'invalid';
  }

  /**
   * Log in and look up the account. Sets info.connection accordingly.
   *
   * @returns {Promise<boolean>} true when session, id token and account are available
   */
  async login() {
    const ok = await this.loginSteps();
    await this.setState('info.connection', ok, true);
    return ok;
  }

  /**
   * Log in with email and password, store the new login token and get an id token.
   *
   * @param {{ gmid?: string, ucid?: string } | null} stored device ids of an earlier code challenge
   * @returns {Promise<boolean>} true when session and id token are available
   */
  async passwordLogin(stored) {
    this.session_data = await this.requestClient({
      method: 'post',
      url: GIGYA_URL + '/accounts.login',
      headers: { ...this.gigyaHeaders(), ...deviceCookie(stored) },
      data: qs.stringify({
        apikey: this.apiKey,
        format: 'json',
        httpStatusCodes: 'false',
        loginID: this.config.username,
        password: this.config.password,
      }),
    })
      .then((res) => {
        if (res.data.errorMessage) {
          const errorCode = Number(res.data.errorCode);
          this.twoFactorRequired = errorCode === LOGIN_TWO_FACTOR_CODE;
          this.loginRejected = this.twoFactorRequired || LOGIN_REJECTED_CODES.includes(errorCode);
          // only code and message: other fields of the answer can carry the account id
          this.log.error('Login failed: ' + res.data.errorCode + ' ' + res.data.errorMessage);
          return;
        }
        return res.data.sessionInfo;
      })
      .catch((error) => {
        this.log.error('Login failed: ' + error);
        if (error.response) {
          this.log.error(JSON.stringify(error.response.data));
        }
      });
    if (!this.session_data) {
      if (this.twoFactorRequired) {
        await this.registerNotification('renault', 'loginCode', TWO_FACTOR_TEXT).catch((error) =>
          this.log.debug('Notification failed: ' + /** @type {Error} */ (error).message),
        );
        return false;
      }
      this.log.error('No session found for this account. Please login in the app. Maybe a new password is needed.');
      return false;
    }
    if (typeof this.session_data.cookieValue === 'string' && this.session_data.cookieValue) {
      await this.writeSession({
        username: this.config.username,
        loginToken: this.session_data.cookieValue,
        gmid: stored?.gmid,
        ucid: stored?.ucid,
      });
    }
    this.session = {};
    await this.requestJwt(this.session_data.cookieValue)
      .then((res) => {
        this.session = res.data;
      })
      .catch((error) => {
        this.log.error('Getting the id token failed: ' + error);
        if (error.response) {
          this.log.error(JSON.stringify(error.response.data));
        }
      });
    if (!this.session.id_token) {
      return false;
    }
    return true;
  }

  async loginSteps() {
    const stored = await this.readSession(this.config.username);
    const resumed = stored?.loginToken ? await this.resumeSession(stored) : 'invalid';
    if (resumed === 'failed') {
      return false;
    }
    if (resumed === 'invalid' && !(await this.passwordLogin(stored))) {
      return false;
    }
    return await this.requestClient({
      method: 'post',
      url:
        'https://apis.renault.com/myr/api/v1/connection?&country=' +
        this.country.toUpperCase() +
        '&product=' +
        this.product +
        '&locale=' +
        this.locale +
        '&displayAccounts=' +
        this.product,
      headers: {
        'Content-Type': 'application/json',
        Accept: '*/*',
        'User-Agent': this.userAgent,
        apiKey: this.apiKeyUpdate,
        'Accept-Language': this.locale.toLowerCase(),
        'x-gigya-id_token': this.session.id_token,
      },
    })
      .then((res) => {
        const accountTypes = this.accountTypes;
        const filteredAccounts = res.data.currentUser.accounts.filter(function (el) {
          return accountTypes.includes(el.accountType) && el.accountStatus === 'ACTIVE';
        });
        if (filteredAccounts.length === 0) {
          this.log.error('No Account found');
          this.log.error(
            'Accounts of this login: ' + JSON.stringify(res.data.currentUser.accounts.map((el) => el.accountType + ' ' + el.accountStatus)),
          );
          return false;
        }

        this.account = filteredAccounts[0];
        return true;
      })
      .catch((error) => {
        this.log.error('Error while getting account: ' + error);
        if (error.response) {
          this.log.error(JSON.stringify(error.response.data));
          if (error.response.data && JSON.stringify(error.response.data).indexOf('apikey') !== -1) {
            this.log.error('Wrong API Key. Please update API Key in adapter settings');
          }
        }
        return false;
      });
  }
}

module.exports = Session;
