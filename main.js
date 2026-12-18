'use strict';

/*
 * Created with @iobroker/create-adapter v2.0.1
 */

const SettingsLogin = require('./lib/settingsLogin');
const { GIGYA_API_KEY } = require('./lib/constants');

const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 1440;
const DEFAULT_HISTORY_ENTRIES = 100;
const MAX_HISTORY_ENTRIES = 1000;

/** Locales of the My Renault app as listed in renault-api const.py; the first match per country wins. */
const LOCALES = [
  'bg-BG',
  'cs-CZ',
  'da-DK',
  'de-DE',
  'de-AT',
  'de-CH',
  'en-GB',
  'en-IE',
  'es-ES',
  'es-MX',
  'fi-FI',
  'fr-FR',
  'fr-BE',
  'fr-CH',
  'fr-LU',
  'hr-HR',
  'hu-HU',
  'it-IT',
  'it-CH',
  'nl-NL',
  'nl-BE',
  'no-NO',
  'pl-PL',
  'pt-PT',
  'ro-RO',
  'ru-RU',
  'sk-SK',
  'sl-SI',
  'sv-SE',
];

class Renault extends SettingsLogin {
  /**
   * @param {Partial<import('@iobroker/adapter-core').AdapterOptions>} [options={}]
   */
  constructor(options) {
    super(options);
    this.on('ready', this.onReady.bind(this));
    this.on('stateChange', this.onStateChange.bind(this));
    this.on('unload', this.onUnload.bind(this));
    this.on('message', this.onMessage.bind(this));
  }

  /**
   * Is called when databases are connected and adapter received configuration.
   */
  async onReady() {
    // Reset the connection indicator during startup
    await this.setState('info.connection', false, true);
    const interval = Number(this.config.interval);
    const bounded = Number.isFinite(interval)
      ? Math.min(Math.max(interval, MIN_INTERVAL_MINUTES), MAX_INTERVAL_MINUTES)
      : MIN_INTERVAL_MINUTES;
    if (bounded !== interval) {
      this.log.info(
        'Update interval ' +
          this.config.interval +
          ' is outside ' +
          MIN_INTERVAL_MINUTES +
          ' to ' +
          MAX_INTERVAL_MINUTES +
          ' minutes, using ' +
          bounded,
      );
    }
    this.config.interval = bounded;
    // a hand-edited or old config can hold a string or null
    const rawLimit = /** @type {unknown} */ (this.config.chargeHistoryLimit);
    const limit = typeof rawLimit === 'number' || (typeof rawLimit === 'string' && rawLimit.trim() !== '') ? Number(rawLimit) : NaN;
    const historyEntries =
      Number.isFinite(limit) && limit >= 0 ? Math.min(Math.floor(limit), MAX_HISTORY_ENTRIES) : DEFAULT_HISTORY_ENTRIES;
    if (historyEntries !== limit) {
      this.log.warn(
        'Charge history entries ' +
          JSON.stringify(rawLimit) +
          ' is not a number from 0 to ' +
          MAX_HISTORY_ENTRIES +
          ', using ' +
          historyEntries,
      );
    }
    this.config.chargeHistoryLimit = historyEntries;
    /** @type {ioBroker.Timeout | undefined | null} */
    this.reLoginTimeout = null;
    const country = String(this.config.country ?? '')
      .trim()
      .toLowerCase();
    if (/^[a-z]{2}$/.test(country)) {
      this.country = country;
    } else {
      if (country) {
        this.log.warn('Country "' + this.config.country + '" is not a two-letter code, using de');
      }
      this.country = 'de';
    }
    this.locale = LOCALES.find((locale) => locale.endsWith('-' + this.country.toUpperCase())) || 'de-DE';
    if (this.config.brand && this.config.brand !== 'renault' && this.config.brand !== 'alpine') {
      this.log.warn('Brand ' + JSON.stringify(this.config.brand) + ' is unknown, using renault');
    }
    this.brand = this.config.brand === 'alpine' ? 'alpine' : 'renault';
    this.session = {};
    this.apiKey = GIGYA_API_KEY;
    if (this.brand === 'alpine') {
      this.product = 'MYALPINE';
      this.accountTypes = ['MYALPINE'];
    } else {
      this.product = 'MYRENAULT';
      this.accountTypes = ['MYRENAULT', 'MYDACIA'];
    }
    // a space around the email makes Gigya answer 403042 Invalid LoginID; the password stays as typed
    this.config.username = String(this.config.username ?? '').trim();
    if (!this.config.username || !this.config.password) {
      this.credentialsMissing = true;
      this.log.error('Email or password is missing. Enter both in the adapter settings; the adapter does nothing until then.');
      return;
    }
    this.apiKeyUpdate = await this.resolveKamereonKey();

    this.subscribeStates('*.remote.*');

    await this.connectAndPoll().catch((error) => this.log.error('Startup failed: ' + error));
  }

  /**
   * Is called when adapter shuts down - callback has to be called under any circumstances!
   * @param {() => void} callback
   */
  onUnload(callback) {
    try {
      this.unloading = true;
      this.setState('info.connection', false, true).catch(() => {});
      this.pollTimeout && this.clearTimeout(this.pollTimeout);
      this.reLoginTimeout && this.clearTimeout(this.reLoginTimeout);
      Object.values(this.refreshTimeouts).forEach((timer) => timer && this.clearTimeout(timer));
      this.refreshTokenInterval && this.clearInterval(this.refreshTokenInterval);
      this.vehicleListInterval && this.clearInterval(this.vehicleListInterval);
      callback();
    } catch (e) {
      this.log.error('Error onUnload: ' + e);
      callback();
    }
  }
}

if (require.main !== module) {
  // Export the constructor in compact mode
  /**
   * @param {Partial<import('@iobroker/adapter-core').AdapterOptions>} [options={}]
   */
  module.exports = (options) => new Renault(options);
} else {
  // otherwise start the instance directly
  new Renault();
}
