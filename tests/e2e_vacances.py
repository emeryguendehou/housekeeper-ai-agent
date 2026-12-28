"""
Déroulé multi-cycles des vacances et d'une seule personne restante (E04 tranche T5), sur un INSTANTANÉ de la base (jamais
la base réelle).

Sans option : déroulé de la période (du 29/12 au 19/01 par défaut), fonctions « absences » et « vacances » allumées sur la
copie après la bascule des tours. Scénario (jours relatifs au premier jour J) :
  - J+1 : Bruno et Chris déclarent une absence de J+3 à J+5 (les tours de ces jours sont déjà posés : ceux d'Alex seul
    sont annulés), Alex déclare une absence de J+12 à J+14 ;
  - J+2 : Chris annule la sienne, Alex aussi (avant le début : les tours annulés reviennent) ;
  - J+3 : tout le monde déclare une absence de J+8 à J+9 (personne présente) ;
  - J+4 : Bruno et Chris déclarent une absence de J+12 à J+14 (Alex reste seul).
Chaque jour : déclarations et annulations du jour (outil privé de l'agent, sur la copie), entretien des tours à 10 h, les
trois préparations du planificateur jouées DEUX fois (la seconde ne change rien), puis le transport (faux envoi, conteneur
jetable --network none) toutes les 5 minutes de 10 h à 21 h, avec le pilote app/test/e2e/regroupementDay.e2e.js.

Vérifie : préparation idempotente ; aucun message privé à une personne absente ce jour-là ; aucun message de tour un jour
sans tour ; aucune veille d'un jour sans tour ; planning du dimanche sans les jours sans titulaire ; aucun tour du moteur
ouvert, raté ou compté un jour sans tour, et tout tour annulé pour les vacances tombe un jour sans tour (les autres ont été
rouverts) ; aucun deux-points ni suite de 5 chiffres ; la base source n'a pas changé.

Avec --inertie <racine de l'ancien code> (dossier avec engine/, config/, regles/, schema/, app/src et app/tools, par
exemple « git archive HEAD ») : preuve que la fonction « vacances » éteinte (sans ligne en base, ou avec la ligne éteinte que
crée la migration) ne change rien. Deux variantes jouées
avec l'ancien code puis avec le code actuel, sur la même copie : avant la bascule (production d'aujourd'hui) puis après la
bascule avec « absences » allumée et le scénario ci-dessus. La suite des envois (jour, heure, destinataire, texte), le contenu
des tables de livraison, celui des tables des tours et les aperçus des messages sur 30 jours doivent être identiques,
identifiants et horodatages de préparation masqués.

Usage (depuis le dépôt) :
    python3 -B tests/e2e_vacances.py --source data/housekeeper.sqlite [--du 2026-12-29] [--jusqu-au 2027-01-19]
        [--inertie <racine de l'ancien code>]

N'imprime ni texte de message ni numéro : seulement des noms, des clés et des compteurs.
"""

import argparse
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
from collections import Counter
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.dont_write_bytecode = True

IMAGE = "housekeeper-ai-agent-ai-agent"
TICKS = [f"{h:02d}:{m:02d}" for h in range(10, 21) for m in range(0, 60, 5)] + ["21:00"]
TABLES = ("nm_delivery", "nm_delivery_log", "ob_delivery", "ob_delivery_log")
MASQUES = {"message_id", "created_at", "updated_at", "reserved_at", "happened_at", "sent_at"}
JOURS = ["lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi", "dimanche"]
MOIS = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"]

checks = []


def check(label, ok, detail=None):
    checks.append({"check": label, "ok": bool(ok), **({"detail": detail} if detail is not None else {})})
    print(("OK    " if ok else "ÉCHEC ") + label + ("" if detail is None else f"  [{detail}]"))


