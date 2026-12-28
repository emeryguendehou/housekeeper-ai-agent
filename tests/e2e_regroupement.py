"""
Déroulé multi-cycles du regroupement des messages (E02 story 2.6), sur un
INSTANTANÉ de la base (jamais la base réelle).

Deux déroulés de la même période, depuis la même copie :
  - A : fonction « regroupement » éteinte (le comportement d'avant) ;
  - B : fonction allumée sur la copie seulement.
Pour chaque jour : orchestrator run-once --apply, prepare-production --apply
et prepare-obligation-messages --apply lancés DEUX fois (la seconde ne change
rien), puis le transport (faux envoi, conteneur jetable --network none) toutes
les 5 minutes de 10:00 à 21:00.

Une ligne « lignes » à 0 est un message qui n'a pas de ligne dans nm_delivery ni ob_delivery (annonce des
tâches faites, bilan) : il n'est jamais regroupé.

Vérifie : préparation idempotente, mêmes lignes envoyées dans A et B (aucune
perte, aucune ligne expirée en plus), moins de messages dans B, un message
regroupé n'a qu'un destinataire et un moment, aucun deux-points ni suite de 5
chiffres, et le contrôle scripts/hk_controle_regroupement.py sur la copie B.

Avec --inertie <dossier src de l'ancien code> : preuve que la fonction sans
ligne en base ne change rien. Le même déroulé est joué avec l'ANCIEN code
(dossier donné, par exemple « git archive <commit> app/src ») puis avec le code
actuel, fonction « regroupement » SANS ligne dans les deux. Les suites d'envois
(jour, heure, destinataire, texte) et l'état final des tables doivent être
identiques, identifiants et horodatages de préparation masqués.

Usage (depuis le dépôt) :
    python3 -B tests/e2e_regroupement.py --source data/housekeeper.sqlite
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
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
sys.dont_write_bytecode = True

IMAGE = "housekeeper-ai-agent-ai-agent"
TICKS = [f"{h:02d}:{m:02d}" for h in range(10, 21) for m in range(0, 60, 5)] + ["21:00"]
TABLES = ("nm_delivery", "nm_delivery_log", "ob_delivery", "ob_delivery_log")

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


def docker(work, db_name, ats, src=None, texte=False):
    cmd = ["docker", "run", "--rm", "--pull", "never", "--network", "none", "-e", "TZ=Europe/Paris",
           "-v", f"{src or ROOT / 'app' / 'src'}:/app/src:ro", "-v", f"{ROOT / 'app' / 'test'}:/app/test:ro",
           "-v", f"{ROOT / 'config'}:/app/config:ro", "-v", f"{work}:/work",
           IMAGE, "node", "--no-warnings", "test/e2e/regroupementDay.e2e.js", "--db", f"/work/{db_name}"]
    if texte:
        cmd.append("--texte")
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


def derouler(base, work, nom, jours, regroupement, src=None, sans_ligne=False):
    """regroupement : True (allumée) ou False (éteinte, ligne créée par migrate) ;
    sans_ligne : aucune migration, la fonction n'a pas de ligne (état de la production)."""
    db = work / f"{nom}.sqlite"
    db.write_bytes(base.read_bytes())
    db.chmod(0o666)
    if not sans_ligne:
        py(ENGINE / "fonctions_admin.py", "--db", db, "migrate", "--apply")
        if regroupement:
            py(ENGINE / "fonctions_admin.py", "--db", db, "set", "regroupement", "on", "--apply")

    envois = []
    for jour in jours:
        pose(db, jour)
        apres_un = empreinte(db)
        pose(db, jour)
        check(f"{nom} {jour} préparation rejouée : aucune modification", empreinte(db) == apres_un)

        rapport = docker(work, db.name, [f"{jour.isoformat()}T{t}:00+01:00" for t in TICKS], src=src, texte=sans_ligne)
        for etape in rapport:
            for envoi in etape["sends"]:
                if "texte" in envoi:
                    envoi["texte"] = hashlib.sha256(envoi["texte"].encode("utf-8")).hexdigest()[:16]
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


