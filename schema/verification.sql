-- E10 une question après « c'est fait » (story 10.1) : une table neuve, aucune table existante modifiée. Appliqué
-- après schema/e01.sql par l'agent au démarrage et par engine/fonctions_admin.py migrate, sans effet s'il a déjà été
-- appliqué. Une image de l'agent plus ancienne ne lit pas ce fichier.

-- Questions posées en privé après une déclaration. Une par tâche et par cycle pour une personne ; la limite de
-- 3 par personne et par cycle est tenue par le code. cle : unique (un message rejoué n'écrit rien de plus).
-- cycle : le repère du cycle choisi par le code (dimanche du cycle). tache : clé de la tâche. tache_id : ligne de
-- tasks quand elle existe. question_id : question du cahier. message_id : message à boutons envoyé.
-- etat posée : question ouverte (cancel_done_declaration est alors refusé par le code).
CREATE TABLE IF NOT EXISTS vf_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  foyer_id INTEGER NOT NULL DEFAULT 1,
  cle TEXT NOT NULL UNIQUE,
  member_id INTEGER NOT NULL,
  cycle TEXT NOT NULL,
  tache TEXT NOT NULL,
  tache_id INTEGER,
  question_id TEXT NOT NULL,
  message_id TEXT,
  etat TEXT NOT NULL DEFAULT 'posée' CHECK (etat IN ('posée', 'répondue', 'close')),
  reponse TEXT CHECK (reponse IS NULL OR reponse IN ('oui', 'oublié')),
  posee_le TEXT NOT NULL,
  repondue_le TEXT,
  UNIQUE (member_id, cycle, tache)
);

CREATE INDEX IF NOT EXISTS vf_questions_ouvertes ON vf_questions (member_id, etat);
CREATE INDEX IF NOT EXISTS vf_questions_message ON vf_questions (message_id);
