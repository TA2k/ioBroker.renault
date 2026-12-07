'use strict';

const Json2iob = require('json2iob');
const Session = require('./session');
const {
  DEFAULT_TEMPERATURE,
  REFRESH_BUTTONS,
  CHARGE_LIMITS,
  CHARGE_LIMIT_STEP,
  CHARGE_MODES,
  REMOTE_COMMANDS,
  isValidTemperature,
} = require('./constants');
/** @typedef {import('./constants').RefreshButton} RefreshButton */
/** @typedef {import('./constants').RemoteCommand} RemoteCommand */

/** A VIN is used in object ids and URLs, so only letters and digits pass. */
const VALID_VIN = /^[A-Za-z0-9]+$/;

/**
 * Endpoints per model code from renault-api (tools/updateVehicleEndpoints.js). A table key maps to
 * the request variant the model needs, or to null when the model does not support it.
 *
 * @type {Record<string, { name: string, endpoints: Record<string, string | null> }>}
 */
const VEHICLE_ENDPOINTS = require('./vehicleEndpoints.json').models;

/**
 * @param {string} command key of REMOTE_COMMANDS
 * @param {boolean} on
 */
function commandStateId(command, on) {
  return command + (on ? 'Start' : 'Stop');
}

/** Remote state ids of 0.0.25 and the states that replace them, removed once per vehicle. */
const LEGACY_REMOTE_IDS = {
  'actions/hvac-start': 'climateStart and climateStop',
  'actions/charging-start': 'chargingStart and chargingStop',
  'charge/pause-resume': 'chargingStart and chargingStop',
  'charge/start': 'chargingStart',
  'hvac-temperature': 'climateTemperature',
  refresh: 'refreshAll',
};

/**
 * Model name of a vehicle link. modelSCR and model.label often repeat each other ("ZOE", "ZOE"),
 * so a part that the other already contains is dropped.
 *
 * @param {any} device entry of vehicleLinks
 */
function vehicleName(device) {
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  const short = text(device.vehicleDetails?.modelSCR);
  const label = text(device.vehicleDetails?.model?.label);
  const contains = (a, b) => a.toLowerCase().includes(b.toLowerCase());
  const name = !label || contains(short, label) ? short : !short || contains(label, short) ? label : short + ' ' + label;
  return name || text(device.brand) || device.vin;
}

// The vehicles of the account, their objects, and what each model supports.
class Vehicles extends Session {
  /** @param {Partial<import('@iobroker/adapter-core').AdapterOptions>} [options] */
  constructor(options) {
    super(options);
    this.deviceArray = [];
    this.json2iob = new Json2iob(this);
    /** @type {Record<string, Record<string, number>>} vin -> endpoint path -> time it was rejected */
    this.ignoreState = {};
    /** @type {Record<string, Set<string>>} vin -> endpoint paths that answered 2xx in this run */
    this.answered = {};
    /** @type {Record<string, string | undefined>} vin -> model code, e.g. X102VE */
    this.modelCodes = {};
  }

