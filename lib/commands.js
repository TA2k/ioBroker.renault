'use strict';

const Polling = require('./polling');
const {
  TWO_FACTOR_TEXT,
  HOUR_MS,
  DAY_MS,
  DEFAULT_TEMPERATURE,
  REFRESH_BUTTONS,
  CHARGE_LIMITS,
  CHARGE_LIMIT_STEP,
  isValidChargeLimit,
  CHARGE_MODES,
  KCA,
  KCM,
  REMOTE_COMMANDS,
  isQuotaError,
  isValidTemperature,
} = require('./constants');
/** @typedef {import('./constants').RefreshButton} RefreshButton */
/** @typedef {import('./constants').RemoteCommand} RemoteCommand */

// Remote states: commands to the car and the buttons that read one endpoint.
class Commands extends Polling {
  /**
   * Is called if a subscribed state changes
   *
   * @param {string} id
   * @param {ioBroker.State | null | undefined} state
   */
  async onStateChange(id, state) {
    if (!state || state.ack) {
      return;
    }
    const [, , vin, channel, path] = id.split('.');
    if (channel !== 'remote' || !this.deviceArray.includes(vin)) {
      return;
    }
    if (path === 'climateTemperature') {
      if (isValidTemperature(state.val)) {
        await this.setState(id, state.val, true);
      } else {
        this.log.warn('climateTemperature must be a number above 0, got ' + JSON.stringify(state.val) + '. Value ignored');
      }
      return;
    }
    if (this.loginRejected) {
      // a command would end in a login attempt with the rejected credentials
      await this.reportCommandError(
        vin,
        this.twoFactorRequired
          ? path + ': ' + TWO_FACTOR_TEXT + '. Nothing sent'
          : path + ': the login was rejected, check email and password and restart the instance. Nothing sent',
      );
      if (typeof state.val === 'boolean') {
        await this.setState(id, false, true);
      }
      return;
    }
    if (Object.hasOwn(CHARGE_LIMITS, path)) {
      await this.setChargeLimit(id, vin, /** @type {keyof typeof CHARGE_LIMITS} */ (path), state.val);
      return;
    }
    if (path === 'chargeMode') {
      await this.setChargeMode(id, vin, state.val);
      return;
    }
    if (Object.hasOwn(REFRESH_BUTTONS, path)) {
      try {
        if (state.val === true) {
          await this.pressRefresh(vin, path, REFRESH_BUTTONS[path]);
        } else if (state.val !== false) {
          await this.reportCommandError(vin, path + ' is a button and takes true, got ' + JSON.stringify(state.val) + '. Nothing sent');
        }
      } finally {
        await this.setState(id, false, true);
      }
      return;
    }
    if (path === 'refreshAll') {
      this.log.info('Force refresh');
      try {
        await this.pollNow();
      } catch (error) {
        this.log.error('Refresh failed: ' + error);
      } finally {
        // a button is confirmed by resetting it
        await this.setState(id, false, true);
      }
      return;
    }
    const [, key, action] = /^(.+)(Start|Stop)$/.exec(path) ?? [];
    if (!key || !Object.hasOwn(REMOTE_COMMANDS, key)) {
      this.log.debug('No command behind ' + path + ', nothing sent');
      return;
    }
    try {
      if (state.val === true) {
        await this.runCommand(vin, path, REMOTE_COMMANDS[key], action === 'Start');
      } else if (state.val !== false) {
        await this.reportCommandError(vin, path + ' is a button and takes true, got ' + JSON.stringify(state.val) + '. Nothing sent');
      }
    } finally {
      // a button is confirmed by resetting it; the outcome is in lastCommandError
      await this.setState(id, false, true);
    }
  }

