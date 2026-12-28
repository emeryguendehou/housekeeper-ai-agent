#!/bin/bash
# Essai du grand ménage réparti entre les présents (E04 tranche T2) sur une COPIE de la base : la vraie base n'est
# ouverte qu'en lecture seule.
# Usage : bash scripts/essai_grand_menage_presents.sh
# Fait : copie de la base, bascule des tours sur la copie, fonctions « absences » et « absences_grand_menage » allumées
# sur la copie, absence de Chris du 24 au 30 janvier 2027 déclarée le 28/12 par le même outil que l'agent (le texte
# annonce qu'il ne sera pas dans la répartition), entretien du 11/01 qui écrit le grand ménage du 24 janvier (gel le
# 10/01) : quatre tâches pour deux personnes, aucune serpillière sans aspirateur, deux tâches sans titulaire. Deuxième entretien : rien
# de plus. Puis la même chose fonction éteinte : six tâches, Chris compris. Aucun envoi.
set -e
cd "$(dirname "$0")/.."
dossier=$(mktemp -d)
chmod 700 "$dossier"
trap 'rm -rf "$dossier"' EXIT
python3 -c "import sqlite3,sys; s=sqlite3.connect('file:data/housekeeper.sqlite?mode=ro', uri=True); d=sqlite3.connect(sys.argv[1]); s.backup(d)" "$dossier/copie.sqlite"
python3 -B scripts/ancien_plan.py --db "$dossier/copie.sqlite" --du 2026-12-28 --jours 30 --sortie "$dossier/ancien.json" > /dev/null
essai() {
  timeout 300 docker run --rm --pull never --network none --user "$(id -u):$(id -g)" -e TZ=Europe/Paris -e HOUSEKEEPER_REGLES_DIR=/app/regles \
    -v "$PWD/app/src":/app/src:ro -v "$PWD/app/tools":/app/tools:ro -v "$PWD/config":/app/config:ro \
    -v "$PWD/schema":/app/schema:ro -v "$PWD/regles":/app/regles:ro -v "$dossier":/copie \
    housekeeper-ai-agent-ai-agent:latest node --no-warnings "$@"
}
tours() { # $1 = base ; liste les tours du grand ménage du 24 janvier par personne
  python3 - "$1" <<'PY'
import sqlite3, sys
db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
lignes = db.execute("""SELECT m.name, t.tache FROM tr_tours t JOIN members m ON m.id = t.titulaire_id
                       WHERE t.cle LIKE 'gm:2027-01-24:%' ORDER BY m.name, t.tache""").fetchall()
par = {}
for nom, tache in lignes:
    par.setdefault(nom, []).append(tache)
for nom in sorted(par):
    print(f"  {nom} : {', '.join(par[nom])}")
print(f"  total : {len(lignes)} tâches avec titulaire sur 6")
PY
}
echo "=== 1. bascule des tours sur la copie"
essai /app/tools/bascule.js appliquer --db /copie/copie.sqlite --ancien /copie/ancien.json | grep -E '"ecrit"'
echo "=== 2. fonctions allumées sur la copie (absences, puis grand ménage réparti)"
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" migrate --apply > /dev/null
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" set absences on --apply | grep -E '"(fonction|avant|apres)"'
python3 -B engine/fonctions_admin.py --db "$dossier/copie.sqlite" set absences_grand_menage on --apply | grep -E '"(fonction|avant|apres)"'
cp "$dossier/copie.sqlite" "$dossier/copie_eteinte.sqlite"
echo "=== 3. absence de Chris du 24 au 30 janvier 2027, déclarée le 28/12 (le texte dit qu'il n'est pas dans la répartition)"
essai /app/tools/absencesAdmin.js declarer --db /copie/copie.sqlite --par Chris --debut 2027-01-24 --fin 2027-01-30 --le 2026-12-28 | grep -E '"message"'
echo "=== 4. entretien du 11/01 : le grand ménage du 24 janvier est écrit (gel le 10/01)"
essai /app/tools/absencesAdmin.js entretien --db /copie/copie.sqlite --le 2027-01-11 | grep -E '"(erreurs|alertes)"' -A1 | head -6
tours "$dossier/copie.sqlite"
echo "=== 5. deuxième entretien le même jour : rien de plus"
essai /app/tools/absencesAdmin.js entretien --db /copie/copie.sqlite --le 2027-01-11 | grep -E '"cycles_ecrits"' -A1
tours "$dossier/copie.sqlite" | tail -1
echo "=== 6. page d'état (partie Grand ménage)"
essai /app/tools/previewSystemReport.js /copie/copie.sqlite etat | grep -i 'grand ménage du' || true
echo "=== 7. même absence, fonction grand ménage éteinte : six tâches, Chris compris"
python3 -B engine/fonctions_admin.py --db "$dossier/copie_eteinte.sqlite" set absences_grand_menage off --apply | grep -E '"(fonction|avant|apres)"'
essai /app/tools/absencesAdmin.js declarer --db /copie/copie_eteinte.sqlite --par Chris --debut 2027-01-24 --fin 2027-01-30 --le 2026-12-28 | grep -E '"message"'
essai /app/tools/absencesAdmin.js entretien --db /copie/copie_eteinte.sqlite --le 2027-01-11 > /dev/null
tours "$dossier/copie_eteinte.sqlite"
echo "copie supprimée (la vraie base n'a pas bougé)"
