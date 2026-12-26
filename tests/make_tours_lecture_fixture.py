#!/usr/bin/env python3
"""
Génère la fixture de lecture des tours après la bascule (E01, story 1.3) :
  tests/fixtures/tours_lecture_cas.json
    des lignes tr_* synthétiques (un cycle du grand ménage de six tours dont un
    fait, un annulé puis refait, un remplacé, un partiel et un annulé ; un cycle
    à échéance avancée ; des tours quotidiens faits, annulés, échangés), les
    anciennes lignes que les vues doivent masquer, et le résultat attendu de
    chacune des sept vues de config/tours_lecture.sql.

Le même fichier sert au test Python (tests/test_tours_lecture.py) et au test
Node (app/test) : les deux lisent les mêmes lignes et doivent rendre les mêmes
résultats. Les valeurs attendues sont calculées ici avec engine/tours_lecture.py ;
le test Python régénère et compare, il vérifie en plus à la main les valeurs
importantes (échéance, crédit, décalage des identifiants).

Aucune donnée réelle, aucune base réelle.
Usage : make_tours_lecture_fixture.py [<dépôt> [<dossier de sortie>]]
"""

import json
import sqlite3
import sys

from pathlib import Path


VUES = (
    "tm_tasks",
    "tm_events",
    "ob_events",
    "ob_event_voids",
    "ob_calendar_overrides",
    "hk_completion_reversals",
    "tg_cycle_overrides",
)

ORDRE = {
    "tm_tasks": "id",
    "tm_events": "id",
    "ob_events": "id",
    "ob_event_voids": "event_id",
    "ob_calendar_overrides": "id",
    "hk_completion_reversals": "id",
    "tg_cycle_overrides": "cycle_sunday",
}

# Insertion dans l'ordre des dépendances.
TABLES = (
    "members",
    "tm_tasks",
    "ob_events",
    "ob_event_voids",
    "tr_cycles",
    "tr_tours",
    "tr_evenements",
)

FIGE_C1 = "2026-12-06T10:00:00+01:00"
FIGE_C2 = "2026-12-20T10:00:00+01:00"


def tour(id_, cle, tache, genre, cycle, jour, titulaire, etat, **extra):
    ligne = {
        "id": id_, "cle": cle, "foyer_id": 1, "tache": tache, "genre": genre,
        "cycle_id": cycle, "jour": jour, "titulaire_id": titulaire,
        "auteur_id": None, "etat": etat, "lie_a_tour_id": None,
        "snapshot_id": None, "origine": "moteur",
    }
    ligne.update(extra)
    return ligne


def evenement(id_, tour_id, action, acteur, le, cle, temoin=None, source="group", motif=None):
    return {
        "id": id_, "foyer_id": 1, "tour_id": tour_id, "cycle_id": None,
        "action": action, "acteur_id": acteur, "temoin_id": temoin, "le": le,
        "source": source, "motif": motif, "cle": cle,
    }


