'use strict';

const Vehicles = require('./vehicles');
const { TWO_FACTOR_TEXT, HOUR_MS, DAY_MS, CHARGE_LIMITS, isValidChargeLimit, CHARGE_MODES, isQuotaError } = require('./constants');

const QUOTA_PAUSE_MINUTES = [15, 30, 60];

// Home Assistant limits its Renault integration to 60 requests per hour for the same reason.
const QUOTA_PER_HOUR = 60;

/** Least time between two single-endpoint reads of the same vehicle and endpoint. */
const REFRESH_GAP_MS = 3 * 60 * 1000;
/** Delay of a single-endpoint read that meets a running full poll. */
const REFRESH_RETRY_MS = 30 * 1000;

/** @typedef {{ path: string, url: string, desc: string, channel?: string, isHistory?: boolean, hourly?: boolean, replace?: boolean }} Endpoint */

/** Units of known vehicle data keys; json2iob matches them by the last id segment. */
const DATA_UNITS = {
  batteryLevel: '%',
  batteryAutonomy: 'km',
  batteryAvailableEnergy: 'kWh',
  batteryTemperature: '°C',
  chargingRemainingTime: 'min',
  totalMileage: 'km',
  fuelAutonomy: 'km',
  fuelQuantity: 'l',
  externalTemperature: '°C',
  internalTemperature: '°C',
  socThreshold: '%',
  chargeStartBatteryLevel: '%',
  chargeEndBatteryLevel: '%',
  chargeBatteryLevelRecovered: '%',
  socMin: '%',
  socTarget: '%',
  flPressure: 'mbar',
  frPressure: 'mbar',
  rlPressure: 'mbar',
  rrPressure: 'mbar',
};

/** Roles of known vehicle data keys; everything else keeps the role json2iob derives from the type. */
const DATA_ROLES = {
  batteryLevel: 'value.battery',
  batteryAutonomy: 'value.distance',
  totalMileage: 'value.distance',
  fuelAutonomy: 'value.distance',
  fuelQuantity: 'value.fill',
  batteryTemperature: 'value.temperature',
  externalTemperature: 'value.temperature',
  internalTemperature: 'value.temperature',
  flPressure: 'value.pressure',
  frPressure: 'value.pressure',
  rlPressure: 'value.pressure',
  rrPressure: 'value.pressure',
  gpsLatitude: 'value.gps.latitude',
  gpsLongitude: 'value.gps.longitude',
};

/** Meaning of the status codes of battery-status, from renault-api kamereon/enums.py (ChargeState, PlugState). */
const DATA_STATES = {
  plugStatus: { 0: 'unplugged', 1: 'plugged', '-1': 'plug error', '-2147483648': 'unknown' },
  chargingStatus: {
    0: 'not charging',
    0.1: 'waiting for a planned charge',
    0.2: 'charge ended',
    0.3: 'waiting for current charge',
    0.4: 'energy flap opened',
    1: 'charging',
    // not charging on the Zoe up to ZE40, a charge error from ZE50 on
    '-1': 'not charging or charge error',
    '-1.1': 'unavailable',
    '-1.3': 'V2G charging waiting',
    '-1.4': 'V2L connected',
    '-1.5': 'V2G discharging',
    '-1.6': 'V2G charging',
  },
};

/**
 * An answer that carries only a message instead of vehicle data.
 *
 * @param {unknown} body
 */
function isPlaceholder(body) {
  return (
    body !== null &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    Object.keys(body).length === 1 &&
    typeof (/** @type {Record<string, unknown>} */ (body).message) === 'string'
  );
}

