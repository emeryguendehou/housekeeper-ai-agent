#!/bin/bash
# Essai du remplaçant pour le grand ménage (E04 tranche T4) sur une COPIE de la base : la vraie base n'est ouverte qu'en
# lecture seule. Usage : bash scripts/essai_remplacants_grand_menage.sh
# Fait : copie de la base, bascule des tours sur la copie, fonctions « remplacants » et « remplacants_grand_menage »
# allumées sur la copie seulement, instantané des règles relu sur la copie, entretien du jour de l'essai, puis
#   A. un tour du grand ménage : le titulaire de la salle de bain demande un remplaçant, un des deux autres dit non,
#      l'autre dit oui, le tour change de titulaire, une dette est créée, les rappels du planificateur Python vont au
#      remplaçant (aperçu des messages, jamais envoyés) ;
#   B. une tâche restante : un cycle d'essai à deux présents est écrit à la main dans la copie (le troisième membre est
#      absent), le dimanche du cycle l'agent cherche un volontaire pour chaque tâche sans titulaire, un oui crée le tour
#      au nom du volontaire, un non ne crée rien ;
#   C. la même demande fonction du grand ménage éteinte (refusée comme avant, rien n'est écrit) ;
#   D. le retour arrière de niveau 1 : simulation, puis appliqué, rien n'est supprimé.
# Les messages ne partent pas : l'essai écrit dans la copie, jamais dans la vraie base. L'envoi réel se vérifie sur
# WhatsApp après l'allumage.
# Le jour de l'essai est celui d'aujourd'hui à Paris (JOUR=AAAA-MM-JJ pour en choisir un autre). La copie vit dans un
# dossier privé (droits 700), le conteneur tourne avec le même utilisateur, et le dossier est supprimé à la fin.
set -e
cd "$(dirname "$0")/.."
jour=${JOUR:-$(TZ=Europe/Paris date +%F)}
dossier=$(mktemp -d)
chmod 700 "$dossier"
trap 'rm -rf "$dossier"' EXIT
python3 -c "import sqlite3,sys; s=sqlite3.connect('file:data/housekeeper.sqlite?mode=ro', uri=True); d=sqlite3.connect(sys.argv[1]); s.backup(d)" "$dossier/copie.sqlite"
python3 -B scripts/ancien_plan.py --db "$dossier/copie.sqlite" --du "$jour" --jours 30 --sortie "$dossier/ancien.json" > /dev/null
essai() {
  timeout 300 docker run --rm --pull never --network none --user "$(id -u):$(id -g)" -e TZ=Europe/Paris -e HOUSEKEEPER_REGLES_DIR=/app/regles \
    -v "$PWD/app/src":/app/src:ro -v "$PWD/app/tools":/app/tools:ro -v "$PWD/config":/app/config:ro \
    -v "$PWD/schema":/app/schema:ro -v "$PWD/regles":/app/regles:ro -v "$dossier":/copie \
    housekeeper-ai-agent-ai-agent:latest node --no-warnings "$@"
}
rp() { essai /app/tools/remplacementsAdmin.js "$@" --db /copie/copie.sqlite; }
# Requête de lecture sur la copie : sql "SELECT ..." (une ligne par résultat, colonnes séparées par « | »)
sql() {
  python3 - "$dossier/copie.sqlite" "$1" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
for ligne in db.execute(sys.argv[2]):
    print(" | ".join("" if v is None else str(v) for v in ligne))
PY
}
echo "=== 1. bascule des tours sur la copie"
essai /app/tools/bascule.js appliquer --db /copie/copie.sqlite --ancien /copie/ancien.json | grep -E '"ecrit"'
echo "=== 2. fonctions allumées sur la copie, instantané des règles relu, entretien du $jour"
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" migrate --apply > /dev/null
for fonction in remplacants remplacants_grand_menage absences; do
  python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" set "$fonction" on --apply | grep -E '"(fonction|apres)"'
