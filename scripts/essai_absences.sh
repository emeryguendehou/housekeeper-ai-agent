#!/bin/bash
# Essai des absences (E04 tranche T1) sur une COPIE de la base : la vraie base n'est ouverte qu'en lecture seule.
# Usage : bash scripts/essai_absences.sh
# Fait : copie de la base, bascule des tours sur la copie, fonction « absences » allumée sur la copie, entretien du
# jour de l'essai, absence de Bruno du lendemain au troisième jour suivant déclarée par le même outil
# que l'agent, aperçu, messages préparés pendant 5 jours (aucun message à Bruno ces jours-là), page d'état. Aucun envoi.
# Le jour de l'essai est celui d'aujourd'hui à Paris (JOUR=AAAA-MM-JJ pour en choisir un autre). La copie vit dans un
# dossier privé (droits 700), le conteneur tourne avec le même utilisateur, et le dossier est supprimé à la fin.
set -e
cd "$(dirname "$0")/.."
jour=${JOUR:-$(TZ=Europe/Paris date +%F)}
debut=$(date -d "$jour +1 day" +%F)
fin=$(date -d "$jour +3 day" +%F)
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
echo "=== 1. bascule des tours sur la copie"
essai /app/tools/bascule.js appliquer --db /copie/copie.sqlite --ancien /copie/ancien.json | grep -E '"ecrit"'
echo "=== 2. fonction absences allumée sur la copie"
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" migrate --apply > /dev/null
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" set absences on --apply | grep -E '"(fonction|avant|apres)"'
echo "=== 3. entretien du $jour, puis absence de Bruno du $debut au $fin"
essai /app/tools/absencesAdmin.js entretien --db /copie/copie.sqlite --le "$jour" | grep -E '"(tours_crees|erreurs)"'
essai /app/tools/absencesAdmin.js declarer --db /copie/copie.sqlite --par Bruno --debut "$debut" --fin "$fin" --le "$jour"
echo "=== 4. aperçu des absences et des tours réattribués"
essai /app/tools/absencesAdmin.js apercu --db /copie/copie.sqlite
echo "=== 5. messages préparés pendant 5 jours à partir du $jour (aucun pour Bruno pendant l'absence, volets à un autre)"
python3 -B engine/obligations_admin.py --db "$dossier/copie.sqlite" preview-obligation-messages --on "$jour" --days 5 | grep -E '^===|^\[|à la place'
echo "=== 6. page d'état (partie Absences)"
essai /app/tools/previewSystemReport.js /copie/copie.sqlite etat | grep -i 'absence'
echo "=== 7. annulation, les tours reviennent"
essai /app/tools/absencesAdmin.js annuler --db /copie/copie.sqlite --par Bruno --le "$jour" | grep -E '"(cancelled|message)"'
essai /app/tools/absencesAdmin.js apercu --db /copie/copie.sqlite | grep -E '"(absences|tours_reattribues)"'
echo "copie supprimée (la vraie base n'a pas bougé)"
