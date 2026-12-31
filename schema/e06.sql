-- E06 un autre foyer (stories 6.2 et suivantes) : des tables neuves, aucune table existante modifiée. Appliqué après
-- schema/e01.sql par l'agent au démarrage et par engine/fonctions_admin.py migrate, sans effet s'il a déjà été
-- appliqué. Une image de l'agent plus ancienne ne lit pas ce fichier.

-- Le foyer de l'installation. Sans ligne, le code garde les valeurs actuelles (foyer en service inchangé).
-- administratrice_id : members.id. debut_le : date de début validée par l'administratrice.
-- donnees_au_depart : choix du foyer pour les données d'une personne qui part.
CREATE TABLE IF NOT EXISTS fo_foyer (
  foyer_id INTEGER PRIMARY KEY,
  administratrice_id INTEGER,
  etat TEXT NOT NULL DEFAULT 'installation' CHECK (etat IN ('installation', 'accords demandés', 'en service')),
  debut_le TEXT,
  donnees_au_depart TEXT CHECK (donnees_au_depart IS NULL OR donnees_au_depart IN ('gardées', 'effacées')),
  cree_le TEXT NOT NULL,
  mis_a_jour TEXT NOT NULL
);

-- Ancres datées des rotations, écrites après une arrivée, un départ ou un changement de date de début (E06 6.4 et
-- 6.5) : ajoutées aux règles lues des fichiers, à partir de leur date d'effet. Les fichiers de règles ne changent pas.
CREATE TABLE IF NOT EXISTS fo_ancres (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  tache TEXT NOT NULL CHECK (tache IN ('volets', 'textiles', 'cycle')),
  ancre TEXT NOT NULL,
  depuis TEXT NOT NULL,
  cle TEXT NOT NULL UNIQUE,
  cree_le TEXT NOT NULL
);

-- Arrivées et départs vus dans le groupe (E06 6.5). Rien n'est appliqué sans le oui de l'administratrice.
-- contact : identifiant WhatsApp de la personne vue, jamais affiché en entier ni journalisé.
CREATE TABLE IF NOT EXISTS fo_mouvements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL,
  genre TEXT NOT NULL CHECK (genre IN ('arrivée', 'départ')),
  member_id INTEGER,
  contact TEXT,
  etat TEXT NOT NULL DEFAULT 'à confirmer' CHECK (etat IN ('à confirmer', 'confirmé', 'refusé', 'caduc')),
  detecte_le TEXT NOT NULL,
  clos_le TEXT,
  -- Tours changés par le mouvement, sans donnée privée (identifiants seulement).
  effets_json TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS fo_mouvements_ouvert ON fo_mouvements (foyer_id, cle) WHERE etat = 'à confirmer';

-- Messages privés de l'accueil et des mouvements : écrits ici (par l'agent ou par la commande du PC), envoyés par
-- l'agent en marche, une seule fois même après un redémarrage (la file wa_sortie porte la clé).
CREATE TABLE IF NOT EXISTS fo_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL UNIQUE,
  member_id INTEGER NOT NULL,
  fonction TEXT NOT NULL CHECK (fonction IN ('accueil_foyer', 'arrivees_departs')),
  effet TEXT CHECK (effet IS NULL OR effet IN ('accord', 'presentation')),
  reponse INTEGER NOT NULL DEFAULT 0 CHECK (reponse IN (0, 1)),
  texte TEXT NOT NULL,
  boutons_json TEXT,
  tentative INTEGER NOT NULL DEFAULT 0,
  etat TEXT NOT NULL DEFAULT 'à envoyer' CHECK (etat IN ('à envoyer', 'envoyé', 'abandonné')),
  cree_le TEXT NOT NULL,
  envoye_le TEXT
);
