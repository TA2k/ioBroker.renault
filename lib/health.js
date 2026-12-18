'use strict';

/**
 * Findings for the page "Health" of admin (8.4.0 and later), the answer to its message getHealth.
 * A finding is a condition: it is built from the current state of the instance alone, without a
 * request, and it is gone as soon as it is no longer true. A dropped connection is not reported
 * here: admin reports info.connection itself. These findings tell why.
 */

/** @typedef {{ en: string, de: string }} Text */
/**
 * @typedef {object} HealthFinding
 * @property {'credentialsMissing' | 'loginRejected' | 'loginCode' | 'quotaPaused'} check kind of finding
 * @property {'error' | 'warning'} severity admin raises a notification for every error
 * @property {'config' | 'running'} lens area of the score in admin
 * @property {Text} title heading of the findings of this kind
 * @property {Text} message what is wrong; the link is the instance settings
 */
/**
 * @typedef {object} HealthStatus
 * @property {boolean} credentialsMissing email or password is empty, the adapter does nothing
 * @property {boolean} loginRejected Gigya rejected the credentials; also set while a login code is pending
 * @property {boolean} twoFactorRequired Gigya asks for a code sent by email
 * @property {number} quotaPausedUntil time in ms until which polling pauses after a quota error
 */

const MINUTE_MS = 60 * 1000;

/**
 * @param {HealthStatus} status
 * @param {number} now current time in ms
 * @returns {HealthFinding[]}
 */
function healthFindings(status, now) {
  if (status.credentialsMissing) {
    return [
      {
        check: 'credentialsMissing',
        severity: 'error',
        lens: 'config',
        title: { en: 'Login data missing', de: 'Zugangsdaten fehlen' },
        message: {
          en: 'Email or password is missing in the instance settings. The adapter does nothing until both are entered.',
          de: 'In den Instanz-Einstellungen fehlt die E-Mail oder das Passwort. Der Adapter tut nichts, bis beides eingetragen ist.',
        },
      },
    ];
  }
  // The adapter sends its own notification for the code, so this is a warning: an error would
  // make admin send a second one.
  if (status.twoFactorRequired) {
    return [
      {
        check: 'loginCode',
        severity: 'warning',
        lens: 'config',
        title: { en: 'Login code required', de: 'Anmeldecode erforderlich' },
        message: {
          en: 'Renault asks for a code by email at login (two-factor authentication). Open the instance settings, press Test login and confirm the code from the email.',
          de: 'Renault verlangt bei der Anmeldung einen Code per E-Mail (Zwei-Faktor-Authentifizierung). Instanz-Einstellungen öffnen, Login testen drücken und den Code aus der E-Mail bestätigen.',
        },
      },
    ];
  }
  if (status.loginRejected) {
    return [
      {
        check: 'loginRejected',
        severity: 'error',
        lens: 'config',
        title: { en: 'Login rejected', de: 'Anmeldung abgelehnt' },
        message: {
          en: 'Renault rejected the login with this email and password. Correct them in the instance settings; the adapter does not try again until it restarts.',
          de: 'Renault hat die Anmeldung mit dieser E-Mail und diesem Passwort abgelehnt. Bitte in den Instanz-Einstellungen korrigieren; der Adapter versucht es erst nach einem Neustart wieder.',
        },
      },
    ];
  }
  const pausedMs = status.quotaPausedUntil - now;
  if (Number.isFinite(pausedMs) && pausedMs > 0) {
    const minutes = Math.ceil(pausedMs / MINUTE_MS);
    return [
      {
        check: 'quotaPaused',
        severity: 'warning',
        lens: 'running',
        title: { en: 'Request quota used up', de: 'Anfrage-Kontingent aufgebraucht' },
        message: {
          en: `Renault's request quota is used up. Polling pauses for about ${minutes} more minutes. If this repeats, raise the update interval in the instance settings.`,
          de: `Das Anfrage-Kontingent bei Renault ist aufgebraucht. Die Abfrage pausiert noch etwa ${minutes} Minuten. Wenn das wiederholt passiert, das Aktualisierungsintervall in den Instanz-Einstellungen erhöhen.`,
        },
      },
    ];
  }
  return [];
}

module.exports = { healthFindings };