def inertie(source, jours, ancien):
    with tempfile.TemporaryDirectory(prefix="hk_inertie_") as tmp:
        work = Path(tmp)
        work.chmod(0o777)
        base = work / "base.sqlite"
        snapshot(source, base)
        db_a, envois_a = derouler(base, work, "ancien", jours, False, src=Path(ancien).resolve(), sans_ligne=True)
        db_b, envois_b = derouler(base, work, "actuel", jours, False, sans_ligne=True)
        suite = lambda envois: [(e["jour"], e["at"], e["to"], e["texte"]) for e in envois]  # noqa: E731
        check("fonction sans ligne : la suite des envois est identique (jour, heure, destinataire, texte)",
              suite(envois_a) == suite(envois_b), [len(envois_a), len(envois_b)])
        check("fonction sans ligne : aucun message regroupé", all(e["lignes"] <= 1 for e in envois_b))
        check("fonction sans ligne : l'état final des tables est identique (identifiants et horodatages de préparation masqués)",
              tables_masquees(db_a) == tables_masquees(db_b),
              hashlib.sha256(tables_masquees(db_b).encode()).hexdigest()[:16])
        check("fonction sans ligne : le résumé du transport n'a pas de clé regroupement",
              all("regroupement" not in str(e) for e in envois_b))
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

    with tempfile.TemporaryDirectory(prefix="hk_e2e_reg_") as tmp:
        work = Path(tmp)
        work.chmod(0o777)
        base = work / "base.sqlite"
        snapshot(source, base)

        db_a, envois_a = derouler(base, work, "A", jours, regroupement=False)
        db_b, envois_b = derouler(base, work, "B", jours, regroupement=True)

        etat_a, etat_b = etat_final(db_a), etat_final(db_b)
        envoyees_a = {k for k, v in etat_a.items() if v[0] == "sent"}
        envoyees_b = {k for k, v in etat_b.items() if v[0] == "sent"}

        check("mêmes livraisons dans les deux déroulés", set(etat_a) == set(etat_b), [len(etat_a), len(etat_b)])
        check("mêmes livraisons envoyées (aucune perte, aucune de plus)", envoyees_a == envoyees_b,
              [len(envoyees_a), len(envoyees_b), sorted(envoyees_a ^ envoyees_b)[:4]])
        ecarts = sorted(k for k in etat_a if etat_a[k] != etat_b[k])
        check("aucun statut différent entre A et B", not ecarts, ecarts[:4] or None)
        check("aucune ligne ambiguë ni expirée en plus dans B",
              Counter(v[0] for v in etat_b.values()).get("ambiguous", 0) == Counter(v[0] for v in etat_a.values()).get("ambiguous", 0)
              and Counter(v[0] for v in etat_b.values()).get("expired", 0) == Counter(v[0] for v in etat_a.values()).get("expired", 0),
              [dict(Counter(v[0] for v in etat_a.values())), dict(Counter(v[0] for v in etat_b.values()))])

        check("A : aucun message regroupé (fonction éteinte)", all(e["lignes"] <= 1 for e in envois_a),
              Counter(e["lignes"] for e in envois_a))
        regroupes = [e for e in envois_b if e["lignes"] > 1]
        check("B : au moins un message regroupé", bool(regroupes), len(regroupes))
        check("B : moins de messages que A", len(envois_b) < len(envois_a), [len(envois_a), len(envois_b)])
        check("aucun deux-points ni suite de 5 chiffres dans les messages",
              all(not e["colon"] and not e["long_digits"] for e in envois_a + envois_b))

        par_jour = defaultdict(Counter)
        for e in envois_b:
            par_jour[(e["jour"], e["to"])][e["message"]] += 1
        plafonds = [(cle, len(msgs)) for cle, msgs in par_jour.items() if cle[1] != "groupe" and len(msgs) > 3]
        check("B : au plus 3 messages par personne et par jour", not plafonds, plafonds[:3] or None)

        controle = subprocess.run([sys.executable, "-B", str(ROOT / "scripts" / "hk_controle_regroupement.py"), "--db", str(db_b),
                                   "--format", "json"], capture_output=True, text=True)
        check("hk_controle_regroupement sur la copie B : conforme", controle.returncode == 0, controle.stdout[-300:] if controle.returncode else None)

        print(f"   messages envoyés : A {len(envois_a)}, B {len(envois_b)} ; messages regroupés dans B : {len(regroupes)}")
        for e in regroupes[:6]:
            print(f"   regroupé {e['jour']} {e['at'][11:16]} pour {e['to']} ({e['lignes']} sujets)")

    apres = hashlib.sha256(source.read_bytes()).hexdigest()[:16]
    check("la base source n'a pas changé", avant == apres)
    echecs = [c for c in checks if not c["ok"]]
    print(f"\n{len(checks) - len(echecs)} contrôles réussis, {len(echecs)} échec(s).")
    return 1 if echecs else 0


if __name__ == "__main__":
    sys.exit(main())