def py(racine, script, *args, timeout=240):
    result = subprocess.run([sys.executable, "-B", str(Path(racine) / "engine" / script), *map(str, args)],
                            capture_output=True, text=True, timeout=timeout)
    if result.returncode != 0:
        raise SystemExit(f"Échec {script} {[str(a) for a in args[:4]]} : {result.stderr.strip()[:400]}")
    return result.stdout


def pose(racine, db, day):
    """Les trois préparations du jour, comme le planificateur."""
    py(racine, "orchestrator.py", "--db", db, "run-once", "--on", day.isoformat(), "--apply")
    py(racine, "notification_manager.py", "--db", db, "prepare-production", "--on", day.isoformat(), "--apply")
    py(racine, "obligations_admin.py", "--db", db, "prepare-obligation-messages", "--on", day.isoformat(), "--apply")


def rows(db, sql, params=()):
    conn = sqlite3.connect(db)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in conn.execute(sql, params)]
    finally:
        conn.close()


def a_la_table(conn, nom):
    return conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (nom,)).fetchone() is not None


def masque(cle, valeur):
    """Identifiants internes et horodatages de préparation masqués ; les identifiants de membre restent."""
    if cle in MASQUES or cle == "id":
        return "*"
    if cle.endswith("_id") and cle not in ("member_id", "titulaire_id", "acteur_id", "temoin_id", "auteur_id", "foyer_id"):
        return "*"
    return valeur


def tables_masquees(db, tables, ordre):
    conn = sqlite3.connect(db)
    conn.row_factory = sqlite3.Row
    try:
        sortie = {}
        for table in tables:
            if not a_la_table(conn, table):
                continue
            sortie[table] = [{k: masque(k, v) for k, v in dict(r).items()}
                             for r in conn.execute(f"SELECT * FROM {table} ORDER BY {ordre.get(table, 'delivery_key')}")]
        return json.dumps(sortie, sort_keys=True, default=str)
    finally:
        conn.close()


def livraisons(db):
    return tables_masquees(db, TABLES, {"nm_delivery_log": "1, 2", "ob_delivery_log": "1, 2"})


def tours(db):
    return tables_masquees(db, ("tr_cycles", "tr_tours", "tr_evenements"),
                           {"tr_cycles": "dimanche", "tr_tours": "cle", "tr_evenements": "cle"})


def empreinte(texte):
    return hashlib.sha256(texte.encode("utf-8")).hexdigest()[:16]


def noeud(racine, work, *args):
    """Un outil de l'agent dans un conteneur jetable, sans réseau, avec la copie montée sur /copie."""
    racine = Path(racine)
    cmd = ["docker", "run", "--rm", "--pull", "never", "--network", "none", "--user", f"{os.getuid()}:{os.getgid()}",
           "-e", "TZ=Europe/Paris", "-e", "HOUSEKEEPER_REGLES_DIR=/app/regles",
           "-v", f"{racine / 'app' / 'src'}:/app/src:ro", "-v", f"{racine / 'app' / 'tools'}:/app/tools:ro",
           "-v", f"{racine / 'config'}:/app/config:ro", "-v", f"{racine / 'schema'}:/app/schema:ro",
           "-v", f"{racine / 'regles'}:/app/regles:ro", "-v", f"{work}:/copie",
           IMAGE, "node", "--no-warnings", *args]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
    if result.returncode != 0:
        raise SystemExit(f"Échec Node {args[:2]} : {(result.stderr or result.stdout).strip()[-600:]}")
    return result.stdout


def transport(racine, work, db_name, ats):
    """Le transport avec un faux envoi, aux instants donnés."""
    racine = Path(racine)
    cmd = ["docker", "run", "--rm", "--pull", "never", "--network", "none", "--user", f"{os.getuid()}:{os.getgid()}",
           "-e", "TZ=Europe/Paris",
           "-v", f"{racine / 'app' / 'src'}:/app/src:ro", "-v", f"{ROOT / 'app' / 'test'}:/app/test:ro",
           "-v", f"{racine / 'config'}:/app/config:ro", "-v", f"{work}:/work",
           IMAGE, "node", "--no-warnings", "test/e2e/regroupementDay.e2e.js", "--db", f"/work/{db_name}", "--texte"]
    for at in ats:
        cmd += ["--at", at]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
    if result.returncode != 0:
        raise SystemExit(f"Échec du transport : {result.stderr.strip()[-600:]}")
    return json.loads([l for l in result.stdout.splitlines() if l.startswith("[")][-1])