// Connecting, the poll schedule, single-endpoint reads, token refresh and the request quota.
class Polling extends Vehicles {
  /** @param {Partial<import('@iobroker/adapter-core').AdapterOptions>} [options] */
  constructor(options) {
    super(options);
    /**
     * vin -> endpoint path -> start of an unbroken series of server errors, and whether the endpoint
     * is asked only hourly because the series lasts 24 hours
     *
     * @type {Record<string, Record<string, { since: number, hourly: boolean }>>}
     */
    this.serverErrors = {};
    /** @type {ioBroker.Interval | undefined | null} */
    this.refreshTokenInterval = null;
    /** @type {ioBroker.Interval | undefined | null} */
    this.vehicleListInterval = null;
    /** @type {ioBroker.Timeout | undefined | null} */
    this.pollTimeout = null;
    this.polling = false;
    this.startAttempt = 0;
    this.quotaStrikes = 0;
    this.quotaPausedUntil = 0;
    this.lastHourlyPoll = -Infinity;
    this.budgetChecked = false;
    /** @type {Record<string, 'cockpit' | 'cockpitv2'>} */
    this.cockpitChoice = {};
    /** @type {Record<string, ioBroker.Timeout | undefined>} "vin path" -> pending single-endpoint read */
    this.refreshTimeouts = {};
    /** @type {Record<string, number>} "vin path" -> time of the last single-endpoint read */
    this.lastRefresh = {};
    /** @type {Set<Promise<void>>} single-endpoint reads in flight; a full poll waits for them */
    this.refreshes = new Set();
    /** Set by onUnload; nothing schedules a timer after it. */
    this.unloading = false;
    /** @type {ioBroker.Timeout | undefined | null} */
    this.reLoginTimeout = null;
  }

  /**
   * Log in, load the vehicles and start polling. A network or server failure is retried with
   * growing delay (5 min doubling up to 60 min). A login the account service rejected is not
   * retried, so wrong credentials cannot lock the account.
   */
  async connectAndPoll() {
    if ((await this.login()) && (await this.getDeviceList())) {
      this.startAttempt = 0;
      this.twoFactorRequired = false;
      this.loginRejected = false;
      // a login code notification of an earlier attempt is solved now
      this.sendToHost(this.host ?? null, 'clearNotifications', {
        scope: 'renault',
        category: 'loginCode',
        instance: 'system.adapter.' + this.namespace,
      });
      await this.migrateChargeHistoryV1();
      await this.loadCockpitChoice();
      // a failed first poll must not skip the intervals below; the next poll is already scheduled
      await this.runPoll().catch((error) => this.log.error('Poll failed: ' + error));
      if (this.unloading) {
        return;
      }
      // a relogin planned during that poll comes back here and would otherwise start a second pair
      this.refreshTokenInterval && this.clearInterval(this.refreshTokenInterval);
      this.vehicleListInterval && this.clearInterval(this.vehicleListInterval);
      this.refreshTokenInterval = this.setInterval(() => {
        this.refreshToken();
      }, 3500 * 1000);
      // getDeviceList() catches its own errors
      this.vehicleListInterval = this.setInterval(() => this.getDeviceList(), DAY_MS);
      return;
    }
    if (this.twoFactorRequired) {
      this.log.error(TWO_FACTOR_TEXT + '. Nothing more is tried until the code is confirmed or the instance is restarted.');
      return;
    }
    if (this.loginRejected) {
      this.log.error('Login rejected. Check email and password in the adapter settings, then restart the instance.');
      return;
    }
    if (this.unloading) {
      return;
    }
    const delayMinutes = Math.min(5 * 2 ** this.startAttempt, 60);
    this.startAttempt++;
    this.log.warn('Connection to the Renault cloud failed. Next attempt in ' + delayMinutes + ' minutes');
    this.reLoginTimeout = this.setTimeout(
      () => this.connectAndPoll().catch((error) => this.log.error('Connection attempt failed: ' + error)),
      delayMinutes * 60 * 1000,
    );
  }

  /**
   * Schedule the next poll first, then poll. A slow poll therefore never stops the schedule, and
   * pollNow() skips a poll that would overlap.
   */
  async runPoll() {
    const intervalMs = this.config.interval * 60 * 1000;
    this.schedulePoll(intervalMs);
    await this.pollNow();
    const pauseMs = this.quotaPausedUntil - Date.now();
    if (pauseMs > 0) {
      this.schedulePoll(Math.max(pauseMs, intervalMs));
    }
  }

  /**
   * Replace the pending poll timer.
   *
   * @param {number} delayMs
   */
  schedulePoll(delayMs) {
    if (this.unloading) {
      return;
    }
    this.pollTimeout && this.clearTimeout(this.pollTimeout);
    this.pollTimeout = this.setTimeout(() => this.runPoll().catch((error) => this.log.error('Poll failed: ' + error)), delayMs);
  }

