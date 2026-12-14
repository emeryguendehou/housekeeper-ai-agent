#!/usr/bin/env python3
"""
Housekeeper — tests des règles d'obligations (phase 6, E1).

unittest uniquement (Python 3.10+). Depuis la racine du dépôt :
    python3 -B -m unittest discover -s tests -v

Fonctions pures : aucune base, aucune écriture hors répertoire
temporaire, aucun envoi WhatsApp.
"""

import contextlib
import copy
import importlib.util
import io
import json
import random
import sys
import tempfile
import unittest

from datetime import date, datetime, timedelta
from pathlib import Path


sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"
FIXTURES = ROOT / "tests" / "fixtures"

if str(ENGINE) not in sys.path:
    sys.path.insert(0, str(ENGINE))

import obligation_rules as rules  # noqa: E402


CONFIG = rules.load_config()
ORDER = CONFIG["order"]


def done(i, obligation, who, day):
    return {
        "id": i, "obligation": obligation, "action": "done",
        "day": day, "performed_by": who,
    }


def need(i, obligation, day):
    return {
        "id": i, "obligation": obligation, "action": "need",
        "day": day, "performed_by": None,
    }


# Amorçage du 09/12/2026 (poubelles, puis lave-vaisselle).
BINS = [
    done(1, "bins", "Alex", "2026-11-30"),
    done(2, "bins", "Bruno", "2026-12-02"),
    done(3, "bins", "Chris", "2026-12-05"),
    done(4, "bins", "Alex", "2026-12-08"),
]
DISHWASHER = [
    done(5, "dishwasher", "Alex", "2026-11-30"),
    done(6, "dishwasher", "Bruno", "2026-12-02"),
    done(7, "dishwasher", "Chris", "2026-12-03"),
    done(8, "dishwasher", "Alex", "2026-12-04"),
    done(9, "dishwasher", "Bruno", "2026-12-05"),
    done(10, "dishwasher", "Chris", "2026-12-06"),
]


def state(obligation, events, voided=(), baseline=0, on_day=None):
    return rules.turn_state(
        CONFIG, obligation, events, voided, baseline, on_day
    )


# ============================================================
# CONFIGURATION
# ============================================================

