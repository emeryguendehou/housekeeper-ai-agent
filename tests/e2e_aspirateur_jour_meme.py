"""
Déroulé multi-cycles de l'aspirateur le jour même (E02 story 2.7), sur un
INSTANTANÉ de la base (jamais la base réelle).

Deux déroulés de la même période, depuis la même copie :
  - A : fonction « aspirateur_jour_meme » éteinte (le comportement d'avant) ;
  - B : fonction allumée sur la copie seulement.
Pour chaque jour : orchestrator run-once --apply, prepare-production --apply
et prepare-obligation-messages --apply lancés DEUX fois (la seconde ne change
rien), puis le transport (faux envoi, conteneur jetable --network none) toutes
les 5 minutes de 10:00 à 21:00, avec le pilote app/test/e2e/regroupementDay.e2e.js.

Vérifie : préparation idempotente ; A n'envoie ni relance ni rappel de partiel ;
B envoie au plus trois messages d'aspirateur par personne et par jour, jamais le
lendemain du premier message d'un tour ; les messages des autres sujets sont les
mêmes dans A et B ; aucun deux-points ni suite de 5 chiffres ; la base source
n'a pas changé. Le passage partiel suppose la bascule des tours : il est prouvé
par app/test/e02AspirateurJourMeme.test.js, pas ici.

Avec --inertie <dossier src de l'ancien code> : preuve que la fonction sans
ligne en base ne change rien. Le même déroulé est joué avec l'ANCIEN code
(dossier donné, par exemple « git archive 73ac4d8 app/src ») puis avec le code
actuel, fonction « aspirateur_jour_meme » SANS ligne dans les deux. Les suites
d'envois (jour, heure, destinataire, texte) et l'état final des tables doivent
être identiques, identifiants et horodatages de préparation masqués.

Usage (depuis le dépôt) :
    python3 -B tests/e2e_aspirateur_jour_meme.py --source data/housekeeper.sqlite
        [--du 2026-12-28] [--jusqu-au 2027-01-24] [--inertie <dossier src>]

N'imprime ni texte de message ni numéro : seulement des noms, des clés et des
compteurs.
"""

import argparse
import hashlib
import json
import sqlite3
import subprocess
import sys
import tempfile
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
sys.dont_write_bytecode = True

IMAGE = "housekeeper-ai-agent-ai-agent"
TICKS = [f"{h:02d}:{m:02d}" for h in range(10, 21) for m in range(0, 60, 5)] + ["21:00"]
TABLES = ("nm_delivery", "nm_delivery_log", "ob_delivery", "ob_delivery_log")
MARQUE = "spirateur d'entretien"

checks = []


def check(label, ok, detail=None):
    checks.append({"check": label, "ok": bool(ok), **({"detail": detail} if detail is not None else {})})
    print(("OK    " if ok else "ÉCHEC ") + label + ("" if detail is None else f"  [{detail}]"))


def py(*args, timeout=180):
    result = subprocess.run([sys.executable, "-B", *map(str, args)], capture_output=True, text=True, timeout=timeout)
    if result.returncode != 0:
        raise SystemExit(f"Échec {[str(a) for a in args[:4]]} : {result.stderr.strip()[:400]}")
    return result.stdout


def pose(db, day):
    """Les trois préparations du jour, comme le planificateur."""
    py(ENGINE / "orchestrator.py", "--db", db, "run-once", "--on", day.isoformat(), "--apply")
    py(ENGINE / "notification_manager.py", "--db", db, "prepare-production", "--on", day.isoformat(), "--apply")
    py(ENGINE / "obligations_admin.py", "--db", db, "prepare-obligation-messages", "--on", day.isoformat(), "--apply")


def empreinte(db):
    conn = sqlite3.connect(db)
    try:
        sortie = {}
        for table in TABLES:
            if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
                sortie[table] = hashlib.sha256(repr(conn.execute(f"SELECT * FROM {table} ORDER BY 1, 2").fetchall()).encode()).hexdigest()[:16]
        return sortie
    finally:
        conn.close()