def snapshot(source, target):
    src = sqlite3.connect(f"file:{Path(source).resolve()}?mode=ro", uri=True)
    dst = sqlite3.connect(target)
    src.backup(dst)
    src.close()
    dst.execute("UPDATE members SET whatsapp_id = '3360000000' || id || '@s.whatsapp.net' WHERE whatsapp_id IS NOT NULL")
    if dst.execute("SELECT 1 FROM sqlite_master WHERE name='hk_member_identity'").fetchone():
        dst.execute("UPDATE hk_member_identity SET lid_jid = NULL")
    dst.commit()
    dst.close()


def scenario(du):
    """Jour -> liste de (commande, personne, début, fin). Les dates sont relatives au premier jour."""
    d = lambda n: du + timedelta(days=n)  # noqa: E731
    return {
        d(1): [("declarer", "Bruno", d(3), d(5)), ("declarer", "Chris", d(3), d(5)), ("declarer", "Alex", d(12), d(14))],
        d(2): [("annuler", "Chris", None, None), ("annuler", "Alex", None, None)],
        d(3): [("declarer", "Alex", d(8), d(9)), ("declarer", "Bruno", d(8), d(9)), ("declarer", "Chris", d(8), d(9))],
        d(4): [("declarer", "Bruno", d(12), d(14)), ("declarer", "Chris", d(12), d(14))],
    }


def absences_finales(du):
    """Les absences qui restent en vigueur après les annulations : liste de (prénom, début, fin)."""
    d = lambda n: du + timedelta(days=n)  # noqa: E731
    return [("Bruno", d(3), d(5)), ("Alex", d(8), d(9)), ("Bruno", d(8), d(9)), ("Chris", d(8), d(9)),
            ("Bruno", d(12), d(14)), ("Chris", d(12), d(14))]


def presents(du, jour, membres=("Alex", "Bruno", "Chris")):
    absents = {nom for nom, debut, fin in absences_finales(du) if debut <= jour <= fin}
    return [m for m in membres if m not in absents]


def sans_tour(du, jour):
    """Aucun présent, ou un seul présent (règle « libre »)."""
    return len(presents(du, jour)) <= 1


def en_lettres(jour):
    return f"{JOURS[jour.weekday()]} {'1er' if jour.day == 1 else jour.day} {MOIS[jour.month - 1]}"