  /**
   * @param {string} vin
   * @param {string} path state id below remote, used as command name
   * @param {RemoteCommand} command
   * @param {boolean} on
   */
  async runCommand(vin, path, command, on) {
    const request = this.commandRequest(vin, command, on);
    if (!request) {
      await this.reportCommandError(vin, path + ' is not supported on this model. Nothing sent');
      return;
    }
    if (request === 'settings') {
      await this.startChargingViaSettings(vin, path);
      return;
    }
    const body = request.body;
    if (command === REMOTE_COMMANDS.climate && on) {
      const temperature = (await this.getStateAsync(vin + '.remote.climateTemperature'))?.val ?? DEFAULT_TEMPERATURE;
      if (!isValidTemperature(temperature)) {
        await this.reportCommandError(
          vin,
          'climateTemperature must be a number above 0, got ' + JSON.stringify(temperature) + '. Nothing sent',
        );
        return;
      }
      body.attributes = { ...body.attributes, targetTemperature: temperature };
    }
    await this.sendCommand(vin, path, this.kamereonUrl(request.base, vin, request.endpoint), { data: body });
  }

  /**
   * Vehicles that charge by schedule start charging when every program is switched off
   * (renault-api, same as the My Renault app). Only the app switches them on again.
   *
   * @param {string} vin
   * @param {string} name command name for log and lastCommandError
   */
  async startChargingViaSettings(vin, name) {
    const url = this.kamereonUrl(KCM, vin, 'ev/settings');
    let settings;
    try {
      settings = (await this.requestClient({ method: 'get', url, headers: this.commandHeaders() })).data;
    } catch (error) {
      const quota = isQuotaError(error);
      await this.reportCommandError(
        vin,
        name + ' failed, reading the charge settings failed: ' + (quota ? 'the Renault request quota is used up' : error.message),
      );
      if (quota) {
        this.pauseForQuota();
      }
      return;
    }
    if (!settings || typeof settings !== 'object' || !Array.isArray(settings.programs)) {
      await this.reportCommandError(vin, name + ' failed, the charge settings have no program list. Nothing sent');
      return;
    }
    const body = { ...settings, programs: settings.programs.map((program) => ({ ...program, programActivationStatus: false })) };
    await this.sendCommand(vin, name, url, body);
  }

  /**
   * Read one endpoint later; an ask… button first asks the car to upload it and reads only when the
   * cloud accepted that request.
   *
   * @param {string} vin
   * @param {string} name state id of the button
   * @param {RefreshButton} button
   */
  async pressRefresh(vin, name, button) {
    if (!this.refreshSupported(vin, button)) {
      await this.reportCommandError(vin, name + ' is not supported on this model. Nothing sent');
      return;
    }
    const pauseMs = this.quotaPausedUntil - Date.now();
    if (pauseMs > 0) {
      await this.reportCommandError(
        vin,
        name + ': polling pauses for the Renault request quota for ' + Math.ceil(pauseMs / 60000) + ' more minutes. Nothing sent',
      );
      return;
    }
    const ignoredSince = this.ignoreState[vin]?.[button.path];
    if (ignoredSince !== undefined && Date.now() - ignoredSince < DAY_MS) {
      await this.reportCommandError(
        vin,
        name +
          ': the car did not offer ' +
          button.path +
          ' at the last request, it is asked again in ' +
          Math.ceil((ignoredSince + DAY_MS - Date.now()) / HOUR_MS) +
          ' hours. Nothing sent',
      );
      return;
    }
    if (button.action) {
      const url = this.kamereonUrl(KCA, vin, button.action);
      if (!(await this.sendCommand(vin, name, url, { data: { type: button.type } }, false))) {
        return;
      }
    }
    this.log.debug(name + ' of ' + vin + ': reading ' + button.path + ' in ' + button.delayMs / 1000 + ' s');
    this.scheduleRefresh(vin, button.path, button.delayMs);
  }

  /**
   * @param {string} id
   * @param {string} vin
   * @param {unknown} mode
   */
  async setChargeMode(id, vin, mode) {
    if (this.endpointMode(vin, 'actions/charge-set-mode') === null) {
      await this.reportCommandError(vin, 'chargeMode is not supported on this model. Nothing sent');
      return;
    }
    if (typeof mode !== 'string' || !Object.hasOwn(CHARGE_MODES, mode)) {
      await this.reportCommandError(
        vin,
        'chargeMode must be one of ' + Object.keys(CHARGE_MODES).join(', ') + ', got ' + JSON.stringify(mode) + '. Nothing sent',
      );
      return;
    }
    const body = { data: { type: 'ChargeMode', attributes: { action: mode } } };
    if (await this.sendCommand(vin, 'chargeMode', this.kamereonUrl(KCA, vin, 'actions/charge-mode'), body)) {
      await this.setState(id, mode, true);
    }
  }