done
essai --input-type=module -e "
import { DatabaseSync } from 'node:sqlite';
import { mettreAJourInstantane } from '/app/src/tours/instantane.js';
const db = new DatabaseSync('/copie/copie.sqlite');
const r = await mettreAJourInstantane({ db, baseFile: '/app/regles/base.yaml', foyerFile: '/app/config/regles-foyer.yaml', schemaFile: '/app/regles/schema/regles-v1.schema.json' });
console.log(JSON.stringify({ etat: r.etat, regle_restantes: r.regles?.remplacement?.restantes?.valeur ?? null }));
db.close();
"
essai /app/tools/absencesAdmin.js entretien --db /copie/copie.sqlite --le "$jour" | grep -E '"(tours_crees|erreurs)"'
rp apercu | grep -E '"(fonction_allumee|fonction_grand_menage_allumee|en_cours)"'
echo "=== 3. A. le grand ménage : le titulaire de la salle de bain demande un remplaçant"
cycle=$(sql "SELECT dimanche FROM tr_cycles WHERE echeance >= '$jour' ORDER BY dimanche LIMIT 1")
echeance=$(sql "SELECT echeance FROM tr_cycles WHERE dimanche = '$cycle'")
D=$(sql "SELECT m.name FROM tr_tours t JOIN members m ON m.id = t.titulaire_id WHERE t.cle = 'gm:$cycle:bathroom'")
set -- $(sql "SELECT name FROM members WHERE active = 1 AND name != '$D' ORDER BY id" | tr '\n' ' ')
A=$1; B=$2
echo "grand ménage du $cycle (échéance $echeance), salle de bain à $D, destinataires $A et $B"
echo "--- avant : le message du grand ménage de $D dans l'aperçu du planificateur (jamais envoyé)"
python3 -B engine/notification_manager.py --db "$dossier/copie.sqlite" preview-messages --on "$jour" --days 5 | grep -m1 "^🧹 $D," || true
rp demander --par "$D" --tache bathroom --le "$jour" --heure 10:30 | grep -E '"(saved|message|refusal)"'
rp partir --le "$jour" --heure 10:31 | grep -E '"messages_marques_envoyes"'
echo "=== 4. A. $A dit non, $B dit oui : le tour change de titulaire"
rp repondre --par "$A" --reponse non --le "$jour" --heure 10:40 | grep -E '"(saved|message)"'
rp repondre --par "$B" --reponse oui --le "$jour" --heure 10:50 | grep -E '"(saved|message)"'
rp apercu | grep -E '"(origine|demandeur|etat|choisi|titulaire_du_tour|etat_du_tour)"'
echo "--- dette créée (tâche | remplacé | remplaçant)"
sql "SELECT d.tache, r.name, p.name FROM tr_dettes d JOIN members r ON r.id = d.remplace_id JOIN members p ON p.id = d.remplacant_id WHERE d.annulee_le IS NULL AND d.soldee_par_tour_id IS NULL"
echo "--- titulaire du tour dans le journal des tours (c'est lui que lisent les rappels du planificateur)"
sql "SELECT t.cle, m.name FROM tr_tours t JOIN members m ON m.id = t.titulaire_id WHERE t.cle = 'gm:$cycle:bathroom'"
echo "--- après : le remplaçant $B reçoit la salle de bain dans l'aperçu du planificateur, $D ne l'a plus"
python3 -B engine/notification_manager.py --db "$dossier/copie.sqlite" preview-messages --on "$jour" --days 5 | grep -E "^(🧹|🔔) ($D|$B)," | head -6 || true
echo "--- messages préparés par la recherche (jamais envoyés, la copie seulement)"
rp apercu | grep -E '"(type|pour|jour|depuis|statut)"' | paste - - - - -
echo "=== 5. B. une tâche restante : cycle d'essai à deux présents, écrit à la main dans la copie"
essai_dimanche=$(date -d "$(sql "SELECT MAX(dimanche) FROM tr_cycles") +14 days" +%F)
essai_echeance=$(date -d "$essai_dimanche +6 days" +%F)
fin_absence=$(date -d "$essai_dimanche +6 days" +%F)
T=$(sql "SELECT name FROM members WHERE active = 1 ORDER BY id DESC LIMIT 1")
set -- $(sql "SELECT name FROM members WHERE active = 1 AND name != '$T' ORDER BY id" | tr '\n' ' ')
P1=$1; P2=$2
python3 - "$dossier/copie.sqlite" "$essai_dimanche" "$essai_echeance" "$P1" "$P2" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
dimanche, echeance, p1, p2 = sys.argv[2:6]
db.execute("INSERT INTO tr_cycles (dimanche, echeance, etat, fige_le) VALUES (?, ?, 'annoncé', ?)", (dimanche, echeance, dimanche + "T10:00:00+01:00"))
cycle = db.execute("SELECT id FROM tr_cycles WHERE dimanche = ?", (dimanche,)).fetchone()[0]
for tache, nom in (("bathroom", p1), ("toilets", p1), ("kitchen", p2), ("vacuum_deep", p2)):
    membre = db.execute("SELECT id FROM members WHERE name = ?", (nom,)).fetchone()[0]
    db.execute("INSERT INTO tr_tours (cle, tache, genre, cycle_id, jour, titulaire_id, etat, origine) VALUES (?, ?, 'grand ménage', ?, ?, ?, 'prévu', 'moteur')",
               (f"gm:{dimanche}:{tache}", tache, cycle, echeance, membre))