def derouler(base, work, nom, racine, jours, du, bascule, vacances):
    """bascule : bascule des tours et « absences » allumée sur la copie, scénario d'absences joué ; vacances : « vacances »
    allumée sur la copie (sinon sans ligne, l'état de la production). Retourne (db, envois)."""
    racine = Path(racine)
    db = work / f"{nom}.sqlite"
    db.write_bytes(base.read_bytes())
    db.chmod(0o666)

    if bascule:
        subprocess.run([sys.executable, "-B", str(ROOT / "scripts" / "ancien_plan.py"), "--db", str(db), "--du", du.isoformat(),
                        "--jours", "30", "--sortie", str(work / f"ancien_{nom}.json")], capture_output=True, check=True, timeout=180)
        noeud(racine, work, "/app/tools/bascule.js", "appliquer", "--db", f"/copie/{db.name}", "--ancien", f"/copie/ancien_{nom}.json")
        py(racine, "fonctions_admin.py", "--db", db, "migrate", "--apply")
        py(racine, "fonctions_admin.py", "--db", db, "set", "absences", "on", "--apply")

        if vacances:
            py(racine, "fonctions_admin.py", "--db", db, "set", "vacances", "on", "--apply")
            noeud(racine, work, "/app/tools/vacancesAdmin.js", "instantane", "--db", f"/copie/{db.name}", "--le", du.isoformat())

    plan = scenario(du) if bascule else {}
    envois = []

    for jour in jours:
        for commande, qui, debut, fin in plan.get(jour, []):
            args = ["/app/tools/absencesAdmin.js", commande, "--db", f"/copie/{db.name}", "--par", qui, "--le", jour.isoformat()]

            if commande == "declarer":
                args += ["--debut", debut.isoformat(), "--fin", fin.isoformat()]

            sortie = noeud(racine, work, *args)
            check(f"{nom} {jour} {commande} {qui}", '"saved": true' in sortie or '"cancelled": true' in sortie)

        if bascule:
            sortie = json.loads(noeud(racine, work, "/app/tools/absencesAdmin.js", "entretien", "--db", f"/copie/{db.name}", "--le", jour.isoformat()))
            check(f"{nom} {jour} entretien sans erreur", sortie["resultat"]["erreurs"] == [], sortie["resultat"]["erreurs"] or None)

        pose(racine, db, jour)
        apres_un = livraisons(db)
        pose(racine, db, jour)
        check(f"{nom} {jour} préparation rejouée : aucune modification", livraisons(db) == apres_un)

        rapport = transport(racine, work, db.name, [f"{jour.isoformat()}T{t}:00+01:00" for t in TICKS])
        for etape in rapport:
            for envoi in etape["sends"]:
                envois.append({"jour": jour.isoformat(), "at": etape["at"], **envoi})

    return db, envois


# ------------------------------------------------------------------ preuve d'inertie


def inertie(source, jours, du, ancien):
    ancien = Path(ancien).resolve()

    with tempfile.TemporaryDirectory(prefix="hk_inertie_vac_") as tmp:
        work = Path(tmp)
        work.chmod(0o777)
        base = work / "base.sqlite"
        snapshot(source, base)

        for variante, bascule in (("avant la bascule", False), ("après la bascule, absences allumée", True)):
            a_db, a_envois = derouler(base, work, f"ancien_{int(bascule)}", ancien, jours, du, bascule, vacances=False)
            n_db, n_envois = derouler(base, work, f"actuel_{int(bascule)}", ROOT, jours, du, bascule, vacances=False)
            suite = lambda envois: [(e["jour"], e["at"], e["to"], empreinte(e["texte"])) for e in envois]  # noqa: E731
            check(f"{variante}, fonction éteinte : la suite des envois est identique (jour, heure, destinataire, texte)",
                  suite(a_envois) == suite(n_envois), [len(a_envois), len(n_envois)])
            check(f"{variante}, fonction éteinte : le contenu des tables de livraison est identique",
                  livraisons(a_db) == livraisons(n_db), empreinte(livraisons(n_db)))
            check(f"{variante}, fonction éteinte : le contenu des tables des tours est identique",
                  tours(a_db) == tours(n_db), empreinte(tours(n_db)))

            apercus = [py(r, "obligations_admin.py", "--db", d, "preview-obligation-messages", "--on", jours[0].isoformat(),
                          "--days", "30") for r, d in ((ancien, a_db), (ROOT, n_db))]
            check(f"{variante}, fonction éteinte : les aperçus des messages sur 30 jours sont identiques octet pour octet",
                  apercus[0] == apercus[1], len(apercus[1]))

            conn = sqlite3.connect(n_db)
            sautes = conn.execute("SELECT COUNT(*) FROM tr_cycles_sautes").fetchone()[0] if a_la_table(conn, "tr_cycles_sautes") else 0
            allumee = conn.execute("SELECT COUNT(*) FROM sw_fonctions WHERE nom = 'vacances' AND allumee = 1").fetchone()[0] if a_la_table(conn, "sw_fonctions") else 0
            conn.close()
            check(f"{variante} : « vacances » n'est pas allumée (sans ligne avant la migration, ligne éteinte après), aucun cycle sauté",
                  allumee == 0 and sautes == 0, [allumee, sautes])
            check(f"{variante} : aucune livraison écartée pour « absent » ni « vacances »",
                  not rows(n_db, "SELECT 1 FROM ob_delivery WHERE status_reason IN ('absent', 'vacances')"))
            print(f"   {variante} : {len(a_envois)} messages envoyés avec l'ancien code, {len(n_envois)} avec le code actuel, {len(jours)} jours")