class ConfigTests(unittest.TestCase):

    def test_valeurs_du_plan(self):
        self.assertEqual(ORDER, ["Alex", "Bruno", "Chris"])
        anchor = CONFIG["obligations"]["shutters"]["anchor"]
        self.assertEqual(anchor, {"day": "2026-11-30", "member": "Alex"})
        self.assertEqual(CONFIG["retard"]["threshold"], 3)
        self.assertEqual(
            CONFIG["send_windows"]["window"],
            {"start": "10:00", "end": "21:00"},
        )
        self.assertEqual(CONFIG["send_windows"]["prepare_at"], "09:45")
        self.assertEqual(
            rules.obligation_names(CONFIG, rules.KIND_CALENDAR), ["shutters"]
        )
        self.assertEqual(
            rules.obligation_names(CONFIG, rules.KIND_TURNS),
            ["bins", "dishwasher", "vacuum_regular", "laundry"],
        )

    def test_propositions_marquees(self):
        # Les valeurs du plan marquées « proposition à valider » le restent.
        # Le seuil de retard est fixé.
        self.assertIn("Valeurs d’exemple", CONFIG["retard"]["_statut"])
        self.assertEqual(CONFIG["retard"]["threshold"], 3)
        self.assertEqual(
            CONFIG["send_windows"]["_statut"], "proposition à valider"
        )

    def test_textiles_sans_checklist(self):
        self.assertIsNone(CONFIG["obligations"]["laundry"]["checklist_ref"])

    def test_noms_d_interrupteurs(self):
        names = rules.switch_names(CONFIG)
        self.assertIn("bins.tools", names)
        self.assertIn("dishwasher.retard", names)
        self.assertIn("obligations.prepare", names)
        self.assertEqual(len(names), len(set(names)))
        # +1 : shutters.planning (E8) ; +2 : memory.week, memory.search (E17, E18) ;
        # +2 : decisions.notes, decisions.rules (F6) ; +1 : cleaning.overdue (C2)
        # +4 : agreements.shutters, agreements.group, initiative.overdue_task,
        # initiative.mop_blocked (F7a, F8a) ; +1 : voice.transcribe (vocaux)
        # +2 : reactions.done, reactions.context (C6)
        # +1 : announce.done (P16)
        # +4 : digest.weekly, digest.monthly, health.report, trace.log (lot 4,
        # déclarés dans la configuration seulement)
        # +2 : data.purge, data.erase (P10, déclarés dans la configuration)
        self.assertEqual(len(names), 5 * 3 + 8 + 1 + 2 + 2 + 1 + 4 + 1 + 2 + 3 + 1 + 4 + 2 + 1)
        self.assertIn("data.purge", names)
        self.assertIn("data.erase", names)
        self.assertIn("announce.done", rules.GLOBAL_SWITCHES)
        self.assertIn("announce.done", CONFIG["global_switches"])
        self.assertIn("buttons.done", CONFIG["global_switches"])
        self.assertIn("reactions.done", names)
        self.assertIn("reactions.context", names)
        self.assertIn("voice.transcribe", names)
        self.assertIn("voice.transcribe", rules.GLOBAL_SWITCHES)
        self.assertIn("voice.transcribe", CONFIG["global_switches"])
        # +3 : agreements.cleaning, cleaning.replacement, cleaning.contest
        # (F7b, C3).
        for added in ("agreements.shutters", "agreements.group",
                      "agreements.cleaning", "cleaning.replacement",
                      "cleaning.contest",
                      "initiative.overdue_task", "initiative.mop_blocked"):
            self.assertIn(added, names)
            self.assertIn(added, CONFIG["global_switches"])
        self.assertIn("decisions.notes", names)
        self.assertIn("decisions.rules", names)
        self.assertIn("cleaning.overdue", names)
        self.assertIn("cleaning.overdue", rules.GLOBAL_SWITCHES)
        self.assertIn("decisions.notes", CONFIG["global_switches"])
        self.assertIn("decisions.rules", CONFIG["global_switches"])
        self.assertIn("cleaning.overdue", CONFIG["global_switches"])

    def invalid(self, mutate, fragment):
        config = copy.deepcopy(CONFIG)
        mutate(config)

        with self.assertRaises(rules.ConfigError) as ctx:
            rules.validate_config(config)

        self.assertIn(fragment, str(ctx.exception))

    def test_configuration_incoherente_refusee(self):
        self.invalid(lambda c: c.update(order=["Alex", "Alex"]), "order")
        self.invalid(lambda c: c.update(order=["Alex"]), "order")
        self.invalid(
            lambda c: c["obligations"]["shutters"]["anchor"].update(member="Zoé"),
            "ancre",
        )
        self.invalid(
            lambda c: c["obligations"]["shutters"]["anchor"].update(day="30/11"),
            "Jour invalide",
        )
        self.invalid(
            lambda c: c["obligations"]["bins"].update(kind="weekly"), "kind"
        )
        self.invalid(lambda c: c["retard"].update(threshold=0), "threshold")
        self.invalid(lambda c: c["retard"].update(threshold=True), "threshold")
        self.invalid(
            lambda c: c["retard"].update(alert_obligations=["shutters"]),
            "alert_obligations",
        )
        self.invalid(
            lambda c: c["send_windows"]["window"].update(start="22:00"),
            "window",
        )
        self.invalid(
            lambda c: c["obligations"]["laundry"].update(checklist_ref=""),
            "checklist_ref",
        )

    def test_fichier_absent_ou_illisible(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(rules.ConfigError):
                rules.load_config(Path(tmp) / "absent.json")

            bad = Path(tmp) / "bad.json"
            bad.write_text("{", encoding="utf-8")

            with self.assertRaises(rules.ConfigError):
                rules.load_config(bad)


# ============================================================
# VOLETS (CALENDAIRES)
# ============================================================

class ShuttersTests(unittest.TestCase):

    def holder(self, day, overrides=()):
        return rules.calendar_holder(CONFIG, "shutters", day, overrides)["holder"]

    def test_dates_du_plan(self):
        expected = {
            "2026-11-30": "Alex",
            "2026-12-07": "Bruno",
            "2026-12-08": "Chris",
            "2026-12-09": "Alex",
            "2026-12-13": "Bruno",
            "2026-12-14": "Chris",
        }

        for day, who in expected.items():
            with self.subTest(day=day):
                self.assertEqual(self.holder(day), who)

    def test_avant_l_ancre(self):
        self.assertEqual(self.holder("2026-11-29"), "Chris")
        self.assertEqual(self.holder("2026-11-28"), "Bruno")
        self.assertEqual(self.holder("2026-11-27"), "Alex")

    def test_rotation_continue_un_an(self):
        previous = None

        for i in range(0, 400):
            day = date(2026, 11, 30) + timedelta(days=i)
            who = self.holder(day)
            self.assertEqual(who, ORDER[i % 3], day)

            if previous is not None:
                self.assertEqual(ORDER.index(who), (ORDER.index(previous) + 1) % 3)

            previous = who

    def test_passage_a_l_heure_d_ete_sans_decalage(self):
        # 28/03/2027 : la nuit du 27 au 28 fait 23 heures. Un calcul sur
        # des heures décalerait la rotation ; sur des dates, jamais.
        expected = {
            "2027-03-26": "Chris",
            "2027-03-27": "Alex",
            "2027-03-28": "Bruno",
            "2027-03-29": "Chris",
            "2027-03-30": "Alex",
        }

        for day, who in expected.items():
            with self.subTest(day=day):
                self.assertEqual(self.holder(day), who)

        # Cohérence avec la série de dates : jour J + 1 = suivant dans l'ordre.
        self.assertEqual(
            (date(2027, 3, 28) - date(2026, 11, 30)).days % 3,
            ORDER.index("Bruno"),
        )

    def test_heure_d_ete_et_d_hiver_avec_des_instants_aware(self):
        from zoneinfo import ZoneInfo

        tz = ZoneInfo("Europe/Paris")

        for start in (date(2027, 3, 26), date(2027, 10, 29)):
            previous = None

            for i in range(5):
                day = start + timedelta(days=i)
                # 00:30 puis 23:30 locales : la même date, le même titulaire.
                early = datetime(day.year, day.month, day.day, 0, 30, tzinfo=tz)
                late = datetime(day.year, day.month, day.day, 23, 30, tzinfo=tz)
                who = self.holder(early.date())
                self.assertEqual(who, self.holder(late.date()))

                if previous is not None:
                    self.assertEqual(
                        ORDER.index(who), (ORDER.index(previous) + 1) % 3
                    )

                previous = who

    def test_remplacement_sans_decalage(self):
        overrides = [{
            "obligation": "shutters", "day": "2026-12-15",
            "member": "Chris", "revoked_at": None,
        }]
        plain = {
            d: self.holder(d)
            for d in ("2026-12-14", "2026-12-15", "2026-12-16", "2026-12-17")
        }

        self.assertEqual(plain["2026-12-15"], "Alex")

        replaced = rules.calendar_holder(
            CONFIG, "shutters", "2026-12-15", overrides
        )
        self.assertEqual(replaced["holder"], "Chris")
        self.assertEqual(replaced["scheduled"], "Alex")
        self.assertTrue(replaced["replaced"])

        # La veille et les jours suivants ne bougent pas.
        for day in ("2026-12-14", "2026-12-16", "2026-12-17"):
            self.assertEqual(self.holder(day, overrides), plain[day])

        self.assertEqual(self.holder("2026-12-16", overrides), "Bruno")
        self.assertEqual(self.holder("2026-12-17", overrides), "Chris")

    def test_remplacement_revoque_ignore(self):
        overrides = [{
            "obligation": "shutters", "day": "2026-12-15",
            "member": "Chris", "revoked_at": "2026-12-10T09:00:00+01:00",
        }]
        self.assertEqual(self.holder("2026-12-15", overrides), "Alex")

    def test_remplacement_d_une_autre_obligation_ignore(self):
        overrides = [{
            "obligation": "bins", "day": "2026-12-15",
            "member": "Chris", "revoked_at": None,
        }]
        self.assertEqual(self.holder("2026-12-15", overrides), "Alex")

    def test_remplacement_par_le_titulaire_n_est_pas_un_remplacement(self):
        overrides = [{
            "obligation": "shutters", "day": "2026-12-15",
            "member": "Alex", "revoked_at": None,
        }]
        result = rules.calendar_holder(CONFIG, "shutters", "2026-12-15", overrides)
        self.assertFalse(result["replaced"])

    def test_remplacement_invalide(self):
        base = {"obligation": "shutters", "day": "2026-12-15", "revoked_at": None}

        with self.assertRaises(ValueError):
            self.holder("2026-12-15", [dict(base, member="Zoé")])

        with self.assertRaises(ValueError):
            self.holder(
                "2026-12-15",
                [dict(base, member="Bruno"), dict(base, member="Chris")],
            )

    def test_jours_et_obligations_invalides(self):
        for bad in ("2026-13-01", "30/11/2026", "2026-1-5", "", None, 5):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    rules.parse_day(bad)

        with self.assertRaises(ValueError):
            rules.calendar_scheduled(CONFIG, "bins", "2026-12-14")

        with self.assertRaises(ValueError):
            rules.calendar_scheduled(CONFIG, "inconnue", "2026-12-14")


# ============================================================
# TOURS PAR TOUR
# ============================================================

class TurnTests(unittest.TestCase):

    def test_amorcage(self):
        bins = state("bins", BINS + DISHWASHER)
        self.assertEqual(bins["faits"], {"Alex": 2, "Bruno": 1, "Chris": 1})
        self.assertEqual(bins["dernier"], "Alex")
        self.assertEqual(bins["dernier_jour"], "2026-12-08")
        self.assertEqual(bins["prochain"], "Bruno")

        dish = state("dishwasher", BINS + DISHWASHER)
        self.assertEqual(dish["faits"], {"Alex": 2, "Bruno": 2, "Chris": 2})
        self.assertEqual(dish["dernier"], "Chris")
        self.assertEqual(dish["prochain"], "Alex")

        for name in ("vacuum_regular", "laundry"):
            empty = state(name, BINS + DISHWASHER)
            self.assertEqual(empty["faits"], {m: 0 for m in ORDER})
            self.assertIsNone(empty["dernier"])
            self.assertEqual(empty["prochain"], "Alex")

    def test_egalites_depart_apres_le_dernier(self):
        cases = [
            # (faits par événements, prochain attendu)
            (["Alex", "Bruno", "Chris"], "Alex"),
            (["Bruno", "Chris", "Alex"], "Bruno"),
            (["Chris", "Alex", "Bruno"], "Chris"),
            (["Alex"], "Bruno"),
            (["Bruno"], "Chris"),
            (["Chris"], "Alex"),
            (["Alex", "Bruno"], "Chris"),
            (["Bruno", "Chris"], "Alex"),
            (["Chris", "Alex"], "Bruno"),
            (["Chris", "Bruno"], "Alex"),
        ]

        for who, expected in cases:
            events = [
                done(i + 1, "bins", m, f"2026-12-{i + 1:02d}")
                for i, m in enumerate(who)
            ]

            with self.subTest(who=who):
                self.assertEqual(state("bins", events)["prochain"], expected)

    def test_plus_petit_faits_prime_sur_l_ordre(self):
        events = [
            done(1, "bins", "Alex", "2026-12-01"),
            done(2, "bins", "Bruno", "2026-12-02"),
            done(3, "bins", "Alex", "2026-12-03"),
            done(4, "bins", "Bruno", "2026-12-04"),
        ]
        # Chris n'a rien fait : prochain malgré le dernier = Bruno.
        self.assertEqual(state("bins", events)["prochain"], "Chris")

    def test_meme_personne_refait_deux_fois(self):
        events = [
            done(1, "bins", "Alex", "2026-12-09"),
            done(2, "bins", "Alex", "2026-12-10"),
        ]
        result = state("bins", events)
        self.assertEqual(result["faits"], {"Alex": 2, "Bruno": 0, "Chris": 0})
        self.assertEqual(result["retard"], {"Alex": 0, "Bruno": 2, "Chris": 2})
        # Égalité Bruno/Chris : celui qui suit le dernier (Alex).
        self.assertEqual(result["prochain"], "Bruno")

        # Le tour de Bruno passé, Chris reste en retard de 2 puis de 1.
        events.append(done(3, "bins", "Bruno", "2026-12-11"))
        again = state("bins", events)
        self.assertEqual(again["prochain"], "Chris")
        self.assertEqual(again["retard"]["Chris"], 2)

    def test_quelqu_un_prend_le_tour_d_un_autre(self):
        # Bruno est le prochain, mais Chris vide quand même : le tour
        # de Bruno n'avance pas, Chris a un tour d'avance.
        events = BINS + [done(11, "bins", "Chris", "2026-12-09")]
        result = state("bins", events)
        self.assertEqual(result["faits"], {"Alex": 2, "Bruno": 1, "Chris": 2})
        self.assertEqual(result["prochain"], "Bruno")
        self.assertEqual(result["retard"]["Bruno"], 1)

    def test_annulation_recalcule(self):
        base = state("bins", BINS)
        self.assertEqual(base["prochain"], "Bruno")

        # Annuler le dernier passage d'Alex (08/12) : Faits 1, 1, 1, le
        # dernier devient Chris (05/12), donc Alex.
        voided = state("bins", BINS, voided=[4])
        self.assertEqual(voided["faits"], {"Alex": 1, "Bruno": 1, "Chris": 1})
        self.assertEqual(voided["dernier"], "Chris")
        self.assertEqual(voided["prochain"], "Alex")

        # Annuler un passage plus ancien (Bruno 02/12) : Bruno 0.
        middle = state("bins", BINS, voided=[2])
        self.assertEqual(middle["faits"], {"Alex": 2, "Bruno": 0, "Chris": 1})
        self.assertEqual(middle["prochain"], "Bruno")
        self.assertEqual(middle["retard"]["Bruno"], 2)

        # Tout annuler : retour à l'état vide.
        empty = state("bins", BINS, voided=[1, 2, 3, 4])
        self.assertEqual(empty["faits"], {m: 0 for m in ORDER})
        self.assertEqual(empty["prochain"], "Alex")

    def test_annuler_un_inconnu_ou_un_signalement_ne_change_rien(self):
        events = BINS + [need(11, "bins", "2026-12-09")]
        self.assertEqual(state("bins", events), state("bins", BINS))
        self.assertEqual(state("bins", BINS, voided=[999]), state("bins", BINS))

    def test_remise_a_zero(self):
        reset = state("bins", BINS, baseline=4)
        self.assertEqual(reset["faits"], {m: 0 for m in ORDER})
        self.assertEqual(reset["retard"], {m: 0 for m in ORDER})
        # Le dernier à avoir fait reste Alex : la rotation continue.
        self.assertEqual(reset["dernier"], "Alex")
        self.assertEqual(reset["prochain"], "Bruno")
        # Les derniers passages restent visibles.
        self.assertEqual(reset["dernier_passage"]["Chris"], "2026-12-05")

        after = BINS + [done(11, "bins", "Bruno", "2026-12-09")]
        counted = state("bins", after, baseline=4)
        self.assertEqual(counted["faits"], {"Alex": 0, "Bruno": 1, "Chris": 0})
        self.assertEqual(counted["prochain"], "Chris")
        self.assertEqual(counted["remise_a_zero_apres"], 4)

    def test_remise_a_zero_partielle(self):
        reset = state("bins", BINS, baseline=2)
        self.assertEqual(reset["faits"], {"Alex": 1, "Bruno": 0, "Chris": 1})

    def test_signalements_ne_comptent_pas(self):
        events = [need(1, "bins", "2026-12-01"), need(2, "bins", "2026-12-02")]
        self.assertEqual(state("bins", events)["faits"], {m: 0 for m in ORDER})

    def test_autres_obligations_ignorees(self):
        mixed = BINS + DISHWASHER
        self.assertEqual(state("bins", mixed), state("bins", BINS))

    def test_jour_d_etat(self):
        early = state("bins", BINS, on_day="2026-12-01")
        self.assertEqual(early["faits"], {"Alex": 1, "Bruno": 0, "Chris": 0})
        self.assertEqual(early["prochain"], "Bruno")

        exact = state("bins", BINS, on_day="2026-12-08")
        self.assertEqual(exact, state("bins", BINS))

    def test_dernier_a_l_avoir_fait_suit_le_jour_puis_l_identifiant(self):
        # Un passage déclaré après coup (identifiant plus grand, jour
        # plus ancien) ne devient pas « le dernier ».
        events = BINS + [done(11, "bins", "Bruno", "2026-12-03")]
        self.assertEqual(state("bins", events)["dernier"], "Alex")

        # Deux passages le même jour : l'identifiant départage.
        same = [
            done(1, "bins", "Alex", "2026-12-09"),
            done(2, "bins", "Bruno", "2026-12-09"),
        ]
        self.assertEqual(state("bins", same)["dernier"], "Bruno")

    def test_ordre_des_evenements_indifferent(self):
        shuffled = list(BINS)
        random.Random(3).shuffle(shuffled)
        self.assertEqual(state("bins", shuffled), state("bins", BINS))

    def test_entrees_invalides(self):
        with self.assertRaises(ValueError):
            state("bins", [done(1, "bins", "Zoé", "2026-12-01")])

        with self.assertRaises(ValueError):
            state("shutters", [])

        with self.assertRaises(ValueError):
            state("inconnue", [])

    def test_tours_parfaits_sur_plusieurs_cycles(self):
        # 90 tours : chaque jour le prochain titulaire fait son tour.
        for obligation in ("bins", "dishwasher", "vacuum_regular", "laundry"):
            events = []
            seen = []

            for i in range(90):
                current = state(obligation, events)
                holder = current["prochain"]
                seen.append(holder)
                events.append(done(
                    i + 1, obligation, holder,
                    (date(2026, 12, 12) + timedelta(days=i)).isoformat(),
                ))

            with self.subTest(obligation=obligation):
                self.assertEqual(seen, [ORDER[i % 3] for i in range(90)])
                final = state(obligation, events)
                self.assertEqual(final["faits"], {m: 30 for m in ORDER})
                self.assertEqual(final["retard"], {m: 0 for m in ORDER})

    def test_simulation_alea_invariants(self):
        rng = random.Random(20261209)

        for run in range(60):
            events = []
            voided = set()

            for i in range(1, rng.randint(1, 40) + 1):
                events.append(done(
                    i, "bins", rng.choice(ORDER),
                    (date(2026, 12, 1) + timedelta(days=i)).isoformat(),
                ))

            for e in events:
                if rng.random() < 0.15:
                    voided.add(e["id"])

            baseline = rng.choice([0, 0, rng.randint(0, len(events))])
            result = state("bins", events, voided, baseline)

            counted = [
                e for e in events
                if e["id"] not in voided and e["id"] > baseline
            ]

            with self.subTest(run=run):
                self.assertEqual(sum(result["faits"].values()), len(counted))
                self.assertEqual(min(result["retard"].values()), 0)
                self.assertTrue(all(n >= 0 for n in result["retard"].values()))
                lowest = min(result["faits"].values())
                self.assertEqual(result["faits"][result["prochain"]], lowest)
                self.assertEqual(
                    result["retard"][result["prochain"]],
                    max(result["retard"].values()),
                )


# ============================================================
# RETARD
# ============================================================

class RetardTests(unittest.TestCase):

    def test_formule(self):
        self.assertEqual(
            rules.retard_of({"Alex": 5, "Bruno": 2, "Chris": 4}),
            {"Alex": 0, "Bruno": 3, "Chris": 1},
        )
        self.assertEqual(
            rules.retard_of({"Alex": 0, "Bruno": 0, "Chris": 0}),
            {"Alex": 0, "Bruno": 0, "Chris": 0},
        )

    def test_depuis_les_evenements(self):
        events = [
            done(1, "dishwasher", "Alex", "2026-12-01"),
            done(2, "dishwasher", "Alex", "2026-12-02"),
            done(3, "dishwasher", "Bruno", "2026-12-03"),
            done(4, "dishwasher", "Alex", "2026-12-04"),
        ]
        result = state("dishwasher", events)
        self.assertEqual(result["retard"], {"Alex": 0, "Bruno": 2, "Chris": 3})

    def test_retard_baisse_quand_on_rattrape(self):
        events = [done(i, "dishwasher", "Alex", f"2026-12-0{i}") for i in (1, 2, 3)]
        self.assertEqual(state("dishwasher", events)["retard"]["Bruno"], 3)
        events.append(done(4, "dishwasher", "Bruno", "2026-12-04"))
        self.assertEqual(state("dishwasher", events)["retard"]["Bruno"], 2)

    def test_annulation_baisse_le_retard(self):
        events = [done(i, "dishwasher", "Alex", f"2026-12-0{i}") for i in (1, 2, 3)]
        self.assertEqual(state("dishwasher", events)["retard"]["Chris"], 3)
        self.assertEqual(
            state("dishwasher", events, voided=[3])["retard"]["Chris"], 2
        )

    def test_seuil(self):
        def alerts(count, obligation="dishwasher"):
            events = [
                done(i, obligation, "Alex", f"2026-12-{i:02d}")
                for i in range(1, count + 1)
            ]
            return rules.retard_alerts(CONFIG, state(obligation, events))

        self.assertEqual(alerts(2), [])
        self.assertEqual(alerts(3), [("Bruno", 3), ("Chris", 3)])
        self.assertEqual(alerts(5), [("Bruno", 5), ("Chris", 5)])

    def test_seuil_depend_de_la_configuration(self):
        config = copy.deepcopy(CONFIG)
        config["retard"]["threshold"] = 2
        events = [
            done(i, "bins", "Alex", f"2026-12-{i:02d}") for i in (1, 2)
        ]
        late = rules.retard_alerts(
            config, rules.turn_state(config, "bins", events)
        )
        self.assertEqual(late, [("Bruno", 2), ("Chris", 2)])

    def test_aspirateur_et_textiles_sans_alerte(self):
        # Alertes prévues pour poubelles et lave-vaisselle seulement.
        for obligation in ("vacuum_regular", "laundry"):
            events = [
                done(i, obligation, "Alex", f"2026-12-{i:02d}")
                for i in range(1, 6)
            ]
            result = state(obligation, events)
            self.assertEqual(result["retard"]["Bruno"], 5)
            self.assertEqual(rules.retard_alerts(CONFIG, result), [])

    def test_tri_des_alertes(self):
        events = [
            done(1, "bins", "Alex", "2026-12-01"),
            done(2, "bins", "Alex", "2026-12-02"),
            done(3, "bins", "Alex", "2026-12-03"),
            done(4, "bins", "Alex", "2026-12-04"),
            done(5, "bins", "Chris", "2026-12-05"),
        ]
        late = rules.retard_alerts(CONFIG, state("bins", events))
        self.assertEqual(late, [("Bruno", 4), ("Chris", 3)])


# ============================================================
# ÉTAT COMPLET
# ============================================================

class StateOnTests(unittest.TestCase):

    def test_etat_du_14_12_apres_amorcage(self):
        result = rules.state_on(
            CONFIG, "2026-12-14", BINS + DISHWASHER
        )
        self.assertEqual(result["shutters"]["holder"], "Chris")
        self.assertEqual(result["bins"]["prochain"], "Bruno")
        self.assertEqual(result["dishwasher"]["prochain"], "Alex")
        self.assertEqual(result["vacuum_regular"]["prochain"], "Alex")
        self.assertEqual(result["laundry"]["prochain"], "Bruno")
        self.assertEqual(result["bins"]["label"], "poubelles")

    def test_baseline_la_plus_recente_fait_foi(self):
        baselines = [
            {"obligation": "bins", "after_event_id": 2},
            {"obligation": "bins", "after_event_id": 4},
            {"obligation": "dishwasher", "after_event_id": 5},
        ]
        result = rules.state_on(
            CONFIG, "2026-12-14", BINS + DISHWASHER, baselines=baselines
        )
        self.assertEqual(result["bins"]["faits"], {m: 0 for m in ORDER})
        self.assertEqual(
            result["dishwasher"]["faits"],
            {"Alex": 1, "Bruno": 2, "Chris": 2},
        )

    def test_remplacement_dans_l_etat(self):
        overrides = [{
            "obligation": "shutters", "day": "2026-12-14",
            "member": "Bruno", "revoked_at": None,
        }]
        result = rules.state_on(CONFIG, "2026-12-14", [], overrides=overrides)
        self.assertEqual(result["shutters"]["holder"], "Bruno")
        self.assertEqual(result["shutters"]["scheduled"], "Chris")
        self.assertTrue(result["shutters"]["replaced"])

    def test_dernier_passage_des_volets(self):
        events = [done(1, "shutters", "Chris", "2026-12-08")]
        result = rules.state_on(CONFIG, "2026-12-14", events)
        self.assertEqual(
            result["shutters"]["dernier_passage"],
            {"membre": "Chris", "jour": "2026-12-08"},
        )


# ============================================================
# FIXTURE PARTAGÉE
# ============================================================

class FixtureTests(unittest.TestCase):

    def load_maker(self):
        spec = importlib.util.spec_from_file_location(
            "make_obligation_fixtures",
            ROOT / "tests" / "make_obligation_fixtures.py",
        )
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_fixture_a_jour(self):
        maker = self.load_maker()

        with tempfile.TemporaryDirectory() as tmp:
            with contextlib.redirect_stdout(io.StringIO()):
                maker.main(ROOT, tmp)

            produced = (Path(tmp) / "obligation_cases.json").read_text(
                encoding="utf-8"
            )

        committed = (FIXTURES / "obligation_cases.json").read_text(
            encoding="utf-8"
        )
        self.assertEqual(
            produced, committed,
            "obligation_cases.json à régénérer (make_obligation_fixtures.py)",
        )

    def test_fixture_rejouee(self):
        data = json.loads(
            (FIXTURES / "obligation_cases.json").read_text(encoding="utf-8")
        )
        self.assertGreaterEqual(
            len(data["calendar"]) + len(data["turns"])
            + len(data["calendar_overrides"]),
            150,
        )

        for row in data["calendar"]:
            self.assertEqual(
                rules.calendar_holder(CONFIG, "shutters", row["day"])["holder"],
                row["holder"],
            )

        for case in data["calendar_overrides"]:
            self.assertEqual(
                rules.calendar_holder(
                    CONFIG, "shutters", case["day"], case["overrides"]
                ),
                case["expected"],
            )

        for case in data["turns"]:
            expected = rules.turn_state(
                CONFIG, case["obligation"], case["events"],
                case["voided_ids"], case["baseline_after_id"],
                case["on_day"],
            )
            self.assertEqual(expected, case["expected"], case["name"])

    def test_fixture_couvre_les_cas_du_plan(self):
        data = json.loads(
            (FIXTURES / "obligation_cases.json").read_text(encoding="utf-8")
        )
        by_day = {r["day"]: r["holder"] for r in data["calendar"]}
        self.assertEqual(by_day["2026-11-30"], "Alex")
        self.assertEqual(by_day["2026-12-14"], "Chris")
        self.assertEqual(by_day["2027-03-28"], "Bruno")
        names = {c["name"] for c in data["turns"]}
        self.assertTrue({
            "amorcage_poubelles", "amorcage_lave_vaisselle",
            "annulation_du_dernier", "remise_a_zero", "retard_au_seuil",
        } <= names)


if __name__ == "__main__":
    unittest.main()