  /**
   * Read one endpoint of one vehicle delayMs after the last call, and at most every three minutes.
   * Presses before the read merge into it, so a script costs one request instead of a full poll.
   *
   * @param {string} vin
   * @param {string} path endpoint path
   * @param {number} delayMs
   */
  scheduleRefresh(vin, path, delayMs) {
    if (this.unloading) {
      return;
    }
    const key = vin + ' ' + path;
    this.refreshTimeouts[key] && this.clearTimeout(this.refreshTimeouts[key]);
    // one clock read: a second one a millisecond later turns a delay of 0 into -1, which setTimeout rejects
    const now = Date.now();
    const due = Math.max(now + delayMs, (this.lastRefresh[key] ?? -Infinity) + REFRESH_GAP_MS);
    this.refreshTimeouts[key] = this.setTimeout(async () => {
      delete this.refreshTimeouts[key];
      // the running poll may have read the endpoint before the car uploaded, so read again after it
      if (this.polling) {
        this.scheduleRefresh(vin, path, REFRESH_RETRY_MS);
        return;
      }
      this.lastRefresh[key] = Date.now();
      const refresh = this.updateDevices(false, { vin, path }).catch((error) => this.log.error('Reading ' + path + ' failed: ' + error));
      this.refreshes.add(refresh);
      try {
        await refresh;
      } finally {
        this.refreshes.delete(refresh);
      }
    }, due - now);
  }

  /** Run one poll cycle unless one is already running; a running single-endpoint read is awaited first. */
  async pollNow() {
    if (this.polling) {
      this.log.debug('Poll skipped, the previous poll is still running');
      return;
    }
    this.polling = true;
    try {
      await Promise.all(this.refreshes);
      await this.updateDevices();
    } finally {
      this.polling = false;
    }
  }

