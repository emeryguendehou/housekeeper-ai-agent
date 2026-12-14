
/**
 * Envoi strictement contrôlé de messages de TEST.
 *
 * - Une seule session Baileys existante.
 * - Deux clés de notifications explicitement autorisées.
 * - Jamais de rappels de production.
 * - Aucune réponse automatique aux messages entrants.
 * - En cas d'échec incertain : aucun renvoi automatique.
 */

const DB_FILE = '/app/data/housekeeper.sqlite';

const ALLOWED_KEYS = new Set([
  'test:private:001',
  'test:group:001'
]);

function enabled(name) {
  return process.env[name] === 'true';
}

function getOptions() {
  const keys = (
    process.env.WHATSAPP_TEST_KEYS || ''
  ).split(',')
    .map((key) => key.trim())
    .filter(Boolean);

  for (const key of keys) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(
        `Clé de test non autorisée : ${key}`
      );
    }
  }

  return {
    active: enabled('WHATSAPP_TEST_SEND_ENABLED'),
    privateEnabled: enabled('WHATSAPP_TEST_PRIVATE_ENABLED'),
    groupEnabled: enabled('WHATSAPP_TEST_GROUP_ENABLED'),
    privateJid: (
      process.env.WHATSAPP_TEST_SELF_JID || ''
    ).trim(),
    groupJid: (
      process.env.WHATSAPP_GROUP_ID || ''
    ).trim(),
    keys: [...new Set(keys)]
  };
}

function validateOptions(options) {
  if (!options.active) return;

  if (options.keys.length === 0) {
    throw new Error(
      'WHATSAPP_TEST_KEYS doit être renseigné.'
    );
  }

  if (!/^\d+@g\.us$/.test(options.groupJid)) {
    throw new Error(
      'Identifiant du groupe WhatsApp invalide.'
    );
  }

  if (options.keys.includes('test:private:001')) {
    if (!options.privateEnabled) {
      throw new Error(
        'Autorisation des tests privés manquante.'
      );
    }

    if (!/^\d{8,15}@s\.whatsapp\.net$/.test(
      options.privateJid
    )) {
      throw new Error(
        'WHATSAPP_TEST_SELF_JID invalide.'
      );
    }
  }

  if (
    options.keys.includes('test:group:001')
    && !options.groupEnabled
  ) {
    throw new Error(
      'Autorisation des tests de groupe manquante.'
    );
  }
}

function destinationFor(row, options) {
  if (
    row.notification_key === 'test:private:001'
    && row.destination === 'self'
    && options.privateEnabled
  ) {
    return options.privateJid;
  }

  if (
    row.notification_key === 'test:group:001'
    && row.destination === 'group'
    && options.groupEnabled
  ) {
    return options.groupJid;
  }

  throw new Error(
    'Destination non autorisée.'
  );
}

function validMessage(row) {
  return (
    typeof row.body === 'string'
    && row.body.startsWith('TEST HOUSEKEEPER :')
    && row.body.length <= 400
    && row.body.length > 18
  );
}

export function createTestOutboxSender({
  sendMessage,
  isConnected
}) {
  if (typeof sendMessage !== 'function') {
    throw new TypeError(
      'Transport WhatsApp indisponible.'
    );
  }

  const options = getOptions();
  validateOptions(options);

  let running = false;

  async function sendSelected() {
    if (!options.active) {
      return;
    }

    if (running) {
      return;
    }

    if (!isConnected()) {
      return;
    }

    running = true;
    let db;

    try {
      // Chargement uniquement lorsque les tests
      // sortants sont explicitement activés.
      const { DatabaseSync } = await import('node:sqlite');

      db = new DatabaseSync(DB_FILE, {
        open: true,
        readOnly: false
      });

      db.exec('PRAGMA busy_timeout = 5000');

      const get = db.prepare(`
        SELECT
          notification_key,
          destination,
          body,
          status
        FROM nm_outbox
        WHERE notification_key = ?
      `);

      const claim = db.prepare(`
        UPDATE nm_outbox
        SET status = 'blocked'
        WHERE notification_key = ?
          AND status = 'queued'
      `);

      const markSent = db.prepare(`
        UPDATE nm_outbox
        SET status = 'sent',
            sent_at = ?
        WHERE notification_key = ?
          AND status = 'blocked'
      `);

      for (const key of options.keys) {
        if (!isConnected()) {
          break;
        }

        const row = get.get(key);

        if (!row) {
          console.warn(
            `⚠️ Notification absente : ${key}`
          );
          continue;
        }

        if (row.status !== 'queued') {
          console.log(
            `ℹ️ ${key} : statut ${row.status}, ignoré.`
          );
          continue;
        }

        if (!validMessage(row)) {
          console.error(
            `🚫 ${key} : message de test invalide.`
          );
          continue;
        }

        let jid;

        try {
          jid = destinationFor(row, options);
        } catch {
          console.error(
            `🚫 ${key} : destination refusée.`
          );
          continue;
        }

        // Réservation durable AVANT l'envoi :
        // si le processus s'arrête pendant l'envoi,
        // le message ne sera pas renvoyé au redémarrage.
        const updated = claim.run(key);

        if (updated.changes !== 1) {
          continue;
        }

        try {
          await sendMessage(jid, {
            text: row.body
          });

          markSent.run(
            new Date().toISOString(),
            key
          );

          console.log(
            `✅ Message de test accepté par Baileys : ${key}`
          );
        } catch (error) {
          // Le statut reste blocked.
          // Un envoi peut avoir réussi côté WhatsApp
          // même si une erreur est remontée ensuite.
          console.error(
            `⚠️ ${key} : envoi non confirmé (${error.name}).`
          );
        }
      }
    } catch (error) {
      console.error(
        `❌ Transport de test indisponible : ${error.name}`
      );
    } finally {
      if (db) {
        db.close();
      }

      running = false;
    }
  }

  return Object.freeze({
    sendSelected,
    active: options.active
  });
}
