-- Lecture des tours après la bascule (E01 story 1.3, AD-13).
--
-- Un seul fichier, lu par l'agent Node (app/src/tours/lecture.js) et par le
-- planificateur Python (engine/tours_lecture.py). Seulement après la bascule,
-- c'est-à-dire quand tr_bascule porte une ligne active : chaque connexion crée
-- alors, dans sa base TEMPORAIRE, des vues qui portent le nom des anciennes
-- tables de tours et en gardent exactement les colonnes. Les lecteurs existants
-- (annonces, rappels, résumés, état, revérifications avant envoi) lisent donc
-- l'état du nouveau moteur sans changer de requête, et Node et Python voient
-- les mêmes lignes (le format des state_ref reste celui d'avant).
--
-- Rien n'est écrit dans les anciennes tables : les vues les masquent seulement
-- pour la connexion qui les crée. Une écriture oubliée dans une ancienne table
-- échoue (« cannot modify ... because it is a view ») au lieu de diverger.
--
-- Les instructions sont séparées par la ligne « -- fin » (aucune ligne ne doit
-- contenir ce marqueur ailleurs). Chaque vue est préfixée de « main. » pour lire
-- les vraies tables, jamais une autre vue.
--
-- L'heure d'été de Paris (dernier dimanche de mars au dernier dimanche d'octobre) donne +02:00.
-- Conventions du journal tr_evenements pour ces vues :
--  - fait, partiel, remplacé : acteur_id = celui qui a fait le tour (il reçoit
--    le compte), temoin_id = celui qui l'a déclaré quand ce n'est pas le même
--    (témoignage) ; cle = l'ancienne clé d'événement (declare:..., attest:...,
--    replace:..., done:...) ;
--  - annulé : cle = « annule: » + la clé de l'événement annulé, acteur_id = qui
--    annule, motif = son rôle (declarant, witness, responsible, performer, admin) ;
--  - échangé (volets) : motif = JSON {accord, prevu, vers}, vers = identifiant
--    du membre qui prend le jour.
-- Les identifiants d'événements d'obligations sont décalés de 1 000 000 pour ne
-- jamais rencontrer ceux des besoins (« poubelle pleine »), qui restent dans la
-- vraie table ob_events.

CREATE TEMP VIEW IF NOT EXISTS tm_tasks AS
SELECT
  'cleaning:' || c.dimanche || ':' || t.tache AS id,
  t.tache AS task_code,
  ti.name AS assigned_to,
  date(c.dimanche, '+6 days') || 'T12:00:00' ||
    CASE WHEN date(c.dimanche, '+6 days') >= date(strftime('%Y', date(c.dimanche, '+6 days')) || '-04-01', 'weekday 0', '-7 days')
          AND date(c.dimanche, '+6 days') < date(strftime('%Y', date(c.dimanche, '+6 days')) || '-11-01', 'weekday 0', '-7 days')
      THEN '+02:00' ELSE '+01:00' END AS due_at,
  CASE
    WHEN t.etat IN ('fait', 'partiel', 'remplacé') THEN 'completed'
    WHEN t.etat = 'annulé' THEN 'cancelled'
    ELSE 'pending'
  END AS status,
  1 AS cleaning,
  COALESCE(c.fige_le, c.dimanche || 'T00:00:00+01:00') AS created_at,
  COALESCE(f.le, c.fige_le, c.dimanche || 'T00:00:00+01:00') AS updated_at,
  CASE WHEN t.etat IN ('fait', 'partiel', 'remplacé') THEN f.le END AS completed_at,
  CASE WHEN t.etat IN ('fait', 'partiel', 'remplacé') THEN ti.name END AS completed_by
FROM main.tr_tours AS t
  JOIN main.tr_cycles AS c ON c.id = t.cycle_id
  JOIN main.members AS ti ON ti.id = t.titulaire_id
  LEFT JOIN main.tr_evenements AS f ON f.id = (
    SELECT MAX(e.id) FROM main.tr_evenements AS e
    WHERE e.tour_id = t.id AND e.action IN ('fait', 'partiel', 'remplacé')
  )
WHERE t.genre = 'grand ménage'
-- fin
CREATE TEMP VIEW IF NOT EXISTS tm_events AS
SELECT
  e.id AS id,
  e.cle AS event_key,
  'cleaning:' || c.dimanche || ':' || t.tache AS task_id,
  'completed' AS action,
  COALESCE(w.name, a.name) AS actor,
  e.le AS happened_at
FROM main.tr_evenements AS e
  JOIN main.tr_tours AS t ON t.id = e.tour_id
  JOIN main.tr_cycles AS c ON c.id = t.cycle_id
  LEFT JOIN main.members AS a ON a.id = e.acteur_id
  LEFT JOIN main.members AS w ON w.id = e.temoin_id
WHERE t.genre = 'grand ménage' AND e.action IN ('fait', 'partiel', 'remplacé')
-- fin
CREATE TEMP VIEW IF NOT EXISTS hk_completion_reversals AS
SELECT
  a.id AS id,
  'cleaning:' || c.dimanche || ':' || t.tache AS task_id,
  (SELECT COUNT(*) FROM main.tr_evenements AS p
    WHERE p.tour_id = a.tour_id AND p.action = 'annulé' AND p.id < a.id) AS generation,
  substr(a.cle, 8) AS original_event_key,
  '{}' AS before_json,
  NULL AS attestation_json,
  r.name AS reversed_by,
  COALESCE(a.motif, 'declarant') AS role,
  NULL AS source_ref,
  NULL AS operation_key,
  a.le AS reversed_at
FROM main.tr_evenements AS a
  JOIN main.tr_tours AS t ON t.id = a.tour_id
  JOIN main.tr_cycles AS c ON c.id = t.cycle_id
  JOIN main.tr_evenements AS f ON f.cle = substr(a.cle, 8) AND f.action IN ('fait', 'partiel', 'remplacé')
  LEFT JOIN main.members AS r ON r.id = a.acteur_id
WHERE t.genre = 'grand ménage' AND a.action = 'annulé'
-- fin
CREATE TEMP VIEW IF NOT EXISTS ob_events AS
SELECT
  e.id + 1000000 AS id,
  e.cle AS event_key,
  CASE t.tache
    WHEN 'volets' THEN 'shutters' WHEN 'poubelles' THEN 'bins'
    WHEN 'lave_vaisselle' THEN 'dishwasher' WHEN 'aspirateur' THEN 'vacuum_regular'
    WHEN 'textiles' THEN 'laundry' ELSE t.tache
  END AS obligation,
  'done' AS action,
  COALESCE(CASE WHEN json_valid(e.motif) THEN json_extract(e.motif, '$.jour') END, t.jour) AS day,
  p.name AS performed_by,
  CASE WHEN e.source = 'seed' THEN 'seed' ELSE COALESCE(w.name, p.name) END AS declared_by,
  ti.name AS holder_before,
  e.source AS source,
  CASE WHEN e.cle LIKE 'done:%'
    THEN substr(e.cle, length('done:' || CASE t.tache
      WHEN 'volets' THEN 'shutters' WHEN 'poubelles' THEN 'bins'
      WHEN 'lave_vaisselle' THEN 'dishwasher' WHEN 'aspirateur' THEN 'vacuum_regular'
      WHEN 'textiles' THEN 'laundry' ELSE t.tache END || ':') + 1)
  END AS source_ref,
  NULL AS operation_key,
  e.le AS created_at
FROM main.tr_evenements AS e
  JOIN main.tr_tours AS t ON t.id = e.tour_id
  JOIN main.members AS ti ON ti.id = t.titulaire_id
  LEFT JOIN main.members AS p ON p.id = COALESCE(e.acteur_id, t.auteur_id)
  LEFT JOIN main.members AS w ON w.id = e.temoin_id
WHERE t.genre = 'quotidien' AND e.action IN ('fait', 'partiel')
UNION ALL
SELECT
  id, event_key, obligation, action, day, performed_by, declared_by, holder_before,
  source, source_ref, operation_key, created_at
FROM main.ob_events
WHERE action = 'need'
-- fin
CREATE TEMP VIEW IF NOT EXISTS ob_event_voids AS
SELECT
  f.id + 1000000 AS event_id,
  r.name AS voided_by,
  COALESCE(a.motif, 'declarant') AS role,
  NULL AS source_ref,
  NULL AS operation_key,
  a.le AS voided_at
FROM main.tr_evenements AS a
  JOIN main.tr_tours AS t ON t.id = a.tour_id
  JOIN main.tr_evenements AS f ON f.cle = substr(a.cle, 8)
  LEFT JOIN main.members AS r ON r.id = a.acteur_id
WHERE t.genre = 'quotidien' AND a.action = 'annulé' AND f.action IN ('fait', 'partiel')
UNION ALL
SELECT event_id, voided_by, role, source_ref, operation_key, voided_at
FROM main.ob_event_voids
WHERE event_id IN (SELECT id FROM main.ob_events WHERE action = 'need')
-- fin
CREATE TEMP VIEW IF NOT EXISTS ob_calendar_overrides AS
SELECT
  e.id AS id,
  'shutters' AS obligation,
  t.jour AS day,
  m.name AS member,
  CASE WHEN json_valid(e.motif) AND json_extract(e.motif, '$.accord') IS NOT NULL THEN 'agreement' ELSE 'admin' END AS origin,
  CASE WHEN json_valid(e.motif) THEN json_extract(e.motif, '$.accord') END AS agreement_id,
  NULL AS operation_key,
  e.le AS created_at,
  (SELECT r.le FROM main.tr_evenements AS r WHERE r.cle = 'annule:' || e.cle) AS revoked_at
FROM main.tr_evenements AS e
  JOIN main.tr_tours AS t ON t.id = e.tour_id
  JOIN main.members AS m ON m.id = CASE WHEN json_valid(e.motif) THEN json_extract(e.motif, '$.vers') END
WHERE t.tache = 'volets' AND e.action = 'échangé'
-- fin
CREATE TEMP VIEW IF NOT EXISTS tg_cycle_overrides AS
SELECT
  c.dimanche AS cycle_sunday,
  c.echeance AS deadline_day,
  'holiday' AS kind,
  'tr_cycles' AS operation_key,
  COALESCE(c.fige_le, c.dimanche) AS created_at
FROM main.tr_cycles AS c
WHERE c.echeance <> date(c.dimanche, '+6 days')