  /**
   * @param {boolean} [isRetry] true for the single repeat after a token refresh
   * @param {{ vin: string, path: string }} [only] ask just this endpoint of this vehicle
   */
  async updateDevices(isRetry = false, only) {
    if (!this.account?.accountId) {
      this.log.error('No accountId found');
      return;
    }
    const now = Date.now();
    if (now < this.quotaPausedUntil) {
      this.log.debug('Poll skipped during the request quota pause');
      return;
    }
    const hourlyDue = now - this.lastHourlyPoll >= HOUR_MS;
    const curDate = new Date().toISOString().split('T')[0];
    // Charge history: limit start date to ~1 year back (My Renault app paginates yearly).
    // Keeping the range bounded prevents the API from returning years of data on every poll.
    const historyStart = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    /** @type {Endpoint[]} */
    const statusArray = [
      {
        path: 'battery-status',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kca/car-adapter/v2/cars/$vin/battery-status?country=' +
          this.country,
        desc: 'Battery status of the car',
      },
      {
        path: 'battery-inhibition-status',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kca/car-adapter/v1/cars/$vin/battery-inhibition-status?country=' +
          this.country,
        desc: 'Battery inhibition status of the car',
      },
      // Both cockpit versions write to <vin>.cockpit. v2 comes first; v1 is asked only when v2 is
      // not supported or answers with server errors (isPolled).
      {
        path: 'cockpitv2',
        channel: 'cockpit',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kca/car-adapter/v2/cars/$vin/cockpit?country=' +
          this.country,
        desc: 'Status of the car',
      },
      {
        path: 'cockpit',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kca/car-adapter/v1/cars/$vin/cockpit?country=' +
          this.country,
        desc: 'Status of the car',
      },
      {
        path: 'charge-mode',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kca/car-adapter/v1/cars/$vin/charge-mode?country=' +
          this.country,
        desc: 'Charge mode of the car',
      },
      {
        path: 'hvac-status',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kca/car-adapter/v1/cars/$vin/hvac-status?country=' +
          this.country,
        desc: 'HVAC status of the car',
      },
      {
        path: 'hvac-settings',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kca/car-adapter/v1/cars/$vin/hvac-settings?country=' +
          this.country,
        desc: 'HVAC settings of the car',
      },
      {
        path: 'charging-settings',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kca/car-adapter/v1/cars/$vin/charging-settings?country=' +
          this.country,
        desc: 'Charging settings of the car',
      },

      {
        path: 'lock-status',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kca/car-adapter/v1/cars/$vin/lock-status?country=' +
          this.country,
        desc: 'Lock status of the car',
      },
      {
        path: 'res-state',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kca/car-adapter/v1/cars/$vin/res-state?country=' +
          this.country,
        desc: 'Res status of the car',
      },
      {
        path: 'location',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kca/car-adapter/v1/cars/$vin/location?country=' +
          this.country,
        desc: 'Location of the car',
      },
      {
        path: 'pressure',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kca/car-adapter/v1/cars/$vin/pressure?country=' +
          this.country,
        desc: 'Tyre pressure',
        hourly: true,
      },
      {
        path: 'soc-levels',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kcm/v1/vehicles/$vin/ev/soc-levels?country=' +
          this.country,
        desc: 'Charge limits',
        hourly: true,
      },
      {
        path: 'alerts',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/vehicles/$vin/alerts?country=' +
          this.country,
        desc: 'Alerts',
        hourly: true,
        replace: true,
      },
    ];

    if (!this.config.disableChargeFetching) {
      statusArray.push({
        path: 'charge-history',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kca/car-adapter/v1/cars/$vin/charge-history?type=day&start=' +
          historyStart +
          '&end=' +
          curDate +
          '&country=' +
          this.country,
        desc: 'Charging history of the car',
        isHistory: true,
        hourly: true,
      });
      statusArray.push({
        path: 'charges',
        url:
          'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
          this.account.accountId +
          '/kamereon/kca/car-adapter/v1/cars/$vin/charges?start=' +
          historyStart +
          '&end=' +
          curDate +
          '&country=' +
          this.country,
        desc: 'Charges of the car',
        isHistory: true,
        hourly: true,
      });
    }

    const headers = {
      apikey: this.apiKeyUpdate,
      'content-type': 'application/json',
      accept: '*/*',
      'user-agent': this.userAgent,
      'accept-language': this.locale.toLowerCase(),
      'x-gigya-id_token': this.session.id_token,
    };
    for (const vin of only ? [only.vin] : this.deviceArray) {
      for (const element of statusArray) {
        if (only && element.path !== only.path) {
          continue;
        }
        if (!this.isPolled(vin, element, now, hourlyDue)) {
          continue;
        }
        const outcome = await this.pollEndpoint(vin, element, headers);
        if (outcome === 'quota') {
          this.pauseForQuota();
          return;
        }
        if (outcome === 'unauthorized') {
          if (isRetry) {
            this.log.warn('The Renault cloud still answers 401 after a token refresh. Next attempt at the next poll');
            return;
          }
          this.log.info('Token expired during the poll, refreshing it');
          if (await this.refreshToken()) {
            await this.updateDevices(true, only);
          }
          return;
        }
      }
    }
    if (only) {
      return;
    }
    this.quotaStrikes = 0;
    if (hourlyDue) {
      this.lastHourlyPoll = now;
    }
    await this.chooseCockpit();
    if (!this.budgetChecked) {
      this.budgetChecked = true;
      let pollRequests = 0;
      let hourlyRequests = 0;
      for (const vin of this.deviceArray) {
        for (const element of statusArray) {
          if (element.hourly) {
            hourlyRequests += this.isPolled(vin, element, now, true) ? 1 : 0;
          } else {
            pollRequests += this.isPolled(vin, element, now, false) ? 1 : 0;
          }
        }
      }
      this.checkRequestBudget(pollRequests, hourlyRequests);
    }
  }