def lignes():
    """Les lignes d'entrée. Membres : 1 Alex, 2 Bruno, 3 Chris."""

    gm1 = "2026-12-13"
    gm2 = "2026-12-27"

    tours = [
        # Cycle du 13/12 (échéance le samedi 19/12) : six tours.
        tour(1, f"gm:{gm1}:bathroom", "bathroom", "grand ménage", 1, gm1, 1, "fait"),
        tour(2, f"gm:{gm1}:kitchen", "kitchen", "grand ménage", 1, gm1, 2, "fait"),
        tour(3, f"gm:{gm1}:common", "common", "grand ménage", 1, gm1, 3, "remplacé"),
        tour(4, f"gm:{gm1}:toilets", "toilets", "grand ménage", 1, gm1, 1, "prévu"),
        tour(5, f"gm:{gm1}:vacuum_deep", "vacuum_deep", "grand ménage", 1, gm1, 2, "partiel"),
        tour(6, f"gm:{gm1}:mop", "mop", "grand ménage", 1, gm1, 3, "annulé"),
    ]

    # Cycle du 27/12 : échéance avancée au jeudi 31/12 (fêtes), rien de fait.
    for index, (tache, titulaire) in enumerate((
        ("bathroom", 2), ("kitchen", 3), ("common", 1),
        ("toilets", 2), ("vacuum_deep", 3), ("mop", 1),
    )):
        tours.append(tour(7 + index, f"gm:{gm2}:{tache}", tache, "grand ménage", 2, gm2, titulaire, "prévu"))

    tours += [
        tour(13, "q:volets:2026-12-21", "volets", "quotidien", None, "2026-12-21", 2, "fait"),
        tour(14, "q:volets:2026-12-22", "volets", "quotidien", None, "2026-12-22", 3, "prévu"),
        tour(15, "q:aspirateur:2026-12-23", "aspirateur", "quotidien", None, "2026-12-23", 1, "fait"),
        tour(16, "q:volets:2026-12-24", "volets", "quotidien", None, "2026-12-24", 1, "échangé"),
        tour(17, "q:volets:2026-12-25", "volets", "quotidien", None, "2026-12-25", 1, "échangé"),
        tour(18, "q:poubelles:2026-12-22", "poubelles", "quotidien", None, "2026-12-22", 2, "fait"),
    ]

    evenements = [
        # Grand ménage.
        evenement(1, 1, "fait", 1, "2026-12-15T10:00:00+01:00", f"declare:cleaning:{gm1}:bathroom"),
        evenement(2, 2, "fait", 2, "2026-12-14T09:00:00+01:00", f"declare:cleaning:{gm1}:kitchen"),
        evenement(3, 2, "annulé", 2, "2026-12-14T09:30:00+01:00",
                  f"annule:declare:cleaning:{gm1}:kitchen", motif="declarant"),
        evenement(4, 2, "fait", 2, "2026-12-15T18:00:00+01:00", f"declare:cleaning:{gm1}:kitchen:g1"),
        evenement(5, 3, "remplacé", 1, "2026-12-16T11:00:00+01:00", f"replace:cleaning:{gm1}:common"),
        evenement(6, 5, "partiel", 2, "2026-12-17T20:00:00+01:00", f"declare:cleaning:{gm1}:vacuum_deep",
                  temoin=3),
        # Quotidien.
        evenement(7, 13, "fait", 2, "2026-12-21T07:50:00+01:00", "done:shutters:wa-21"),
        evenement(8, 14, "fait", 3, "2026-12-22T08:10:00+01:00", "declare:shutters:2026-12-22", temoin=1),
        evenement(9, 14, "annulé", 3, "2026-12-22T09:00:00+01:00",
                  "annule:declare:shutters:2026-12-22", motif="performer"),
        evenement(10, 15, "fait", 1, "2026-12-23T19:00:00+01:00", "done:vacuum_regular:wa-abc"),
        evenement(11, 16, "échangé", 1, "2026-12-20T12:00:00+01:00", "echange:7:2026-12-24",
                  source="agreement", motif=json.dumps({"accord": 7, "prevu": "Alex", "vers": 3})),
        evenement(12, 16, "annulé", 1, "2026-12-21T10:00:00+01:00", "annule:echange:7:2026-12-24",
                  source="agreement", motif="admin"),
        evenement(13, 17, "échangé", 1, "2026-12-21T12:00:00+01:00", "echange:admin:2026-12-25",
                  source="admin", motif=json.dumps({"prevu": "Alex", "vers": 2})),
        evenement(14, 18, "fait", 2, "2026-12-01T00:00:00+01:00", "seed:bins:2026-12-22", source="seed"),
    ]

    return {
        "members": [
            {"id": 1, "name": "Alex", "whatsapp_id": None, "active": 1},
            {"id": 2, "name": "Bruno", "whatsapp_id": None, "active": 1},
            {"id": 3, "name": "Chris", "whatsapp_id": None, "active": 1},
        ],
        # L'ancienne table de tâches : la vue doit la masquer.
        "tm_tasks": [{
            "id": "cleaning:2026-12-13:bathroom", "task_code": "bathroom", "assigned_to": "Alex",
            "due_at": "2026-12-19T12:00:00+01:00", "status": "cancelled", "cleaning": 1,
            "created_at": "2026-12-01T00:00:00+01:00", "updated_at": "2026-12-01T00:00:00+01:00",
            "completed_at": None, "completed_by": None,
        }],
        # Anciens événements d'obligations : seuls les besoins restent visibles.
        "ob_events": [
            {"id": 5, "event_key": "need:bins:2026-12-22", "obligation": "bins", "action": "need",
             "day": "2026-12-22", "performed_by": None, "declared_by": "Bruno", "holder_before": None,
             "source": "group", "source_ref": None, "operation_key": None,
             "created_at": "2026-12-22T17:00:00+01:00"},
            {"id": 6, "event_key": "legacy:shutters:2026-12-20", "obligation": "shutters", "action": "done",
             "day": "2026-12-20", "performed_by": "Alex", "declared_by": "Alex", "holder_before": "Alex",
             "source": "group", "source_ref": None, "operation_key": None,
             "created_at": "2026-12-20T08:00:00+01:00"},
        ],
        "ob_event_voids": [
            {"event_id": 5, "voided_by": "Bruno", "role": "declarant", "source_ref": None,
             "operation_key": None, "voided_at": "2026-12-22T18:00:00+01:00"},
        ],
        "tr_cycles": [
            {"id": 1, "foyer_id": 1, "dimanche": "2026-12-13", "echeance": "2026-12-19",
             "etat": "clos", "fige_le": FIGE_C1, "snapshot_id": None},
            {"id": 2, "foyer_id": 1, "dimanche": "2026-12-27", "echeance": "2026-12-31",
             "etat": "en cours", "fige_le": FIGE_C2, "snapshot_id": None},
        ],
        "tr_tours": tours,
        "tr_evenements": evenements,
    }


