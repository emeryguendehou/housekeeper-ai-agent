#!/usr/bin/env python3
"""Conservation des journaux (scripts/archive_logs.py), avec un faux docker."""

import stat
import sys
import tempfile
import unittest

from datetime import date, datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

import archive_logs  # noqa: E402

PROJECT = Path("/faux/projet")
NOW = datetime(2026, 12, 13, 23, 30, tzinfo=timezone.utc)


def stamp(text):
    return text + ".000000001Z"


class FakeDocker:
    def __init__(self):
        self.containers = [
            ("aaa", str(PROJECT), "ai-agent"),
            ("bbb", str(PROJECT / "classifier"), "real_v3"),
            ("zzz", "/faux/autre-projet", "veille"),
            ("yyy", str(PROJECT) + "-copie", "intrus"),
        ]
        self.logs = {"aaa": ([], []), "bbb": ([], [])}
        self.broken = set()
        self.calls = []

    def add(self, container, moment, text, stream=0):
        self.logs[container][stream].append(f"{moment} {text}".encode())

    def __call__(self, arguments):
        self.calls.append(arguments)

        if arguments[0] == "ps":
            lines = "".join("\t".join(c) + "\n" for c in self.containers)
            return lines.encode(), b""

        container = arguments[-1]

        if container in self.broken:
            raise archive_logs.Failure("docker logs : code 1.")

        options = dict(zip(arguments[2:-1:2], arguments[3:-1:2]))
        streams = []

        for stream in self.logs[container]:
            kept = [
                line for line in stream
                if options.get("--since", "") <= line.split()[0].decode()
                <= options["--until"]
            ]
            streams.append(b"".join(line + b"\n" for line in kept))

        return tuple(streams)


class ArchiveLogsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.logs = Path(self.temp.name) / "logs"
        self.docker = FakeDocker()

    def tearDown(self):
        self.temp.cleanup()

    def run_once(self, now=NOW):
        return archive_logs.archive(
            self.logs, PROJECT, run=self.docker, now=now)

    def lines(self, service, day):
        path = self.logs / service / f"{day}.log"
        return path.read_text(encoding="utf-8").splitlines()

    def test_copie_jour_de_paris_et_ordre_des_deux_flux(self):
        self.docker.add("aaa", stamp("2026-12-13T10:00:02"), "erreur", 1)
        self.docker.add("aaa", stamp("2026-12-13T10:00:01"), "avant")
        self.docker.add("aaa", stamp("2026-12-13T23:10:00"), "apres minuit")

        result = self.run_once()

        self.assertEqual(result["copiees"], {"ai-agent": 3, "real_v3": 0})
        self.assertEqual(
            [x.split(" ", 1)[1] for x in self.lines("ai-agent", "2026-12-13")],
            ["avant", "erreur"],
        )
        # 23:10 UTC = 00:10 à Paris, le lendemain.
        self.assertIn("apres minuit", self.lines("ai-agent", "2026-12-14")[0])

    def test_autres_projets_ignores(self):
        self.run_once()

        asked = {c[-1] for c in self.docker.calls if c[0] == "logs"}
        self.assertEqual(asked, {"aaa", "bbb"})

    def test_deux_passages_puis_lignes_nouvelles(self):
        moment = stamp("2026-12-13T10:00:00")
        self.docker.add("aaa", moment, "une")
        self.docker.add("aaa", moment, "deux")
        self.run_once()
        self.assertEqual(self.run_once()["copiees"]["ai-agent"], 0)

        # Même horodatage que la dernière ligne copiée : gardée une fois.
        self.docker.add("aaa", moment, "trois")
        self.docker.add("aaa", stamp("2026-12-13T10:05:00"), "quatre")
        self.assertEqual(self.run_once()["copiees"]["ai-agent"], 2)
        self.assertEqual(self.run_once()["copiees"]["ai-agent"], 0)

        self.assertEqual(
            [x.split(" ", 1)[1] for x in self.lines("ai-agent", "2026-12-13")],
            ["une", "deux", "trois", "quatre"],
        )

    def test_lignes_trop_recentes_au_passage_suivant(self):
        self.docker.add("aaa", stamp("2026-12-13T23:29:58"), "fraiche")
        self.assertEqual(self.run_once()["copiees"]["ai-agent"], 0)

        later = datetime(2026, 12, 13, 23, 40, tzinfo=timezone.utc)
        self.assertEqual(self.run_once(later)["copiees"]["ai-agent"], 1)

    def test_conteneur_recree_tout_garde(self):
        self.docker.add("aaa", stamp("2026-12-13T10:00:00"), "ancien")
        self.run_once()

        self.docker.containers[0] = ("ccc", str(PROJECT), "ai-agent")
        self.docker.logs["ccc"] = ([], [])
        self.docker.add("ccc", stamp("2026-12-13T11:00:00"), "nouveau")
        self.run_once()

        self.assertEqual(len(self.lines("ai-agent", "2026-12-13")), 2)

    def test_droits_restreints(self):
        self.docker.add("aaa", stamp("2026-12-13T10:00:00"), "x")
        self.run_once()

        for path in [self.logs, *self.logs.rglob("*")]:
            mode = stat.S_IMODE(path.stat().st_mode)
            self.assertEqual(mode, 0o700 if path.is_dir() else 0o600, path)

    def test_trente_jours_et_rien_d_autre_n_est_efface(self):
        folder = self.logs / "ai-agent"
        folder.mkdir(parents=True)

        for name in ("2026-11-13.log", "2026-11-14.log", "note.txt",
                     "2026-01-01.log.garder"):
            (folder / name).write_text("x\n")

        (self.logs / "2020-01-01.log").write_text("x\n")
        removed = archive_logs.purge(self.logs, date(2026, 12, 14))

        self.assertEqual(removed, 1)
        self.assertEqual(
            sorted(p.name for p in folder.iterdir()),
            ["2026-01-01.log.garder", "2026-11-14.log", "note.txt"],
        )
        self.assertTrue((self.logs / "2020-01-01.log").exists())

    def test_un_echec_n_arrete_pas_les_autres(self):
        self.docker.add("bbb", stamp("2026-12-13T10:00:00"), "ok")
        self.docker.broken.add("aaa")

        result = self.run_once()

        self.assertEqual(result["erreurs"], ["Journaux non copiés : ai-agent."])
        self.assertEqual(result["copiees"], {"real_v3": 1})


if __name__ == "__main__":
    unittest.main()