  /** Read the cockpit version kept per vehicle; anything malformed counts as no choice. */
  async loadCockpitChoice() {
    this.cockpitChoice = {};
    const state = await this.getStateAsync('info.cockpitVersion');
    let stored;
    try {
      stored = JSON.parse(String(state?.val ?? '{}'));
    } catch {
      return;
    }
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      return;
    }
    for (const [vin, version] of Object.entries(stored)) {
      if (version === 'cockpit' || version === 'cockpitv2') {
        this.cockpitChoice[vin] = version;
      }
    }
  }

  /**
   * Once per vehicle, keep the cockpit version that answers. v2 wins; v1 is kept only after v2 was
   * rejected as unsupported, so a 401, 429 or 5xx decides nothing.
   */
  async chooseCockpit() {
    let changed = false;
    for (const vin of this.deviceArray) {
      const chosen = this.cockpitChoice[vin];
      if (chosen && this.ignoreState[vin]?.[chosen] !== undefined) {
        // The kept cockpit no longer delivers data; choose again.
        delete this.cockpitChoice[vin];
        changed = true;
        this.log.info('Vehicle ' + vin + ' gets no data from ' + chosen + ', trying the other cockpit version again');
      } else if (chosen) {
        continue;
      }
      const answered = this.answered[vin] ?? new Set();
      /** @type {'cockpit' | 'cockpitv2' | undefined} */
      let keep;
      if (answered.has('cockpitv2')) {
        keep = 'cockpitv2';
      } else if (answered.has('cockpit') && this.ignoreState[vin]?.cockpitv2 !== undefined) {
        keep = 'cockpit';
      } else {
        continue;
      }
      this.cockpitChoice[vin] = keep;
      changed = true;
      this.log.info('Vehicle ' + vin + ' uses cockpit ' + (keep === 'cockpitv2' ? 'v2' : 'v1'));
    }
    if (changed) {
      await this.setState('info.cockpitVersion', JSON.stringify(this.cockpitChoice), true);
    }
  }

  /**
   * Whether a cycle at `now` requests this endpoint for this vehicle.
   *
   * @param {string} vin
   * @param {Endpoint} element
   * @param {number} now
   * @param {boolean} hourlyDue
   */
  isPolled(vin, element, now, hourlyDue) {
    if (element.hourly && !hourlyDue) {
      return false;
    }
    if (this.endpointMode(vin, element.path === 'cockpitv2' ? 'cockpit' : element.path) === null) {
      return false;
    }
    const since = this.ignoreState[vin]?.[element.path];
    if (since !== undefined && now - since < DAY_MS) {
      return false;
    }
    if (this.serverErrors[vin]?.[element.path]?.hourly && !hourlyDue) {
      return false;
    }
    const cockpit = this.cockpitChoice[vin];
    if (element.path === 'cockpitv2') {
      return cockpit !== 'cockpit';
    }
    if (element.path === 'cockpit') {
      // v1 also fills in while v2 answers with server errors, so the mileage does not stop
      return cockpit === 'cockpit' || this.ignoreState[vin]?.cockpitv2 !== undefined || this.serverErrors[vin]?.cockpitv2 !== undefined;
    }
    return true;
  }

  /**
   * Warn when the planned requests exceed Renault's quota of about 60 per hour.
   *
   * @param {number} pollRequests requests per poll
   * @param {number} hourlyRequests requests per hour that do not depend on the interval
   */
  checkRequestBudget(pollRequests, hourlyRequests) {
    const perHour = (pollRequests * 60) / this.config.interval + hourlyRequests;
    if (perHour <= QUOTA_PER_HOUR) {
      return;
    }
    const room = QUOTA_PER_HOUR - hourlyRequests;
    const advice =
      room > 0
        ? ' Set the update interval to at least ' + Math.ceil((pollRequests * 60) / room) + ' minutes.'
        : ' Disable charge fetching or use fewer vehicles.';
    this.log.warn(
      'The adapter sends about ' +
        Math.ceil(perHour) +
        ' requests per hour, Renault allows about ' +
        QUOTA_PER_HOUR +
        ' requests per hour.' +
        advice,
    );
  }

  /**
   * Fetch one endpoint for one vehicle and write the answer.
   *
   * @param {string} vin
   * @param {Endpoint} element
   * @param {Record<string, string>} headers
   * @returns {Promise<'ok' | 'quota' | 'unauthorized' | 'failed'>}
   */
  async pollEndpoint(vin, element, headers) {
    let res;
    try {
      res = await this.requestClient({
        method: 'get',
        url: element.url.replace('$vin', vin),
        headers: { ...headers, 'X-Amzn-Trace-Id': this.buildTraceId() },
      });
    } catch (error) {
      return this.handlePollError(vin, element, error);
    }
    if (this.serverErrors[vin]?.[element.path]) {
      delete this.serverErrors[vin][element.path];
      this.log.info(element.path + ' of ' + vin + ' answers again');
    }
    if (isPlaceholder(res.data)) {
      // The gateway answers 200 with only a message for endpoints the car does not have
      // (cockpit v2 on the Zoe phase 2: "you should not be there but well done for the effort").
      this.log.debug(element.path + ' for ' + vin + ' answered without data: ' + JSON.stringify(res.data));
      this.rejectEndpoint(vin, element);
      return 'failed';
    }
    (this.answered[vin] ??= new Set()).add(element.path);
    if (this.ignoreState[vin]?.[element.path] !== undefined) {
      delete this.ignoreState[vin][element.path];
      this.log.info(element.path + ' answers again for ' + vin + ', polling it again');
    }
    // the position is personal data and stays out of the log
    this.log.debug(element.path + ' of ' + vin + ': ' + (element.path === 'location' ? 'position not logged' : JSON.stringify(res.data)));
    if (!res.data) {
      return 'ok';
    }
    let data = res.data;
    if (res.data.data && res.data.data.attributes) {
      data = res.data.data.attributes;
    }
    /** @type {boolean | undefined} */
    let forceIndex = undefined;
    // Charge history endpoints return arrays keyed by date. Without forceIndex json2iob creates a
    // channel per date and never removes it. Cap to the configured limit and use numeric indices,
    // so old entries are overwritten. migrateChargeHistoryV1() removed the date-named channels.
    if (element.isHistory) {
      forceIndex = true;
      const arrayKey = element.path === 'charge-history' ? 'chargeSummaries' : 'charges';
      // validated in onReady; 0 keeps every entry of the one-year range
      const cap = this.config.chargeHistoryLimit;
      if (cap > 0 && data && Array.isArray(data[arrayKey]) && data[arrayKey].length > cap) {
        data = { ...data, [arrayKey]: data[arrayKey].slice(-cap) };
      }
    }
    // Known limit: renault-api has no model of the alerts answer. Numeric indices, and entries the
    // answer no longer has are removed, so a cleared alert disappears; units and roles once a real
    // answer is known.
    if (element.replace) {
      forceIndex = true;
    }
    const prefix = vin + '.' + (element.channel ?? element.path);
    const parsedAt = Date.now();
    await this.json2iob.parse(prefix, data, {
      forceIndex,
      channelName: element.desc,
      units: DATA_UNITS,
      roles: DATA_ROLES,
      // json2iob adds an unknown value to the states it gets, so each parse gets its own copy
      states: structuredClone(DATA_STATES),
      write: false,
    });
    if (element.replace) {
      await this.removeStaleObjects(prefix, parsedAt);
    }
    await this.syncRemoteStates(vin, element.path, data);
    return 'ok';
  }

  /**
   * Delete the objects below prefix that the last parse did not write. Unlike json2iob's
   * deleteBeforeUpdate this keeps the objects that stay, and with them their history settings.
   *
   * @param {string} prefix id relative to the namespace
   * @param {number} since start of the parse
   */
  async removeStaleObjects(prefix, since) {
    const pattern = this.namespace + '.' + prefix + '.*';
    const objects = (await this.getForeignObjectsAsync(pattern)) ?? {};
    const states = (await this.getForeignStatesAsync(pattern)) ?? {};
    const fresh = Object.keys(objects).filter((id) => objects[id]?.type === 'state' && (states[id]?.ts ?? 0) >= since);
    for (const id of Object.keys(objects)) {
      if (fresh.some((kept) => kept === id || kept.startsWith(id + '.'))) {
        continue;
      }
      await this.delForeignObjectAsync(id);
      // Known limit: json2iob creates an object only once per run and keeps that in a private map;
      // forget the entry, so a returning alert gets its object again (json2iob's deleteBeforeUpdate does the same).
      delete (/** @type {any} */ (this.json2iob).alreadyCreatedObjects?.[id.slice(this.namespace.length + 1)]);
    }
  }

  /**
   * Show the charge mode and the charge limits the car reports in the remote states that set them.
   *
   * @param {string} vin
   * @param {string} path endpoint path
   * @param {any} data answer attributes
   */
  async syncRemoteStates(vin, path, data) {
    if (path === 'charge-mode' && typeof data?.chargeMode === 'string' && Object.hasOwn(CHARGE_MODES, data.chargeMode)) {
      await this.setRemoteState(vin, 'chargeMode', data.chargeMode);
    }
    if (path === 'soc-levels') {
      for (const [id, limit] of Object.entries(CHARGE_LIMITS)) {
        if (isValidChargeLimit(data?.[limit.key], limit)) {
          await this.setRemoteState(vin, id, data[limit.key]);
        }
      }
    }
  }

  /**
   * @param {string} vin
   * @param {string} id state id below remote
   * @param {string | number} value
   */
  async setRemoteState(vin, id, value) {
    if (await this.getObjectAsync(vin + '.remote.' + id)) {
      await this.setState(vin + '.remote.' + id, value, true);
    }
  }

  /**
   * @param {string} vin
   * @param {Endpoint} element
   * @param {any} error
   * @returns {'quota' | 'unauthorized' | 'failed'}
   */
  handlePollError(vin, element, error) {
    const status = error.response?.status;
    if (isQuotaError(error)) {
      return 'quota';
    }
    if (status === 401) {
      this.log.debug(element.path + ' for ' + vin + ' answered 401');
      return 'unauthorized';
    }
    if (status === 400 || status === 403 || status === 404) {
      this.log.debug(String(error));
      this.log.debug(JSON.stringify(error.response.data));
      this.rejectEndpoint(vin, element);
      return 'failed';
    }
    if (status >= 500) {
      const message = 'Renault server error ' + status + ' for ' + element.path + ' of ' + vin;
      const failing = (this.serverErrors[vin] ??= {});
      const series = failing[element.path];
      if (!series) {
        failing[element.path] = { since: Date.now(), hourly: false };
        this.log.warn(message + '. Repeats are logged at debug level until the endpoint answers again');
        return 'failed';
      }
      this.log.debug(message);
      if (!series.hourly && Date.now() - series.since >= DAY_MS) {
        series.hourly = true;
        this.log.info(element.path + ' of ' + vin + ' is asked hourly from now on, it has answered with server errors for 24 hours');
      }
      return 'failed';
    }
    this.log.error('Fetching ' + element.path + ' for ' + vin + ' failed: ' + error);
    error.response && this.log.error(JSON.stringify(error.response.data));
    return 'failed';
  }

  /**
   * The car does not offer this endpoint: skip it for 24 hours, unless it answered in this run.
   *
   * @param {string} vin
   * @param {Endpoint} element
   */
  rejectEndpoint(vin, element) {
    if (this.answered[vin]?.has(element.path)) {
      return;
    }
    const ignore = (this.ignoreState[vin] ??= {});
    if (ignore[element.path] === undefined) {
      this.log.info('Feature not found for ' + vin + '. Ignore ' + element.path + ' for 24 hours.');
    }
    ignore[element.path] = Date.now();
  }

  /** Stop polling for a while after Renault answered with its quota error; each pause in a row is longer. */
  pauseForQuota() {
    const minutes = QUOTA_PAUSE_MINUTES[Math.min(this.quotaStrikes, QUOTA_PAUSE_MINUTES.length - 1)];
    this.quotaStrikes++;
    this.quotaPausedUntil = Date.now() + minutes * 60 * 1000;
    this.log.warn(
      'Renault request quota used up (429 err.func.wired.overloaded). Polling pauses for ' +
        minutes +
        ' minutes. Raise the update interval if this repeats.',
    );
  }

  /**
   * Get a new id token with the login session.
   *
   * @returns {Promise<boolean>} true when a new id token was obtained
   */
  async refreshToken() {
    if (!this.session_data) {
      this.log.warn('No login session, logging in again');
      this.reconnect(0);
      return false;
    }
    try {
      const res = await this.requestJwt(this.session_data.cookieValue);
      // Gigya answers 200 with an errorCode body when the session is no longer valid.
      if (!res.data?.id_token) {
        throw new Error('no id token in the answer' + (res.data?.errorCode ? ' (error ' + res.data.errorCode + ')' : ''));
      }
      this.session = res.data;
      await this.setState('info.connection', true, true);
      return true;
    } catch (error) {
      await this.setState('info.connection', false, true);
      this.log.error('Token refresh failed: ' + error + '. Logging in again in 1 minute');
      error.response && this.log.error(JSON.stringify(error.response.data));
      this.reconnect(60 * 1000);
      return false;
    }
  }

  /**
   * Stop polling and token refresh, then log in again after delayMs. connectAndPoll() restarts both
   * and owns the backoff, and it stops for good after a rejected login.
   *
   * @param {number} delayMs
   */
  reconnect(delayMs) {
    if (this.unloading) {
      return;
    }
    this.pollTimeout && this.clearTimeout(this.pollTimeout);
    this.pollTimeout = null;
    this.refreshTokenInterval && this.clearInterval(this.refreshTokenInterval);
    this.refreshTokenInterval = null;
    this.vehicleListInterval && this.clearInterval(this.vehicleListInterval);
    this.vehicleListInterval = null;
    this.reLoginTimeout && this.clearTimeout(this.reLoginTimeout);
    this.reLoginTimeout = this.setTimeout(
      () => this.connectAndPoll().catch((error) => this.log.error('Connection attempt failed: ' + error)),
      delayMs,
    );
  }
}

module.exports = Polling;
