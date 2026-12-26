#!/usr/bin/env python3
"""Accès à Docker de la surveillance : seulement inspect et logs, rien d'autre."""

import json
import unittest
from datetime import datetime, timezone

import sys as _sys
from pathlib import Path as _Path

_sys.path.insert(0, str(_Path(__file__).resolve().parent))

from commun import SCRIPTS

import docker_acces
from docker_acces import (
    ConteneurAbsent, DockerIndisponible, DockerRefuse, DockerReel,
    MODELE_INSPECTION, verifier_commande,
)


class LanceurEspion:
    def __init__(self, code=0, sortie="", erreur=""):
        self.appels = []
        self.code, self.sortie, self.erreur = code, sortie, erreur

    def __call__(self, arguments, delai):
        self.appels.append(list(arguments))
        return self.code, self.sortie, self.erreur


class DockerAccesTest(unittest.TestCase):
    def test_sous_commandes_interdites_refusees_avant_tout_lancement(self):
        interdites = [
            ["restart", "housekeeper-ai-agent"],
            ["stop", "housekeeper-ai-agent"],
            ["start", "housekeeper-ai-agent"],
            ["kill", "housekeeper-ai-agent"],
            ["rm", "-f", "housekeeper-ai-agent"],
            ["exec", "housekeeper-ai-agent", "sh"],
            ["run", "alpine"],
            ["compose", "down"],
            ["cp", "housekeeper-ai-agent:/app", "."],
            ["pause", "housekeeper-ai-agent"],
            ["update", "housekeeper-ai-agent"],
            [],
        ]
        for arguments in interdites:
            with self.subTest(arguments=arguments):
                lanceur = LanceurEspion()
                docker = DockerReel(lanceur=lanceur)
                with self.assertRaises(DockerRefuse):
                    docker._executer(arguments)
                self.assertEqual(lanceur.appels, [])

    def test_inspect_sans_le_modele_fixe_est_refuse(self):
        for milieu in (
            [],
            ["--format", "{{json .Config.Env}}"],
            ["--format", "{{json .}}"],
            ["--format", MODELE_INSPECTION, "--size"],
            ["--size"],
        ):
            with self.subTest(milieu=milieu):
                with self.assertRaises(DockerRefuse):
                    verifier_commande(["inspect", *milieu, "housekeeper-ai-agent"])

    def test_le_modele_d_inspection_ne_lit_jamais_la_configuration(self):
        self.assertNotIn("Config", MODELE_INSPECTION)
        self.assertNotIn("Env", MODELE_INSPECTION)

    def test_logs_options_refusees(self):
        for milieu in (
            ["--follow", "--timestamps"],
            ["--timestamps", "--details"],
            ["--timestamps", "--since", "hier"],
            ["--since", "2026-12-23T10:00:00Z"],  # sans --timestamps
        ):
            with self.subTest(milieu=milieu):
                with self.assertRaises(DockerRefuse):
                    verifier_commande(["logs", *milieu, "housekeeper-ai-agent"])

    def test_noms_de_conteneur_refuses(self):
        for nom in ("", "a b", "a;rm", "$(x)", "-f", "../x", "a" * 200):
            with self.subTest(nom=nom):
                with self.assertRaises(DockerRefuse):
                    verifier_commande(["inspect", "--format", MODELE_INSPECTION, nom])

    def test_commandes_permises(self):
        verifier_commande(["inspect", "--format", MODELE_INSPECTION, "housekeeper-ai-agent"])
        verifier_commande(["logs", "--timestamps", "housekeeper-ai-agent"])
        verifier_commande([
            "logs", "--timestamps", "--since", "2026-12-23T10:00:00.123456Z",
            "housekeeper-scheduler",
        ])

    def test_inspecter_lit_la_reponse_et_ne_lance_que_inspect(self):
        reponse = json.dumps({"state": {"Running": True}, "restart": 2, "nom": "/x"})
        lanceur = LanceurEspion(sortie=reponse)
        info = DockerReel(lanceur=lanceur).inspecter("housekeeper-ai-agent")
        self.assertEqual(info, {"state": {"Running": True}, "restart": 2})
        self.assertEqual([appel[0] for appel in lanceur.appels], ["inspect"])

    def test_conteneur_absent_et_docker_indisponible(self):
        absent = DockerReel(lanceur=LanceurEspion(code=1, erreur="Error: No such object: x"))
        with self.assertRaises(ConteneurAbsent):
            absent.inspecter("housekeeper-ai-agent")

        indisponible = DockerReel(
            lanceur=LanceurEspion(code=1, erreur="Cannot connect to the Docker daemon")
        )
        with self.assertRaises(DockerIndisponible):
            indisponible.inspecter("housekeeper-ai-agent")

        illisible = DockerReel(lanceur=LanceurEspion(sortie="pas du json"))
        with self.assertRaises(DockerIndisponible):
            illisible.inspecter("housekeeper-ai-agent")

    def test_journaux_lus_dans_les_deux_flux_et_horodatage_neuf_chiffres(self):
        lanceur = LanceurEspion(
            sortie="2026-12-22T22:15:16.067509909Z ✅ WhatsApp connecté !\n",
            erreur="2026-12-22T22:15:09.848652234Z ⚠️ Connexion WhatsApp fermée. Code : 503\n"
                   "ligne sans date\n",
        )
        depuis = datetime(2026, 12, 22, 22, 0, tzinfo=timezone.utc)
        lignes = DockerReel(lanceur=lanceur).journaux("housekeeper-ai-agent", depuis=depuis)

        self.assertEqual([texte for _m, texte in lignes],
                         ["⚠️ Connexion WhatsApp fermée. Code : 503", "✅ WhatsApp connecté !"])
        self.assertEqual(
            lanceur.appels[0],
            ["logs", "--timestamps", "--since", "2026-12-22T22:00:00.000000Z",
             "housekeeper-ai-agent"],
        )

    def test_les_modules_de_controle_n_importent_pas_subprocess(self):
        # Seuls docker_acces (Docker) et canaux (fenêtre Windows) lancent un programme.
        for nom in ("moteur.py", "sondes.py", "stockage.py", "textes.py", "simulation.py"):
            source = (SCRIPTS / nom).read_text(encoding="utf-8")
            self.assertNotIn("subprocess", source, nom)
            self.assertNotIn("os.system", source, nom)

    def test_seules_deux_sous_commandes_sont_declarees(self):
        self.assertEqual(docker_acces.SOUS_COMMANDES, ("inspect", "logs"))


if __name__ == "__main__":
    unittest.main()
