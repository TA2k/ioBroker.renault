'use strict';

// Constants, tables and pure helpers that more than one layer of the adapter class uses.

/**
 * Gigya error codes that a repeated login cannot fix: invalid login or password, old password,
 * captcha required. Every other error body (server error, temporary lockout) is retried.
 */
const LOGIN_REJECTED_CODES = [403042, 401030, 401020];

// Gigya asks for a code sent by email (two-factor authentication). A retry cannot help; Test login
// requests the code and Confirm code in the settings finishes the login
const LOGIN_TWO_FACTOR_CODE = 403101;

const TWO_FACTOR_TEXT =
  'Renault asks for a code by email at login (two-factor authentication). Open the instance settings, press Test login and confirm the code from the email';

// Gigya key of the EU tenant (renault-api GIGYA_KEY_EU), the same for every country and for Renault, Dacia and Alpine
const GIGYA_API_KEY = '3_VgdkgtIRH3AdHvJm-cjV2ug2EFE0lxt0IJzMC4MFqZjFpn_GYFXVdNZ19L7wZX0N';
const GIGYA_URL = 'https://accounts.eu1.gigya.com';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const DEFAULT_TEMPERATURE = 21;

/**
 * @typedef {object} RefreshButton
 * @property {string} name state name
 * @property {string} path endpoint the button reads
 * @property {number} delayMs time from the press (or the accepted request) to the read
 * @property {string} [action] table key of the request that asks the car to upload the data first
 * @property {string} [type] body type of that request
 */

/**
 * Buttons that read one endpoint of one vehicle. The ask… buttons first ask the car to upload its
 * current data; the refresh… buttons only read what the cloud holds.
 *
 * @type {Record<string, RefreshButton>}
 */
const REFRESH_BUTTONS = {
  refreshBattery: { name: 'Read the battery status from the cloud', path: 'battery-status', delayMs: 0 },
  refreshClimate: { name: 'Read the climate control status from the cloud', path: 'hvac-status', delayMs: 0 },
  // No ask button for battery and climate: actions/refresh-battery-status and refresh-hvac-status
  // (kamereon-python) answer 404 err.func.wired.not-found on the Zoe phase 2, under v1 and v2.
  refreshLocation: { name: 'Read the location from the cloud', path: 'location', delayMs: 0 },
  askForLocationRefresh: {
    name: 'Ask the car for its location, read it 30 seconds later',
    path: 'location',
    delayMs: 30 * 1000,
    action: 'actions/refresh-location',
    type: 'RefreshLocation',
  },
};

/** Charge limit states and the soc-levels keys they set; ranges as in Home Assistant's Renault number entities. */
const CHARGE_LIMITS = {
  chargeLimitMin: { key: 'socMin', other: 'socTarget', min: 15, max: 45 },
  chargeLimitTarget: { key: 'socTarget', other: 'socMin', min: 55, max: 100 },
};
const CHARGE_LIMIT_STEP = 5;

/**
 * @param {unknown} value
 * @param {{ min: number, max: number }} limit
 * @returns {value is number}
 */
function isValidChargeLimit(value, limit) {
  return Number.isInteger(value) && Number(value) >= limit.min && Number(value) <= limit.max && Number(value) % CHARGE_LIMIT_STEP === 0;
}

/** Charge mode actions, as offered by Home Assistant's Renault select entity. */
const CHARGE_MODES = {
  always: 'always',
  always_charging: 'always charging',
  schedule_mode: 'schedule mode',
  scheduled: 'scheduled',
};

const KCA = 'kca/car-adapter/v1/cars/';
const KCM = 'kcm/v1/vehicles/';

/** @typedef {{ base: string, endpoint: string, body: { type: string, attributes: Record<string, unknown> } }} CommandRequest */
/**
 * @typedef {object} RemoteCommand
 * @property {string} name what the command controls, for the state names
 * @property {string} start table key of the start request
 * @property {string} stop table key of the stop request
 * @property {(mode: string, on: boolean) => CommandRequest | 'settings' | null} request null when the
 *   variant cannot send this value, 'settings' for the ev/settings start of schedule-based vehicles
 */

/**
 * Remote commands, each with a start and a stop button below <vin>.remote (commandStateId). A model
 * gets only the buttons it supports. Endpoints and bodies follow renault-api (renault_vehicle.py).
 *
 * @type {Record<string, RemoteCommand>}
 */
const REMOTE_COMMANDS = {
  climate: {
    name: 'climate control',
    start: 'actions/hvac-start',
    stop: 'actions/hvac-stop',
    request: (mode, on) => ({
      base: KCA,
      endpoint: 'actions/hvac-start',
      body: { type: 'HvacStart', attributes: { action: on ? 'start' : mode === 'kca-stop' ? 'stop' : 'cancel' } },
    }),
  },
  charging: {
    name: 'charging',
    start: 'actions/charge-start',
    stop: 'actions/charge-stop',
    request: (mode, on) => {
      if (mode === 'kcm-settings') {
        return on ? 'settings' : null;
      }
      if (mode === 'kcm') {
        return on ? { base: KCM, endpoint: 'charge/start', body: { type: 'ChargingStart', attributes: { action: 'start' } } } : null;
      }
      if (mode === 'kcm-pause-resume') {
        return {
          base: KCM,
          endpoint: 'charge/pause-resume',
          body: { type: 'ChargePauseResume', attributes: { action: on ? 'resume' : 'pause' } },
        };
      }
      return {
        base: KCA,
        endpoint: 'actions/charging-start',
        body: { type: 'ChargingStart', attributes: { action: on ? 'start' : 'stop' } },
      };
    },
  },
  // horn and lights have no stop request, so the models get only a start button
  horn: {
    name: 'the horn',
    start: 'actions/horn-start',
    stop: 'actions/horn-start',
    request: (mode, on) =>
      on
        ? { base: KCA, endpoint: 'actions/horn-lights', body: { type: 'HornLights', attributes: { action: 'start', target: 'horn' } } }
        : null,
  },
  lights: {
    name: 'flashing the lights',
    start: 'actions/lights-start',
    stop: 'actions/lights-start',
    request: (mode, on) =>
      on
        ? { base: KCA, endpoint: 'actions/horn-lights', body: { type: 'HornLights', attributes: { action: 'start', target: 'lights' } } }
        : null,
  },
};

/**
 * Renault's answer when the request quota of the account is used up, usually with status 429.
 *
 * @param {any} error
 */
function isQuotaError(error) {
  return error?.response?.status === 429 || JSON.stringify(error?.response?.data ?? '').includes('err.func.wired.overloaded');
}

/**
 * No source (renault-api, Home Assistant, ZoePHP) documents a range; like Home Assistant, only a
 * positive number is required and the cloud rejects the rest.
 *
 * @param {unknown} value
 * @returns {value is number}
 */
function isValidTemperature(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Cookie header with the Gigya device ids. With them Gigya recognises a device that confirmed a
 * login code and does not ask again for about 30 days.
 *
 * @param {{ gmid?: string, ucid?: string } | null | undefined} device
 * @returns {Record<string, string>}
 */
function deviceCookie(device) {
  const parts = [];
  for (const name of /** @type {const} */ (['gmid', 'ucid'])) {
    if (device?.[name]) {
      parts.push(name + '=' + device[name]);
    }
  }
  return parts.length ? { Cookie: parts.join('; ') } : {};
}

module.exports = {
  LOGIN_REJECTED_CODES,
  LOGIN_TWO_FACTOR_CODE,
  TWO_FACTOR_TEXT,
  GIGYA_API_KEY,
  GIGYA_URL,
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
  deviceCookie,
};
