#!/usr/bin/env python3
"""
Génère la fixture de schéma des obligations pour les tests JS (étape E2) :
  tests/fixtures/obligations_schema.sql
    les 7 tables ob_* et les 2 index, tels que les crée
    engine/obligations_admin.py migrate (source unique : SCHEMA et INDEXES).

Aucune donnée, aucune base réelle.
Usage : make_obligations_schema.py [<dépôt> [<dossier de sortie>]]
Le test tests/test_e2_fixtures.py régénère et compare.
"""

import sys
import textwrap

from pathlib import Path


def schema_sql(repo):
    sys.path.insert(0, str(Path(repo) / "engine"))

    import obligations_admin as admin

    statements = [
        textwrap.dedent(sql).strip() + ";" for sql in admin.SCHEMA.values()
    ] + [
        textwrap.dedent(sql).strip() + ";"
        for _table, sql, *_rest in admin.INDEXES.values()
    ]

    return (
        "-- Généré par make_obligations_schema.py (obligations_admin migrate). "
        "Ne pas éditer.\n" + "\n\n".join(statements) + "\n"
    )


def main(repo, out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "obligations_schema.sql").write_text(
        schema_sql(repo), encoding="utf-8"
    )
    print("fixture écrite :", out / "obligations_schema.sql")


if __name__ == "__main__":
    root = Path(__file__).resolve().parents[1]
    main(
        sys.argv[1] if len(sys.argv) > 1 else root,
        sys.argv[2] if len(sys.argv) > 2 else root / "tests" / "fixtures",
    )
