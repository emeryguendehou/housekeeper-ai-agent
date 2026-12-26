// Entrées WhatsApp durables (E01, AD-11) : table wa_entree (schema/e01.sql).
//
// Chaque message reçu y est inscrit avant son traitement, une seule fois
// (message_id unique). États : reçu, en cours, traité, écarté. Aucun contenu
// n'est gardé : la reprise après une coupure vient du processus ; après un
// redémarrage, les lignes restées reçu ou en cours passent à écarté.
//
// La table agent_processed (avant E01) est encore lue, pour ne pas retraiter
// un message déjà traité ; elle n'est plus écrite.

export function createWaEntree({ db, clock = () => new Date() }) {
  const row = (cle) =>
    db.prepare('SELECT etat, essais FROM wa_entree WHERE message_id = ?').get(cle);

  function recevoir(cle, chat) {
    return db.prepare(`
      INSERT OR IGNORE INTO wa_entree (message_id, chat, recu_le, etat)
      VALUES (?, ?, ?, 'reçu')
    `).run(cle, chat, clock().toISOString()).changes === 1;
  }

  return Object.freeze({
    recevoir,

    connu(cle) {
      return Boolean(
        row(cle) ||
        db.prepare('SELECT 1 FROM agent_processed WHERE message_key = ?').get(cle)
      );
    },

    // Réserve le traitement : une seule fois tant que le message n'est pas
    // remis à « reçu ».
    prendre(cle, chat) {
      recevoir(cle, chat);

      return db.prepare(`
        UPDATE wa_entree SET etat = 'en cours', essais = essais + 1
        WHERE message_id = ? AND etat = 'reçu'
      `).run(cle).changes === 1;
    },

    terminer(cle, etat = 'traité') {
      db.prepare('UPDATE wa_entree SET etat = ? WHERE message_id = ?').run(etat, cle);
    },

    // Traitement différé. compter false : la tentative n'a rien fait (coupure
    // constatée avant de commencer).
    remettre(cle, { compter = true } = {}) {
      db.prepare(`
        UPDATE wa_entree
        SET etat = 'reçu', essais = MAX(essais - ?, 0)
        WHERE message_id = ? AND etat = 'en cours'
      `).run(compter ? 0 : 1, cle);
    },

    // Échec sur une panne réseau, suivi d'une coupure : le message redevient
    // à traiter.
    reouvrir(cle) {
      db.prepare(`
        UPDATE wa_entree SET etat = 'reçu' WHERE message_id = ? AND etat = 'écarté'
      `).run(cle);
    },

    essais(cle) {
      return row(cle)?.essais ?? 0;
    },

    demarrage() {
      return db.prepare(`
        UPDATE wa_entree SET etat = 'écarté' WHERE etat IN ('reçu', 'en cours')
      `).run().changes;
    }
  });
}