  /**
   * Load the vehicles of the account and create their objects.
   *
   * @returns {Promise<boolean>} true when the vehicle list was loaded
   */
  async getDeviceList() {
    return await this.requestClient({
      method: 'get',
      url:
        'https://api-wired-prod-1-euw1.wrd-aws.com/commerce/v1/accounts/' +
        this.account.accountId +
        '/vehicles?country=' +
        this.country +
        '&oms=false',
      headers: {
        apikey: this.apiKeyUpdate,
        'content-type': 'application/json',
        accept: '*/*',
        'user-agent': this.userAgent,
        'accept-language': this.locale.toLowerCase(),
        'x-gigya-id_token': this.session.id_token,
        'X-Amzn-Trace-Id': this.buildTraceId(),
      },
    })
      .then(async (res) => {
        // the list itself is not logged, it holds VINs and registration numbers
        this.log.debug('Vehicle list: ' + res.data.vehicleLinks.length + ' vehicles');

        const vins = [];
        for (const device of res.data.vehicleLinks) {
          if (typeof device?.vin !== 'string' || !VALID_VIN.test(device.vin)) {
            this.log.warn('Skipped a vehicle whose VIN has characters other than letters and digits');
            continue;
          }
          vins.push(device.vin);
          if (this.deviceArray.length && !this.deviceArray.includes(device.vin)) {
            this.log.info('New vehicle ' + device.vin + ' found, polling it from now on');
          }
          const name = vehicleName(device);

          this.ignoreState[device.vin] ??= {};
          this.answered[device.vin] ??= new Set();
          const modelCode = device.vehicleDetails?.model?.code;
          this.modelCodes[device.vin] = modelCode;
          if (!this.deviceArray.includes(device.vin)) {
            const model = VEHICLE_ENDPOINTS[modelCode ?? ''];
            if (model) {
              this.log.debug('Vehicle ' + device.vin + ' is a ' + model.name + ' (' + modelCode + ')');
            } else {
              this.log.info(
                'Vehicle ' +
                  device.vin +
                  ' has the model code ' +
                  modelCode +
                  ', which renault-api does not document yet. All endpoints are tried',
              );
            }
          }
          await this.setObjectNotExistsAsync(device.vin, {
            type: 'device',
            common: {
              name: name,
            },
            native: {},
          });
          // Earlier versions glued both parts together ("ZOEZOE"); a name the user gave stays.
          const legacyName = (device.vehicleDetails?.modelSCR || device.brand) + (device.vehicleDetails?.model?.label || '');
          const stored = await this.getObjectAsync(device.vin);
          if (stored?.common.name === legacyName && legacyName !== name) {
            await this.extendObjectAsync(device.vin, { common: { name } });
          }
          await this.setObjectNotExistsAsync(device.vin + '.remote', {
            type: 'channel',
            common: {
              name: 'Remote Controls',
            },
            native: {},
          });

          const remoteObjects = [];
          /** @type {string[]} */
          const unsupported = [];
          for (const [key, command] of Object.entries(REMOTE_COMMANDS)) {
            for (const on of [true, false]) {
              const id = commandStateId(key, on);
              if (!this.commandRequest(device.vin, command, on)) {
                unsupported.push(id);
                continue;
              }
              remoteObjects.push({
                id,
                name: (on ? 'Start ' : 'Stop ') + command.name,
                type: 'boolean',
                role: on ? 'button.start' : 'button.stop',
                read: false,
              });
            }
          }
          const climate = !unsupported.includes('climateStart');
          if (climate) {
            remoteObjects.push({
              id: 'climateTemperature',
              name: 'Climate control target temperature',
              type: 'number',
              role: 'level.temperature',
              unit: '°C',
              def: DEFAULT_TEMPERATURE,
            });
          } else {
            unsupported.push('climateTemperature');
          }
          for (const [id, limit] of Object.entries(CHARGE_LIMITS)) {
            if (this.endpointMode(device.vin, 'soc-levels') === null) {
              unsupported.push(id);
              continue;
            }
            remoteObjects.push({
              id,
              name:
                (id === 'chargeLimitMin' ? 'Minimum' : 'Target') + ' charge level in % (' + limit.min + ' to ' + limit.max + ', step 5)',
              type: 'number',
              role: 'level',
              unit: '%',
              min: limit.min,
              max: limit.max,
              step: CHARGE_LIMIT_STEP,
            });
          }
          if (this.endpointMode(device.vin, 'actions/charge-set-mode') === null) {
            unsupported.push('chargeMode');
          } else {
            remoteObjects.push({ id: 'chargeMode', name: 'Charge mode', type: 'string', role: 'text', states: CHARGE_MODES });
          }
          for (const [id, button] of Object.entries(REFRESH_BUTTONS)) {
            if (this.refreshSupported(device.vin, button)) {
              remoteObjects.push({ id, name: button.name, type: 'boolean', role: 'button', read: false });
            } else {
              unsupported.push(id);
            }
          }
          remoteObjects.push(
            { id: 'refreshAll', name: 'Refresh all vehicle data', type: 'boolean', role: 'button', read: false },
            {
              id: 'lastCommandError',
              name: 'Error of the last command, empty after a success',
              type: 'string',
              role: 'text',
              write: false,
            },
          );
          // read before the old state is removed, so the chosen temperature survives the rename
          const legacyTemperature = (await this.getStateAsync(device.vin + '.remote.hvac-temperature'))?.val;
          const removed = [
            ...Object.entries(LEGACY_REMOTE_IDS).map(([legacy, replacement]) => ({ id: legacy, note: 'use ' + replacement })),
            ...unsupported.map((id) => ({ id, note: 'the model does not support it' })),
          ];
          if (await this.getObjectAsync(device.vin + '.cockpitv2')) {
            await this.delObjectAsync(device.vin + '.cockpitv2', { recursive: true });
            this.log.info('Removed ' + device.vin + '.cockpitv2, the data of both cockpit versions is now in ' + device.vin + '.cockpit');
          }
          for (const { id, note } of removed) {
            const objectId = device.vin + '.remote.' + id;
            if (await this.getObjectAsync(objectId)) {
              await this.delObjectAsync(objectId);
              this.log.info('Removed ' + objectId + ', ' + note);
            }
          }
          for (const remote of remoteObjects) {
            const objectId = device.vin + '.remote.' + remote.id;
            /** @type {Record<string, unknown>} */
            const common = {
              name: remote.name,
              type: remote.type,
              role: remote.role,
              read: remote.read ?? true,
              write: remote.write ?? true,
              ...(remote.unit ? { unit: remote.unit } : {}),
              ...(remote.def !== undefined ? { def: remote.def } : {}),
              ...(remote.min !== undefined ? { min: remote.min, max: remote.max, step: remote.step } : {}),
              ...(remote.states ? { states: remote.states } : {}),
            };
            // a name the user gave stays; 0.0.25 had none of these ids, so nothing needs updating
            await this.setObjectNotExistsAsync(objectId, {
              type: 'state',
              common: /** @type {ioBroker.StateCommon} */ (/** @type {unknown} */ (common)),
              native: {},
            });
          }
          if (climate) {
            const temperatureId = device.vin + '.remote.climateTemperature';
            if ((await this.getStateAsync(temperatureId))?.val == null) {
              await this.setState(temperatureId, isValidTemperature(legacyTemperature) ? legacyTemperature : DEFAULT_TEMPERATURE, true);
            }
          }
          delete device.mileage;
          await this.json2iob.parse(device.vin + '.general', device, { channelName: 'Vehicle details', write: false });
        }
        this.deviceArray = vins;
        return true;
      })
      .catch((error) => {
        this.log.error('Error while getting vehicle list: ' + error);
        error.response && this.log.error(JSON.stringify(error.response.data));
        return false;
      });
  }

