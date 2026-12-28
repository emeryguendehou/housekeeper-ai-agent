#!/bin/bash
# Essai du lot 1 de E03 sur une COPIE de la base : la vraie base n'est ouverte qu'en lecture seule.
# Usage : bash scripts/essai_lot1.sh
# Fait : copie de la base, bascule des tours sur la copie, fonctions desambiguation et prochains_rappels allumées sur
# la copie seulement, puis
#   A. « laquelle ? » : trois messages ambigus (aucune écriture), un message qui nomme la tâche (écrit dans la copie),
#      puis la même question fonction éteinte (déclaration directe, comme avant) ;
#   B. « mes prochains rappels » de chaque membre, à côté de l'aperçu du moteur ; refus dans le groupe.
# Les vocaux du groupe (C) ne se testent pas sur copie : tests du code puis
# essai sur WhatsApp après l'allumage. Aucun envoi.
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
laquelle() { essai /app/tools/lot1Essai.js laquelle --db /copie/copie.sqlite --le "$jour" --cycle en_cours "$@"; }
rappels() { essai /app/tools/lot1Essai.js rappels --db /copie/copie.sqlite --le "$1" --par "$2" "${@:3}"; }
echo "=== 1. bascule des tours sur la copie"
essai /app/tools/bascule.js appliquer --db /copie/copie.sqlite --ancien /copie/ancien.json | grep -E '"ecrit"'
echo "=== 1 bis. passe d'entretien sur la copie (écrit le tour d'aspirateur ouvert, comme celle de 9 h 45)"
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" migrate --apply > /dev/null
essai /app/tools/absencesAdmin.js entretien --db /copie/copie.sqlite --le "$jour" | grep -E '"(tours_crees|erreurs)"'
echo "=== 2. fonctions desambiguation et prochains_rappels allumées sur la copie"
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" migrate --apply > /dev/null
for f in desambiguation prochains_rappels; do
  python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" set "$f" on --apply | grep -E '"(fonction|avant|apres)"'
done
echo "=== 3. A. Alex dit « j'ai fini » sans nommer la tâche : la question est posée, rien n'est écrit"
laquelle --par Alex --code kitchen --texte "j'ai fini" | grep -E '"(question_posee|ecrit|message)"'
echo "=== 4. A. Chris dit « j'ai fini les textiles » : la question sur la salle de bain"
laquelle --par Chris --code bathroom --texte "j'ai fini les textiles" | grep -E '"(question_posee|ecrit|message)"'
echo "=== 5. A. Alex nomme la tâche : la déclaration passe (écrite dans la copie)"
laquelle --par Alex --code kitchen --texte "j'ai fini la cuisine" | grep -E '"(question_posee|ecrit|done)"'
echo "=== 6. A. fonction éteinte sur la copie : « j'ai fini » déclare directement, comme avant"
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" set desambiguation off --apply | grep -E '"(fonction|apres)"'
laquelle --par Bruno --code common --texte "j'ai fini" | grep -E '"(fonction_allumee|question_posee|ecrit)"'
echo "=== 7. B. prochains rappels de chacun le $jour à 09 h (fonction allumée), aspirateur compris"
for membre in Alex Bruno Chris; do
  echo "--- $membre"
  rappels "$jour" "$membre" --heure 09:00 | grep -E '"(fonction_allumee|message)"'
done
echo "=== 8. B. l'aperçu du moteur pour la même période (comparer les jours et les heures de départ)"
python3 -B engine/notification_manager.py --db "$dossier/copie.sqlite" preview-messages --on "$jour" --days 8 | grep -E '^===|^\[|^Départ'
python3 -B engine/obligations_admin.py --db "$dossier/copie.sqlite" preview-obligation-messages --on "$jour" --days 8 | grep -E '^===|^\[|^Départ'
echo "=== 9. B. refus dans le groupe, fonction éteinte"
rappels "$jour" Alex --groupe | grep -E '"error"'
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" set prochains_rappels off --apply | grep -E '"(fonction|apres)"'
rappels "$jour" Alex | grep -E '"(fonction_allumee|error)"'
echo "copie supprimée (la vraie base n'a pas bougé)"