def rows(db, sql, params=()):
    conn = sqlite3.connect(db)
    conn.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in conn.execute(sql, params)]
    finally:
        conn.close()


def docker(work, db_name, ats, src=None):
    cmd = ["docker", "run", "--rm", "--pull", "never", "--network", "none", "-e", "TZ=Europe/Paris",
           "-v", f"{src or ROOT / 'app' / 'src'}:/app/src:ro", "-v", f"{ROOT / 'app' / 'test'}:/app/test:ro",
           "-v", f"{ROOT / 'config'}:/app/config:ro", "-v", f"{work}:/work",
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


def derouler(base, work, nom, jours, allumee, src=None, sans_ligne=False):
    """allumee : True (fonction allumée) ou False (éteinte, ligne créée par migrate) ;
    sans_ligne : aucune migration, la fonction n'a pas de ligne (état de la production)."""
    db = work / f"{nom}.sqlite"
    db.write_bytes(base.read_bytes())
    db.chmod(0o666)
    if not sans_ligne:
        py(ENGINE / "fonctions_admin.py", "--db", db, "migrate", "--apply")
        if allumee:
            py(ENGINE / "fonctions_admin.py", "--db", db, "set", "aspirateur_jour_meme", "on", "--apply")

    envois = []
    for jour in jours:
        pose(db, jour)
        apres_un = empreinte(db)
        pose(db, jour)
        check(f"{nom} {jour} préparation rejouée : aucune modification", empreinte(db) == apres_un)

        rapport = docker(work, db.name, [f"{jour.isoformat()}T{t}:00+01:00" for t in TICKS], src=src)
        for etape in rapport:
            for envoi in etape["sends"]:
                envois.append({"jour": jour.isoformat(), "at": etape["at"], **envoi})

    return db, envois


MASQUES = {"message_id", "created_at", "updated_at", "reserved_at", "happened_at"}


def tables_masquees(db):
    """Contenu des tables de livraison, identifiants de message et horodatages de préparation masqués."""
    conn = sqlite3.connect(db)
    conn.row_factory = sqlite3.Row
    try:
        sortie = {}
        for table in TABLES:
            if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone():
                continue
            sortie[table] = [
                {k: ("*" if k in MASQUES or k == "id" else v) for k, v in dict(r).items()}
                for r in conn.execute(f"SELECT * FROM {table} ORDER BY delivery_key, 1")
            ]
        return json.dumps(sortie, sort_keys=True, default=str)
    finally:
        conn.close()


def empreinte_texte(envoi):
    return hashlib.sha256(envoi["texte"].encode("utf-8")).hexdigest()[:16]


def inertie(source, jours, ancien):
    with tempfile.TemporaryDirectory(prefix="hk_inertie_") as tmp:
        work = Path(tmp)
        work.chmod(0o777)
        base = work / "base.sqlite"
        snapshot(source, base)
        db_a, envois_a = derouler(base, work, "ancien", jours, False, src=Path(ancien).resolve(), sans_ligne=True)
        db_b, envois_b = derouler(base, work, "actuel", jours, False, sans_ligne=True)
        suite = lambda envois: [(e["jour"], e["at"], e["to"], empreinte_texte(e)) for e in envois]  # noqa: E731
        check("fonction sans ligne : la suite des envois est identique (jour, heure, destinataire, texte)",
              suite(envois_a) == suite(envois_b), [len(envois_a), len(envois_b)])
        check("fonction sans ligne : l'état final des tables est identique (identifiants et horodatages de préparation masqués)",
              tables_masquees(db_a) == tables_masquees(db_b),
              hashlib.sha256(tables_masquees(db_b).encode()).hexdigest()[:16])
        check("fonction sans ligne : aucune relance ni rappel de partiel dans les tables",
              not rows(db_b, "SELECT 1 FROM ob_delivery WHERE kind IN ('turn_relance', 'turn_partial')"))
        print(f"   {len(envois_a)} messages envoyés avec l'ancien code, {len(envois_b)} avec le code actuel, {len(jours)} jours")


def etat_final(db):
    sortie = {}
    for table in ("nm_delivery", "ob_delivery"):
        for ligne in rows(db, f"SELECT delivery_key, status, status_reason FROM {table}"):
            sortie[ligne["delivery_key"]] = (ligne["status"], ligne["status_reason"])
    return sortie


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--du", type=date.fromisoformat, default=date(2026, 12, 28))
    parser.add_argument("--jusqu-au", dest="jusqu_au", type=date.fromisoformat, default=date(2027, 1, 24))
    parser.add_argument("--inertie", type=Path, default=None, help="dossier src de l'ancien code")
    args = parser.parse_args()

    source = args.source.resolve()
    avant = hashlib.sha256(source.read_bytes()).hexdigest()[:16]
    jours = [args.du + timedelta(days=i) for i in range((args.jusqu_au - args.du).days + 1)]

    if args.inertie:
        inertie(source, jours, args.inertie)
        apres = hashlib.sha256(source.read_bytes()).hexdigest()[:16]
        check("la base source n'a pas changé", avant == apres)
        echecs = [c for c in checks if not c["ok"]]
        print(f"\n{len(checks) - len(echecs)} contrôles réussis, {len(echecs)} échec(s).")
        return 1 if echecs else 0

    with tempfile.TemporaryDirectory(prefix="hk_e2e_jm_") as tmp:
        work = Path(tmp)
        work.chmod(0o777)
        base = work / "base.sqlite"
        snapshot(source, base)

        db_a, envois_a = derouler(base, work, "A", jours, allumee=False)
        db_b, envois_b = derouler(base, work, "B", jours, allumee=True)

        asp_a = [e for e in envois_a if MARQUE in e["texte"]]
        asp_b = [e for e in envois_b if MARQUE in e["texte"]]
        
        etat_a, etat_b = etat_final(db_a), etat_final(db_b)
        nouvelles = sorted(k for k in etat_b if k not in etat_a)

        check("A : aucune relance ni rappel de partiel (fonction éteinte)",
              not rows(db_a, "SELECT 1 FROM ob_delivery WHERE kind IN ('turn_relance', 'turn_partial')"))
        check("B : toutes les lignes nouvelles sont des relances de l'aspirateur du jour",
              all(k.startswith("ob:vacuum_regular:relance:") for k in nouvelles), nouvelles[:3] or None)
        check("B : au moins une relance préparée", bool(nouvelles), len(nouvelles))
        # Les autres sujets sont les mêmes (jour, destinataire, texte). Leur heure peut bouger de dix minutes, jamais
        # davantage : l'écart minimal entre deux messages à une même personne (dix minutes) compte les messages
        # d'aspirateur. Le message final du lendemain supprimé ne l'occupe plus (le message part plus tôt) et une
        # relance du jour l'occupe (le message part plus tard, seulement s'il suit de moins de dix minutes une relance).
        def cles(envois):
            return Counter((e["jour"], e["to"], empreinte_texte(e)) for e in envois if MARQUE not in e["texte"])

        check("les messages des autres sujets sont les mêmes dans A et B (jour, destinataire, texte)",
              cles(envois_a) == cles(envois_b), [sum(cles(envois_a).values()), sum(cles(envois_b).values())])
        heure_a = {(e["jour"], e["to"], empreinte_texte(e)): e["at"] for e in envois_a if MARQUE not in e["texte"]}
        heure_b = {(e["jour"], e["to"], empreinte_texte(e)): e["at"] for e in envois_b if MARQUE not in e["texte"]}
        asp_b_heures = defaultdict(list)
        for e in asp_b:
            asp_b_heures[(e["jour"], e["to"])].append(datetime.fromisoformat(e["at"]))
        inexpliques = []
        for cle, at_b in heure_b.items():
            if cle not in heure_a or at_b <= heure_a[cle]:
                continue
            instant = datetime.fromisoformat(at_b)
            retard = (instant - datetime.fromisoformat(heure_a[cle])).total_seconds() / 60
            suit_une_relance = any(0 < (instant - h).total_seconds() / 60 <= 10 for h in asp_b_heures[cle[:2]])
            if retard > 10 or not suit_une_relance:
                inexpliques.append((cle[:2], round(retard)))
        check("aucun message des autres sujets ne part plus tard dans B que dans A, sauf de dix minutes derrière une relance du jour",
              not inexpliques, inexpliques[:3] or None)
        retardes = [k for k in heure_a if k in heure_b and heure_b[k] > heure_a[k]]
        print(f"   {len(retardes)} message(s) des autres sujets partent dix minutes plus tard dans B derrière une relance du jour")
        avances = [k for k in heure_a if k in heure_b and heure_b[k] < heure_a[k]]
        print(f"   {len(avances)} message(s) des autres sujets partent plus tôt dans B (le message final d'aspirateur n'occupe plus l'écart de dix minutes)")
        ecarts = sorted(k for k in etat_a if etat_a[k] != etat_b.get(k) and not k.startswith("ob:vacuum_regular:nudge:"))
        check("aucun statut différent hors messages d'aspirateur", not ecarts, ecarts[:4] or None)

        par_jour = defaultdict(list)
        for e in asp_b:
            par_jour[(e["jour"], e["to"])].append(e["at"][11:16])
        trop = [(cle, heures) for cle, heures in par_jour.items() if len(heures) > 3]
        check("B : au plus trois messages d'aspirateur par personne et par jour", not trop, trop[:2] or None)
        check("B : au moins une personne reçoit trois messages d'aspirateur le même jour",
              any(len(heures) == 3 for heures in par_jour.values()), Counter(len(h) for h in par_jour.values()))

        # Jamais le lendemain du premier message d'un tour : une personne qui reçoit l'aspirateur un jour n'en reçoit
        # pas le jour suivant (cadence de 3 jours entre deux tours).
        lendemains = [(j, p) for (j, p) in par_jour if (date.fromisoformat(j) + timedelta(days=1)).isoformat() in {k[0] for k in par_jour if k[1] == p}]
        check("B : jamais de message d'aspirateur le lendemain d'un message d'aspirateur", not lendemains, lendemains[:3] or None)

        par_jour_a = defaultdict(list)
        for e in asp_a:
            par_jour_a[(e["jour"], e["to"])].append(e["at"][11:16])
        check("A : un message d'aspirateur par jour au plus (comme avant)", all(len(h) == 1 for h in par_jour_a.values()),
              Counter(len(h) for h in par_jour_a.values()))
        check("aucun deux-points ni suite de 5 chiffres dans les messages",
              all(not e["colon"] and not e["long_digits"] for e in envois_a + envois_b))

        ecart_ok = True
        for heures in par_jour.values():
            for rang in range(1, len(heures)):
                if heures[rang] <= heures[rang - 1]:
                    ecart_ok = False
        check("B : les messages d'une même journée sont dans l'ordre des heures", ecart_ok)

        skips = [k for k, v in etat_b.items() if v[1] == "relances_du_jour"]
        print(f"   messages d'aspirateur : A {len(asp_a)}, B {len(asp_b)} ; relances préparées dans B : {len(nouvelles)} ; "
              f"messages finaux du lendemain écartés dans B : {len(skips)}")
        for (jour, qui), heures in sorted(par_jour.items())[:6]:
            print(f"   B {jour} pour {qui} : {', '.join(heures)}")

    apres = hashlib.sha256(source.read_bytes()).hexdigest()[:16]
    check("la base source n'a pas changé", avant == apres)
    echecs = [c for c in checks if not c["ok"]]
    print(f"\n{len(checks) - len(echecs)} contrôles réussis, {len(echecs)} échec(s).")
    return 1 if echecs else 0


if __name__ == "__main__":
    sys.exit(main())