  /**
   * One-shot migration: with v0.0.24 the charge-history and charges endpoints switched from
   * date-named channels (e.g. `20220802`, `2022-04-22T11:46:38Z`) to numeric forceIndex slots.
   * Without cleanup the old objects would linger forever next to the new ones. The marker state
   * `info.migrationV1` ensures this only runs once per instance.
   */
  async migrateChargeHistoryV1() {
    try {
      const marker = await this.getStateAsync('info.migrationV1');
      if (marker && marker.val === true) {
        return;
      }
      this.log.info('Running charge history migration V1: cleaning up legacy date-named channels');
      for (const vin of this.deviceArray) {
        for (const path of ['charge-history', 'charges']) {
          await this.delObjectAsync(vin + '.' + path, { recursive: true }).catch(() => {});
        }
      }
      await this.setState('info.migrationV1', { val: true, ack: true });
      this.log.info('Charge history migration V1 done');
    } catch (e) {
      this.log.warn('Charge history migration V1 failed: ' + e);
    }
  }

  /**
   * Request variant renault-api lists for this vehicle: 'default' for models or table keys it does
   * not list, null when the model does not support the endpoint.
   *
   * @param {string} vin
   * @param {string} key table key, e.g. 'actions/charge-start' or 'lock-status'
   * @returns {string | null}
   */
  endpointMode(vin, key) {
    const endpoints = VEHICLE_ENDPOINTS[this.modelCodes[vin] ?? '']?.endpoints;
    return endpoints && Object.hasOwn(endpoints, key) ? endpoints[key] : 'default';
  }

  /**
   * The request that starts or stops a command on this vehicle, null when the model does not
   * support it. A model that cannot start a command cannot stop it either.
   *
   * @param {string} vin
   * @param {RemoteCommand} command
   * @param {boolean} on
   */
  commandRequest(vin, command, on) {
    const startMode = this.endpointMode(vin, command.start);
    const mode = on || startMode === null ? startMode : this.endpointMode(vin, command.stop);
    return mode === null ? null : command.request(mode, on);
  }

  /**
   * Whether the model offers the endpoint of the button and, for an ask… button, the request that
   * asks the car.
   *
   * @param {string} vin
   * @param {RefreshButton} button
   */
  refreshSupported(vin, button) {
    return this.endpointMode(vin, button.path) !== null && (!button.action || this.endpointMode(vin, button.action) !== null);
  }
}

module.exports = Vehicles;