def construire(db, depot):
    """Schéma de production + obligations + e01, puis les lignes d'entrée."""

    depot = Path(depot)
    db.executescript((depot / "tests" / "fixtures" / "production_schema.sql").read_text(encoding="utf-8"))

    sys.path.insert(0, str(depot / "engine"))
    import obligations_admin

    for sql in obligations_admin.SCHEMA.values():
        db.execute(sql)

    for _table, sql, *_reste in obligations_admin.INDEXES.values():
        db.execute(sql)

    db.executescript((depot / "schema" / "e01.sql").read_text(encoding="utf-8"))

    donnees = lignes()

    for table in TABLES:
        for ligne in donnees[table]:
            colonnes = ", ".join(ligne)
            marques = ", ".join("?" for _ in ligne)
            db.execute(f"INSERT INTO {table} ({colonnes}) VALUES ({marques})", tuple(ligne.values()))

    db.commit()

    return donnees


def activer(db, depot):
    """Active la bascule et rebranche la connexion."""

    sys.path.insert(0, str(Path(depot) / "engine"))
    import tours_lecture

    db.execute(
        "INSERT INTO tr_bascule (foyer_id, jour, faite_le, active) VALUES (1, '2026-12-24', "
        "'2026-12-23T17:00:00+01:00', 1)"
    )
    db.commit()

    return tours_lecture.rebrancher(db, Path(depot) / "config" / "tours_lecture.sql")


def lire_vues(db):
    resultat = {}

    for vue in VUES:
        cursor = db.execute(f"SELECT * FROM {vue} ORDER BY {ORDRE[vue]}")
        colonnes = [c[0] for c in cursor.description]
        resultat[vue] = [dict(zip(colonnes, ligne)) for ligne in cursor.fetchall()]

    return resultat


def document(depot):
    db = sqlite3.connect(":memory:")

    try:
        donnees = construire(db, depot)
        activer(db, depot)
        attendu = lire_vues(db)
    finally:
        db.close()

    return {
        "commentaire": (
            "Généré par tests/make_tours_lecture_fixture.py. Ne pas éditer. 'lignes' : les lignes à "
            "insérer (schéma de production, tables ob_*, schema/e01.sql) ; 'bascule' : la ligne de "
            "tr_bascule qui active la lecture ; 'attendu' : le contenu de chaque vue de "
            "config/tours_lecture.sql, trié comme indiqué dans 'ordre'."
        ),
        "bascule": {"foyer_id": 1, "jour": "2026-12-24", "faite_le": "2026-12-23T17:00:00+01:00", "active": 1},
        "ordre": ORDRE,
        "lignes": donnees,
        "attendu": attendu,
    }


def main(depot, out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "tours_lecture_cas.json").write_text(
        json.dumps(document(depot), ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )


if __name__ == "__main__":
    depot = sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parents[1]
    sortie = sys.argv[2] if len(sys.argv) > 2 else Path(depot) / "tests" / "fixtures"
    main(depot, sortie)
