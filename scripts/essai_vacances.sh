#!/bin/bash
# Essai des vacances et d'une seule personne restante (E04 tranche T5) sur une COPIE de la base : la vraie base n'est ouverte
# qu'en lecture seule.
# Usage : bash scripts/essai_vacances.sh
# Fait : copie de la base, bascule des tours sur la copie, fonctions « absences » et « vacances » allumées sur la copie,
# entretien du jour de l'essai, absences de Bruno et de Chris du lendemain au troisième jour suivant (Alex reste seul),
# aperçu des jours sans tour, messages préparés pendant 5 jours (aucun message à un absent, planning sans les jours sans
# titulaire), page d'état, puis annulation des absences : les tours annulés reviennent. Aucun envoi.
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
echo "=== 2. fonctions absences et vacances allumées sur la copie"
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" migrate --apply > /dev/null
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" set absences on --apply | grep -E '"(fonction|avant|apres)"'
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" set vacances on --apply | grep -E '"(fonction|avant|apres)"'
echo "=== 2 bis. règles du dépôt enregistrées dans la copie (l'agent le fait toutes les cinq minutes en service)"
essai /app/tools/vacancesAdmin.js instantane --db /copie/copie.sqlite | grep -E '"(etat|erreurs)"'
echo "=== 3. entretien du $jour, puis absences de Bruno et de Chris du $debut au $fin (Alex reste seul)"
essai /app/tools/absencesAdmin.js entretien --db /copie/copie.sqlite --le "$jour" | grep -E '"(tours_crees|erreurs)"'
essai /app/tools/absencesAdmin.js declarer --db /copie/copie.sqlite --par Bruno --debut "$debut" --fin "$fin" --le "$jour" | grep -E '"(saved|message)"'
essai /app/tools/absencesAdmin.js declarer --db /copie/copie.sqlite --par Chris --debut "$debut" --fin "$fin" --le "$jour" | grep -E '"(saved|message)"'
echo "=== 4. entretien du lendemain de la déclaration, les tours des jours sans tour sont annulés"
essai /app/tools/vacancesAdmin.js entretien --db /copie/copie.sqlite --le "$jour" | grep -E '"(annules|rouverts|erreurs)"'
essai /app/tools/vacancesAdmin.js apercu --db /copie/copie.sqlite --le "$jour"
echo "=== 5. messages préparés pendant 5 jours à partir du $jour (rien pour un absent, planning sans les jours sans titulaire)"
python3 -B engine/obligations_admin.py --db "$dossier/copie.sqlite" preview-obligation-messages --on "$jour" --days 5 | grep -E '^===|^\[|volets'
echo "=== 6. page d'état (partie Vacances)"
essai /app/tools/previewSystemReport.js /copie/copie.sqlite etat | grep -i -E 'vacances|absence'
echo "=== 7. annulation des absences, les tours reviennent"
essai /app/tools/absencesAdmin.js annuler --db /copie/copie.sqlite --par Bruno --le "$jour" | grep -E '"(cancelled|message)"'
essai /app/tools/absencesAdmin.js annuler --db /copie/copie.sqlite --par Chris --le "$jour" | grep -E '"(cancelled|message)"'
essai /app/tools/vacancesAdmin.js entretien --db /copie/copie.sqlite --le "$jour" | grep -E '"(annules|rouverts|erreurs)"'
essai /app/tools/vacancesAdmin.js apercu --db /copie/copie.sqlite --le "$jour" | grep -E '"(jours_sans_tour|tours_annules)"'
echo "copie supprimée (la vraie base n'a pas bougé)"
