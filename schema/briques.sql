-- E09 porte des briques (story 9.1) : tables neuves seulement, aucune table existante modifiée. Appliqué après
-- schema/e01.sql par l'agent au démarrage et par engine/fonctions_admin.py migrate, sans effet s'il a déjà été
-- appliqué. Une image de l'agent plus ancienne ne lit pas ce fichier. La liste des briques et leurs droits restent
-- dans config/briques.json : rien ici ne donne un droit.

-- Ce qu'une brique a demandé, fait ou refusé. cle : unique (un fichier relu n'écrit qu'une ligne).
-- motif : mot-clé du refus (droit_absent, brique_inconnue, lien_symbolique, chemin_exterieur, trop_gros).
CREATE TABLE IF NOT EXISTS br_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL UNIQUE,
  brique TEXT NOT NULL,
  genre TEXT NOT NULL CHECK (genre IN ('lire', 'mesure', 'ordre', 'entree')),
  nom TEXT,
  resultat TEXT NOT NULL CHECK (resultat IN ('fait', 'refusé')),
  motif TEXT CHECK (motif IS NULL OR motif NOT GLOB '*[^a-z_]*'),
  le TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS br_journal_brique ON br_journal (brique, le);

-- Mesures reçues d'une brique autorisée. cle : unique, une par mesure déposée.
CREATE TABLE IF NOT EXISTS br_mesures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL UNIQUE,
  brique TEXT NOT NULL,
  nom TEXT NOT NULL,
  valeur TEXT NOT NULL,
  mesuree_le TEXT,
  recue_le TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS br_mesures_nom ON br_mesures (brique, nom, recue_le);