db.commit()
PY
echo "cycle d'essai du $essai_dimanche (échéance $essai_echeance) : $P1 salle de bain et toilettes, $P2 cuisine et aspirateur, $T absent toute la semaine"
essai /app/tools/absencesAdmin.js declarer --db /copie/copie.sqlite --par "$T" --debut "$essai_dimanche" --fin "$fin_absence" --le "$jour" | grep -E '"(saved|message|refusal)"'
echo "--- avant 10 h le dimanche : rien n'est ouvert"
rp avancer --le "$essai_dimanche" --heure 09:50 | grep -cE '"action"' || true
echo "--- le dimanche à 10 h 05 : une recherche par tâche sans titulaire (salon et espaces communs, serpillière)"
rp avancer --le "$essai_dimanche" --heure 10:05 | grep -E '"(action|tache)"'
rp partir --le "$essai_dimanche" --heure 10:06 | grep -E '"messages_marques_envoyes"'
echo "--- une deuxième passe n'ajoute rien"
rp avancer --le "$essai_dimanche" --heure 10:10 | grep -cE '"action"' || true
echo "=== 6. B. $P1 dit oui pour le salon avec le numéro, non pour la serpillière : un tour est créé, un seul"
numero_salon=$(sql "SELECT id FROM rp_demandes WHERE tache = 'common' AND origine = 'repartition'")
numero_mop=$(sql "SELECT id FROM rp_demandes WHERE tache = 'mop' AND origine = 'repartition'")
rp repondre --par "$P1" --reponse oui --demande "$numero_salon" --le "$essai_dimanche" --heure 10:20 | grep -E '"(saved|message)"'
rp repondre --par "$P1" --reponse non --demande "$numero_mop" --le "$essai_dimanche" --heure 10:21 | grep -E '"(saved|message)"'
rp repondre --par "$P2" --reponse non --demande "$numero_salon" --le "$essai_dimanche" --heure 10:22 | grep -E '"(saved|message)"'
rp repondre --par "$P2" --reponse non --demande "$numero_mop" --le "$essai_dimanche" --heure 10:23 | grep -E '"(saved|message)"'
echo "--- tours du cycle d'essai (tâche | titulaire)"
sql "SELECT t.tache, m.name FROM tr_tours t JOIN members m ON m.id = t.titulaire_id WHERE t.cle LIKE 'gm:$essai_dimanche:%' ORDER BY t.tache"
echo "--- recherches (tâche | origine | état | motif)"
sql "SELECT tache, origine, etat, motif_fin FROM rp_demandes WHERE origine = 'repartition' ORDER BY id"
echo "--- dettes ouvertes en tout (une seule, celle de la partie A : un volontaire n'en crée pas)"
sql "SELECT COUNT(*) FROM tr_dettes WHERE annulee_le IS NULL AND soldee_par_tour_id IS NULL"
echo "=== 7. page d'état (partie remplaçants)"
essai /app/tools/previewSystemReport.js /copie/copie.sqlite etat | grep -iE 'recherche|remplaçant'
echo "=== 8. fonction du grand ménage éteinte sur la copie : la demande est refusée comme avant, rien n'est écrit"
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" set remplacants_grand_menage off --apply | grep -E '"(fonction|apres)"'
rp demander --par "$B" --tache bathroom --le "$jour" --heure 16:00 | grep -E '"(saved|error|message)"'
echo "=== 9. retour arrière de niveau 1 (fonction éteinte) : simulation, puis appliqué"
rp retour | grep -E '"(simulation|messages_ecartes|tache|raison)"'
rp retour --appliquer | grep -E '"(ecrit|messages_ecartes|tache|raison)"'
rp apercu | grep -E '"(tache|origine|demandeur|etat|titulaire_du_tour)"'
echo "copie supprimée (la vraie base n'a pas bougé)"
