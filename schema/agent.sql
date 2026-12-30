-- Agent proactif : tables neuves seulement, aucune
-- table existante modifiée. Appliqué par l'agent au démarrage (après schema/e01.sql et e04.sql) et par
-- engine/fonctions_admin.py migrate, sans effet s'il a déjà été appliqué. Une image de l'agent plus ancienne ne lit
-- pas ce fichier. Ces tables portent du texte privé (rappels demandés, textes de l'agent) : l'effacement des données
-- d'un membre les couvre (app/src/dataErasure.js).

-- Demandes d'un membre, gardées comme des objets (fonction « demandes ») : pause des messages, rappel demandé,
-- message à publier au groupe, question en attente. Rien n'est supprimé : une demande finit faite ou annulée.
-- cle : unique, une par demande (un même message rejoué n'écrit qu'une demande).
-- jusqua : dernier jour d'une pause, compris. le, heure : jour et heure d'un rappel ou d'une publication ; premier
-- jour d'une pause.
CREATE TABLE IF NOT EXISTS ag_demandes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('pause', 'rappel', 'groupe', 'question')),
  member_id INTEGER NOT NULL,
  etat TEXT NOT NULL DEFAULT 'ouverte' CHECK (etat IN ('ouverte', 'faite', 'annulée')),
  le TEXT,
  heure TEXT,
  jusqua TEXT,
  texte TEXT,
  cree_le TEXT NOT NULL,
  clos_le TEXT,
  motif_fin TEXT CHECK (motif_fin IS NULL OR motif_fin NOT GLOB '*[^a-z_]*')
);

CREATE INDEX IF NOT EXISTS ag_demandes_ouvertes ON ag_demandes (member_id, type, etat);

-- Réveils que le modèle se programme (boucle proactive). member_id vide : le groupe.
CREATE TABLE IF NOT EXISTS ag_reveils (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL UNIQUE,
  member_id INTEGER,
  le TEXT NOT NULL,
  pourquoi TEXT,
  etat TEXT NOT NULL DEFAULT 'prévu' CHECK (etat IN ('prévu', 'fait', 'annulé')),
  cree_le TEXT NOT NULL,
  fait_le TEXT
);

CREATE INDEX IF NOT EXISTS ag_reveils_prevus ON ag_reveils (etat, le);

-- Journal des décisions de la boucle proactive : ce qu'elle a décidé, pourquoi, ce que les garde-fous ont
-- refusé, ce que l'appel a coûté. member_id vide : le groupe. decision vide : appel sans réponse valide (repli).
CREATE TABLE IF NOT EXISTS ag_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL UNIQUE,
  member_id INTEGER,
  declencheur TEXT NOT NULL,
  decision TEXT CHECK (decision IS NULL OR decision IN ('envoyer', 'reporter', 'se_taire')),
  raison TEXT,
  texte TEXT,
  sujets_json TEXT NOT NULL DEFAULT '[]',
  faits_json TEXT NOT NULL DEFAULT '[]',
  refus TEXT,
  modele TEXT,
  duree_ms INTEGER,
  jetons_entree INTEGER,
  jetons_sortie INTEGER,
  repli INTEGER NOT NULL DEFAULT 0 CHECK (repli IN (0, 1)),
  cree_le TEXT NOT NULL
);

-- Pilotage de la boucle par destinataire : cible vaut 'groupe' ou 'm<identifiant du membre>'. Sans ligne,
-- éteint.
CREATE TABLE IF NOT EXISTS ag_pilotage (
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cible TEXT NOT NULL,
  etat TEXT NOT NULL DEFAULT 'eteint' CHECK (etat IN ('eteint', 'a_blanc', 'actif')),
  mis_a_jour TEXT NOT NULL,
  PRIMARY KEY (foyer_id, cible)
);
