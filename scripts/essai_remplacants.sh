#!/bin/bash
# Essai de la recherche d'un remplaçant (E04 tranche T3) sur une COPIE de la base : la vraie base n'est ouverte qu'en
# lecture seule. Usage : bash scripts/essai_remplacants.sh
# Fait : copie de la base, bascule des tours sur la copie, fonction « remplacants » allumée sur la copie seulement, entretien
# du jour de l'essai, puis
#   A. aspirateur : le titulaire du tour demande un remplaçant, un des deux autres dit non, l'autre dit oui, le tour change
#      de titulaire, les messages préparés sont affichés (jamais envoyés) ;
#   B. volets du lendemain : personne ne répond, une heure passe, la question va au groupe, un oui dans le groupe décide ;
#   C. la page d'état, la même demande fonction éteinte (outil absent, comme avant) ;
#   D. le retour arrière de niveau 1 : simulation, puis appliqué, les tours reviennent, rien n'est supprimé.
# Les messages ne partent pas : l'essai écrit dans la copie, jamais dans la vraie base. L'envoi réel se vérifie sur
# WhatsApp après l'allumage.
# Le jour de l'essai est celui d'aujourd'hui à Paris (JOUR=AAAA-MM-JJ pour en choisir un autre). La copie vit dans un
# dossier privé (droits 700), le conteneur tourne avec le même utilisateur, et le dossier est supprimé à la fin.
set -e
cd "$(dirname "$0")/.."
jour=${JOUR:-$(TZ=Europe/Paris date +%F)}
lendemain=$(date -d "$jour +1 day" +%F)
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
# Prénom du titulaire d'un tour ouvert de la copie : qui aspirateur | qui volets AAAA-MM-JJ
qui() {
  python3 - "$dossier/copie.sqlite" "$1" "${2:-}" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
tache, jour = sys.argv[2], sys.argv[3]
requete = ("SELECT m.name FROM tr_tours t JOIN members m ON m.id = t.titulaire_id WHERE t.tache = ? AND t.genre = 'quotidien' "
           "AND t.etat IN ('prévu', 'rappelé') " + ("AND t.jour = ? " if jour else "") + "ORDER BY t.jour LIMIT 1")
ligne = db.execute(requete, (tache, jour) if jour else (tache,)).fetchone()
print(ligne[0] if ligne else "")
PY
}
# Les deux autres prénoms du foyer, dans l'ordre des membres
autres() {
  python3 - "$dossier/copie.sqlite" "$1" <<'PY'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1])
print(" ".join(r[0] for r in db.execute("SELECT name FROM members WHERE active = 1 AND name != ? ORDER BY id", (sys.argv[2],))))
PY
}
echo "=== 1. bascule des tours sur la copie"
essai /app/tools/bascule.js appliquer --db /copie/copie.sqlite --ancien /copie/ancien.json | grep -E '"ecrit"'
echo "=== 2. fonction remplacants allumée sur la copie, entretien du $jour"
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" migrate --apply > /dev/null
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" set remplacants on --apply | grep -E '"(fonction|avant|apres)"'
essai /app/tools/absencesAdmin.js entretien --db /copie/copie.sqlite --le "$jour" | grep -E '"(tours_crees|erreurs)"'
rp apercu | grep -E '"(fonction_allumee|en_cours)"'
echo "=== 3. A. aspirateur : le titulaire demande un remplaçant"
D=$(qui aspirateur)
set -- $(autres "$D")
A=$1; B=$2
echo "titulaire du tour d'aspirateur $D, destinataires $A et $B"
rp demander --par "$D" --tache aspirateur --le "$jour" --heure 10:30 | grep -E '"(saved|message|refusal)"'
rp partir --le "$jour" --heure 10:31 | grep -E '"messages_marques_envoyes"'
echo "=== 4. A. $A dit non, $B dit oui : le tour change de titulaire"
rp repondre --par "$A" --reponse non --le "$jour" --heure 10:40 | grep -E '"(saved|message)"'
rp repondre --par "$B" --reponse oui --le "$jour" --heure 10:50 | grep -E '"(saved|message)"'
rp apercu | grep -E '"(demandeur|etat|choisi|titulaire_du_tour|etat_du_tour)"'
echo "=== 5. A. messages préparés par la recherche (jamais envoyés, la copie seulement)"
rp apercu | grep -E '"(type|pour|jour|depuis|statut)"' | paste - - - - -
echo "=== 6. B. volets du $lendemain : personne ne répond, la question va au groupe"
V=$(qui volets "$lendemain")
if [ -n "$V" ]; then
  set -- $(autres "$V")
  VA=$1; VB=$2
  rp demander --par "$V" --tache volets --jour "$lendemain" --le "$jour" --heure 14:00 | grep -E '"(saved|message|refusal)"'
  rp partir --le "$jour" --heure 14:01 | grep -E '"messages_marques_envoyes"'
  rp avancer --le "$jour" --heure 15:05 | grep -E '"action"'
  rp partir --le "$jour" --heure 15:06 | grep -E '"messages_marques_envoyes"'
  echo "=== 7. B. $VA répond oui dans le groupe"
  rp repondre --par "$VA" --reponse oui --groupe --le "$jour" --heure 15:20 | grep -E '"(saved|message|refusal)"'
  rp apercu | grep -E '"(demandeur|etat|choisi|titulaire_du_tour)"' | tail -4
else
  echo "(aucun tour de volets ouvert le $lendemain dans la copie, étape ignorée)"
fi
echo "=== 8. page d'état (partie remplaçants)"
essai /app/tools/previewSystemReport.js /copie/copie.sqlite etat | grep -iE 'recherche|remplaçant'
echo "=== 9. fonction éteinte sur la copie : la demande est refusée comme avant, rien n'est écrit"
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" set remplacants off --apply | grep -E '"(fonction|apres)"'
rp demander --par "$D" --tache aspirateur --le "$jour" --heure 16:00 | grep -E '"(saved|error|message)"'
echo "=== 10. retour arrière de niveau 1 (fonction éteinte) : simulation, puis appliqué"
rp retour | grep -E '"(simulation|messages_ecartes)"'
rp retour --appliquer | grep -E '"(ecrit|messages_ecartes)"'
rp apercu | grep -E '"(demandeur|etat|titulaire_du_tour)"'
echo "copie supprimée (la vraie base n'a pas bougé)"