  /**
   * The endpoint takes both limits, so the other one comes from the last hourly read.
   *
   * @param {string} id
   * @param {string} vin
   * @param {keyof typeof CHARGE_LIMITS} path
   * @param {unknown} value
   */
  async setChargeLimit(id, vin, path, value) {
    const limit = CHARGE_LIMITS[path];
    if (!isValidChargeLimit(value, limit)) {
      await this.reportCommandError(
        vin,
        path +
          ' must be a multiple of ' +
          CHARGE_LIMIT_STEP +
          ' from ' +
          limit.min +
          ' to ' +
          limit.max +
          ', got ' +
          JSON.stringify(value) +
          '. Nothing sent',
      );
      return;
    }
    const other = (await this.getStateAsync(vin + '.soc-levels.' + limit.other))?.val;
    const otherLimit = Object.values(CHARGE_LIMITS).find((entry) => entry.key === limit.other);
    if (!otherLimit || !isValidChargeLimit(other, otherLimit)) {
      await this.reportCommandError(
        vin,
        path + ': the current ' + limit.other + ' is not known yet, try again after the next hourly poll. Nothing sent',
      );
      return;
    }
    if (await this.sendCommand(vin, path, this.kamereonUrl(KCM, vin, 'ev/soc-levels'), { [limit.key]: value, [limit.other]: other })) {
      await this.setState(id, value, true);
      // soc-levels is read hourly; show the accepted value at once
      await this.setState(vin + '.soc-levels.' + limit.key, value, true);
    }
  }

  /**
   * @param {string} base KCA or KCM
   * @param {string} vin
   * @param {string} endpoint
   */
  kamereonUrl(base, vin, endpoint) {
    return (
      'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
      this.account.accountId +
      '/kamereon/' +
      base +
      vin +
      '/' +
      endpoint +
      '?country=' +
      this.country
    );
  }

  /** @returns {Record<string, string>} */
  commandHeaders() {
    return {
      apikey: this.apiKeyUpdate,
      'content-type': 'application/vnd.api+json',
      accept: '*/*',
      'user-agent': this.userAgent,
      'accept-language': this.locale.toLowerCase(),
      'x-gigya-id_token': this.session.id_token,
      'X-Amzn-Trace-Id': this.buildTraceId(),
    };
  }

  /**
   * POST a command and record the outcome in remote.lastCommandError.
   * Polls 20 seconds later, so the result shows up in the data states.
   *
   * @param {string} vin
   * @param {string} name command name for log and lastCommandError
   * @param {string} url
   * @param {unknown} data request body
   * @param {boolean} [pollAfter] false when the caller reads the result itself
   * @returns {Promise<boolean>} true when the cloud accepted the command
   */
  async sendCommand(vin, name, url, data, pollAfter = true) {
    this.log.debug(name + ' for ' + vin + ': ' + JSON.stringify(data));
    let accepted = false;
    try {
      const res = await this.requestClient({ method: 'post', url, headers: this.commandHeaders(), data });
      this.log.info('Command ' + name + ' for ' + vin + ' accepted');
      this.log.debug(JSON.stringify(res.data));
      await this.setState(vin + '.remote.lastCommandError', '', true);
      accepted = true;
    } catch (error) {
      const code = error.response?.data?.errors?.[0]?.errorCode;
      const quota = isQuotaError(error);
      const reason = quota ? 'the Renault request quota is used up' : error.message;
      const message = 'Command ' + name + ' failed: ' + reason + (code ? ' (' + code + ')' : '');
      this.log.error(message + ' for ' + vin);
      error.response && this.log.debug(JSON.stringify(error.response.data));
      await this.setState(vin + '.remote.lastCommandError', message, true);
      if (quota) {
        this.pauseForQuota();
      }
    }
    if (pollAfter) {
      this.schedulePoll(20 * 1000);
    }
    return accepted;
  }

  /**
   * @param {string} vin
   * @param {string} message
   */
  async reportCommandError(vin, message) {
    this.log.warn(message + ' (' + vin + ')');
    await this.setState(vin + '.remote.lastCommandError', message, true);
  }
}

module.exports = Commands;
