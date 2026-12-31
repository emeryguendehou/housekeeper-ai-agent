-- E07 confidentialité (stories 7.3 accord et 7.5 effacement et purge complets) : tables neuves seulement, aucune table
-- existante modifiée. Appliqué après schema/e01.sql, e04.sql et agent.sql par l'agent au démarrage et par
-- engine/fonctions_admin.py migrate, sans effet s'il a déjà été appliqué. Une image de l'agent plus ancienne ne lit
-- pas ce fichier. Aucune table d'ici ne porte le texte d'un message.

-- Demandes d'accord envoyées (accord.js). La position de chaque personne reste fo_membres.etat : ces tables ne la
-- remplacent pas. cle : unique, une par envoi (un même lancement rejoué n'envoie qu'une demande).
-- message_id : identifiant du message à boutons, pour reconnaître la réponse. par : membre à l'origine (vide : agent).
CREATE TABLE IF NOT EXISTS cf_accord_demandes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL UNIQUE,
  member_id INTEGER NOT NULL,
  message_id TEXT,
  envoyee_le TEXT NOT NULL,
  par INTEGER
);

CREATE INDEX IF NOT EXISTS cf_accord_demandes_message ON cf_accord_demandes (message_id);

-- Preuve de chaque choix et changement d'avis. cle : unique (un double appui n'écrit qu'une ligne).
CREATE TABLE IF NOT EXISTS cf_accord_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL UNIQUE,
  member_id INTEGER NOT NULL,
  avant TEXT,
  apres TEXT NOT NULL CHECK (apres IN ('accepté', 'refusé', 'mis de côté')),
  canal TEXT NOT NULL CHECK (canal IN ('bouton', 'admin')),
  le TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS cf_accord_journal_pas_de_suppression BEFORE DELETE ON cf_accord_journal
BEGIN
  SELECT RAISE(ABORT, 'cf_accord_journal ne se supprime pas');
END;

CREATE TRIGGER IF NOT EXISTS cf_accord_journal_pas_de_modification BEFORE UPDATE ON cf_accord_journal
BEGIN
  SELECT RAISE(ABORT, 'cf_accord_journal ne se modifie pas');
END;

-- Effacements et purges complets : qui, quand, combien. comptes_json ne porte que des noms de tables et des nombres.
-- member_id vide : purge de tout le foyer. demande_par vide : lancé depuis le PC. cle : unique, une par confirmation.
CREATE TABLE IF NOT EXISTS cf_effacements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL UNIQUE,
  member_id INTEGER,
  demande_par INTEGER,
  origine TEXT NOT NULL CHECK (origine IN ('membre', 'admin', 'depart', 'purge')),
  raison TEXT,
  le TEXT NOT NULL,
  comptes_json TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS cf_effacements_pas_de_suppression BEFORE DELETE ON cf_effacements
BEGIN
  SELECT RAISE(ABORT, 'cf_effacements ne se supprime pas');
END;
