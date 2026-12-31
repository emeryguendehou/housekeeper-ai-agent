-- E11 planning appris (stories 11.1 à 11.3) et autre date quand personne ne peut (UJ-4, étape 5) : tables neuves
-- seulement, aucune table existante modifiée. Appliqué après schema/e01.sql par l'agent au démarrage et par
-- engine/fonctions_admin.py migrate, sans effet s'il a déjà été appliqué. Une image de l'agent plus ancienne ne lit
-- pas ce fichier.

-- Jours habituels d'indisponibilité d'un membre. Ce ne sont pas des absences (fo_absences n'est pas touchée).
-- jour_semaine : 1 pour lundi à 7 pour dimanche, 0 quand le membre a effacé ses données. depuis, jusqua : jours
-- AAAA-MM-JJ compris (jusqua vide : sans fin).
-- source : mot-clé (dit par le membre, proposé par l'agent). cle : unique (un message rejoué n'écrit rien de plus).
-- Une habitude retirée porte annulee_le ; la ligne reste.
CREATE TABLE IF NOT EXISTS fo_habitudes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL UNIQUE,
  member_id INTEGER NOT NULL,
  jour_semaine INTEGER NOT NULL CHECK (jour_semaine BETWEEN 0 AND 7),
  depuis TEXT NOT NULL,
  jusqua TEXT,
  source TEXT NOT NULL CHECK (source NOT GLOB '*[^a-z_]*' AND length(source) > 0),
  cree_le TEXT NOT NULL,
  annulee_le TEXT
);

CREATE INDEX IF NOT EXISTS fo_habitudes_membre ON fo_habitudes (member_id, jour_semaine) WHERE annulee_le IS NULL;

CREATE TRIGGER IF NOT EXISTS fo_habitudes_pas_de_suppression BEFORE DELETE ON fo_habitudes
BEGIN
  SELECT RAISE(ABORT, 'fo_habitudes ne se supprime pas, une habitude se marque annulée');
END;

-- Questions de planning posées par l'agent en privé (story 11.3). jour_semaine : le jour proposé, vide pour la
-- question générale (0 quand le membre a effacé ses données). posee_le, repondu_le : jours. cle : unique.
CREATE TABLE IF NOT EXISTS fo_planning_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL UNIQUE,
  member_id INTEGER NOT NULL,
  jour_semaine INTEGER CHECK (jour_semaine IS NULL OR jour_semaine BETWEEN 0 AND 7),
  posee_le TEXT NOT NULL,
  cree_le TEXT NOT NULL,
  reponse TEXT CHECK (reponse IS NULL OR reponse IN ('oui', 'non')),
  repondu_le TEXT
);

CREATE TRIGGER IF NOT EXISTS fo_planning_questions_pas_de_suppression BEFORE DELETE ON fo_planning_questions
BEGIN
  SELECT RAISE(ABORT, 'fo_planning_questions ne se supprime pas');
END;

-- Date proposée par la personne qui répond oui à « une autre date » (rp_demandes dont la clé commence par rpd:).
-- jour : AAAA-MM-JJ. Vide de sens une fois les données effacées (jour à 0001-01-01).
CREATE TABLE IF NOT EXISTS rp_dates (
  demande_id INTEGER NOT NULL,
  membre_id INTEGER NOT NULL,
  jour TEXT NOT NULL,
  cree_le TEXT NOT NULL,
  PRIMARY KEY (demande_id, membre_id)
);

CREATE TRIGGER IF NOT EXISTS rp_dates_pas_de_suppression BEFORE DELETE ON rp_dates
BEGIN
  SELECT RAISE(ABORT, 'rp_dates ne se supprime pas');
END;