# ------------------------------------------------------------------ déroulé fonction allumée


def deroulement(source, jours, du, envois_vers=None):
    with tempfile.TemporaryDirectory(prefix="hk_e2e_vac_") as tmp:
        work = Path(tmp)
        work.chmod(0o777)
        base = work / "base.sqlite"
        snapshot(source, base)
        db, envois = derouler(base, work, "B", ROOT, jours, du, bascule=True, vacances=True)

        if envois_vers:
            Path(envois_vers).write_text(json.dumps([{k: e[k] for k in ("jour", "at", "to", "texte")} for e in envois], ensure_ascii=False, indent=1))

        sans = [j for j in jours if sans_tour(du, j)]
        print(f"   jours sans tour du scénario : {', '.join(j.isoformat() for j in sans)}")
        check("le scénario contient des jours sans tour (personne présente, ou une seule personne)", len(sans) >= 5, len(sans))

        absents = {(n, d) for n, d0, d1 in absences_finales(du) for d in (d0 + timedelta(days=i) for i in range((d1 - d0).days + 1))}
        a_tort = [(e["jour"], e["to"]) for e in envois if e["to"] != "groupe" and (e["to"], date.fromisoformat(e["jour"])) in absents]
        check("aucun message privé à une personne absente ce jour-là", not a_tort, a_tort[:3] or None)

        # Le grand ménage n'est pas un tour d'un jour : la répartition et le rappel d'un cycle en cours partent à la personne
        # seule comme à tout présent, on les écarte du contrôle et on les compte.
        du_grand_menage = [e for e in envois if "grand ménage" in e["texte"]]
        un_jour_sans_tour = [(e["jour"], e["to"]) for e in envois
                             if e["to"] != "groupe" and "grand ménage" not in e["texte"] and sans_tour(du, date.fromisoformat(e["jour"]))]
        check("aucun message privé un jour sans tour (rappel, relance, retard, initiative), hors grand ménage", not un_jour_sans_tour,
              un_jour_sans_tour[:3] or None)
        print(f"   messages du grand ménage envoyés à la personne seule un jour sans tour : "
              f"{sum(1 for e in du_grand_menage if e['to'] != 'groupe' and sans_tour(du, date.fromisoformat(e['jour'])))}")

        veilles = []
        for e in envois:
            veille = date.fromisoformat(e["jour"]) + timedelta(days=1)
            if e["to"] != "groupe" and sans_tour(du, veille) and f"demain {en_lettres(veille)}" in e["texte"]:
                veilles.append((e["jour"], e["to"]))
        check("aucune veille annoncée pour un jour sans tour", not veilles, veilles[:3] or None)

        plannings = rows(db, "SELECT delivery_day, state_ref, status FROM ob_delivery WHERE kind = 'weekly_planning'"
                             " AND status IN ('planned', 'reserved', 'sent')")
        faux = []
        avec_vides = 0
        for p in plannings:
            dimanche = date.fromisoformat(p["delivery_day"])
            attendu = [("" if sans_tour(du, dimanche + timedelta(days=i + 1)) else "x") for i in range(7)]
            observe = [("" if n == "" else "x") for n in p["state_ref"].split(",")]
            avec_vides += "" in observe
            if attendu != observe:
                faux.append((p["delivery_day"], observe))
        check("chaque planning du dimanche laisse vides exactement les jours sans titulaire", not faux and bool(plannings), faux[:2] or len(plannings))
        check("au moins deux plannings omettent des jours sans titulaire", avec_vides >= 2, avec_vides)

        ouverts = [t for t in rows(db, "SELECT cle, jour, etat FROM tr_tours WHERE genre = 'quotidien' AND origine = 'moteur'")
                   if sans_tour(du, date.fromisoformat(t["jour"])) and t["etat"] != "annulé"]
        check("aucun tour du quotidien du moteur n'est ouvert, raté ni compté un jour sans tour", not ouverts, ouverts[:3] or None)

        # Un tour est annulé parce que son jour est sans tour (annulation dès que l'absence est connue), ou, pour l'aspirateur
        # (équilibre) resté ouvert dans sa marge, le jour sans tour où il tombe : on contrôle les deux jours.
        annules = rows(db, "SELECT t.cle, t.jour, t.etat, e.le FROM tr_tours t JOIN tr_evenements e ON e.tour_id = t.id"
                           " WHERE e.cle LIKE 'vacances:%'")
        a_tort = [t for t in annules if t["etat"] == "annulé" and not sans_tour(du, date.fromisoformat(t["jour"]))
                  and not sans_tour(du, date.fromisoformat(t["le"][:10]))]
        check("des tours ont été annulés pour les vacances", len(annules) > 0, len(annules))
        check("l'absence annulée avant son début a rouvert les tours annulés", rows(db, "SELECT COUNT(*) AS n FROM tr_evenements WHERE cle LIKE 'vacances-retour:%'")[0]["n"] > 0)
        check("tout tour encore annulé pour les vacances est tombé un jour sans tour (les autres ont été rouverts)", not a_tort, a_tort[:3] or None)

        retours = rows(db, "SELECT COUNT(*) AS n FROM tr_evenements WHERE cle LIKE 'vacances-retour:%'")[0]["n"]
        print(f"   tours rouverts après une annulation d'absence : {retours}")

        check("aucun deux-points ni suite de 5 chiffres dans les messages", all(not e["colon"] and not e["long_digits"] for e in envois))
        ecartes = rows(db, "SELECT status_reason AS motif, COUNT(*) AS n FROM ob_delivery WHERE status IN ('skipped', 'expired')"
                           " AND status_reason IN ('absent', 'vacances') GROUP BY status_reason")
        print(f"   livraisons écartées par motif : {ecartes}")
        par_jour = Counter(e["jour"] for e in envois if e["to"] != "groupe")
        print(f"   messages privés envoyés : {sum(par_jour.values())} sur {len(par_jour)} jours")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--du", type=date.fromisoformat, default=date(2026, 12, 29))
    parser.add_argument("--jusqu-au", dest="jusqu_au", type=date.fromisoformat, default=date(2027, 1, 19))
    parser.add_argument("--inertie", type=Path, default=None, help="racine de l'ancien code")
    parser.add_argument("--envois", type=Path, default=None, help="écrit les envois (jour, heure, prénom, texte) dans ce fichier, pour les relire")
    args = parser.parse_args()

    source = args.source.resolve()
    avant = hashlib.sha256(source.read_bytes()).hexdigest()[:16]
    jours = [args.du + timedelta(days=i) for i in range((args.jusqu_au - args.du).days + 1)]

    if args.inertie:
        inertie(source, jours, args.du, args.inertie)
    else:
        deroulement(source, jours, args.du, args.envois)

    apres = hashlib.sha256(source.read_bytes()).hexdigest()[:16]
    check("la base source n'a pas changé", avant == apres)
    echecs = [c for c in checks if not c["ok"]]
    print(f"\n{len(checks) - len(echecs)} contrôles réussis, {len(echecs)} échec(s).")
    return 1 if echecs else 0


if __name__ == "__main__":
    sys.exit(main())
